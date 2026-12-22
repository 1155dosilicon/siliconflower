//! O processo que cuida do motor, no Linux.
use crate::motor::{ARG_CUIDA, PRAZO_DO_MOTOR};
use std::collections::HashSet;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, ExitStatus};
use std::time::{Duration, Instant};

/// Este mesmo programa, para cuidar do motor.
pub fn comando() -> std::io::Result<Command> {
    let mut cmd = Command::new("/proc/self/exe");
    cmd.arg0("cuida-do-motor").arg(ARG_CUIDA);
    // sessão própria: fechar o terminal não derruba o motor antes de ele salvar
    // SAFETY: setsid pode ser chamada entre o fork e o exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    Ok(cmd)
}

/// O código de saída, ou 128 mais o sinal que o encerrou.
pub fn codigo(s: ExitStatus) -> Option<i32> {
    s.code().or(s.signal().map(|s| 128 + s))
}

/// O processo que cuida do motor. Devolve o código de saída dele.
pub fn cuidar(args: &[String]) -> u8 {
    let Some((programa, args)) = args.split_first() else { return 2 };
    // SAFETY: prctl com estes argumentos só marca este processo: os órfãos do motor
    // passam a ser filhos dele, e não do init.
    unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) };
    let motor = match Command::new(programa).args(args).spawn() {
        Ok(m) => m,
        Err(e) => {
            eprintln!("não consegui abrir {programa}: {e}");
            return 127;
        }
    };
    let pid = motor.id() as i32;
    // só o motor fica com a saída: quando ele acaba, a tela vê o fim dela
    if let Ok(nada) = std::fs::OpenOptions::new().write(true).open("/dev/null") {
        use std::os::fd::AsRawFd;
        // SAFETY: os descritores são válidos.
        unsafe { (libc::dup2(nada.as_raw_fd(), 1), libc::dup2(nada.as_raw_fd(), 2)) };
    }
    std::thread::spawn(move || {
        let mut p = libc::pollfd { fd: 0, events: 0, revents: 0 };
        // SAFETY: `p` é válida. Sem eventos pedidos, só o fim do canal acorda.
        while unsafe { libc::poll(&mut p, 1, -1) } < 1 || p.revents == 0 {}
        std::thread::sleep(PRAZO_DO_MOTOR);
        // SAFETY: o motor ainda não foi recolhido, então o número continua sendo dele.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    });
    let status = loop {
        let mut st = 0;
        // SAFETY: `st` é válida. Também recolhe os órfãos que forem terminando.
        match unsafe { libc::waitpid(-1, &mut st, 0) } {
            p if p == pid => break ExitStatus::from_raw(st),
            -1 if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) => return 1,
            _ => {}
        }
    };
    limpar_sobras(status.code() != Some(0));
    status.code().or(status.signal().map(|s| 128 + s)).unwrap_or(1) as u8
}

/// Encerra o que o motor deixou. Cada comando do modelo roda numa sessão própria,
/// da qual é o líder; se o motor saiu bem, esses ficaram de propósito.
fn limpar_sobras(morreu: bool) {
    // SAFETY: getpid e getsid não têm pré-condições.
    let (eu, sessao) = unsafe { (libc::getpid(), libc::getsid(0)) };
    let inicio = Instant::now();
    let mut avisados = HashSet::new();
    loop {
        let sobras: Vec<(i32, i32)> = processos()
            .into_iter()
            .filter(|p| p.pai == eu && (p.sessao == sessao || morreu && p.pid == p.sessao))
            .map(|p| (p.pid, p.sessao))
            .collect();
        if sobras.is_empty() || inicio.elapsed() > Duration::from_secs(4) {
            return;
        }
        let forca = inicio.elapsed() > Duration::from_secs(2);
        for (pid, s) in sobras {
            if avisados.insert((pid, forca)) {
                // o grupo inteiro, quando é só dele
                let alvo = if pid == s { -pid } else { pid };
                // SAFETY: é filho deste processo e ainda não foi recolhido.
                unsafe { libc::kill(alvo, if forca { libc::SIGKILL } else { libc::SIGTERM }) };
            }
        }
        // SAFETY: ponteiro nulo é aceito: o resultado não interessa.
        while unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } > 0 {}
        std::thread::sleep(Duration::from_millis(20));
    }
}

struct Processo {
    pid: i32,
    pai: i32,
    sessao: i32,
}

fn processos() -> Vec<Processo> {
    let Ok(d) = std::fs::read_dir("/proc") else { return Vec::new() };
    d.flatten()
        .filter_map(|e| {
            let pid = e.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(e.path().join("stat")).ok()?;
            // o nome pode ter espaço e parêntese: conta a partir do último
            let mut c = stat.rsplit_once(')')?.1.split_whitespace();
            let (estado, pai, _grupo, sessao) = (c.next()?, c.next()?, c.next()?, c.next()?);
            (estado != "Z").then_some(Processo { pid, pai: pai.parse().ok()?, sessao: sessao.parse().ok()? })
        })
        .collect()
}
