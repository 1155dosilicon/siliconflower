//! A tela de verdade dentro de um terminal de verdade (tmux, num servidor só
//! do teste). Sem tmux instalado, estes testes são pulados.
#![cfg(unix)]
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

const TELA: &str = env!("CARGO_BIN_EXE_siliconflower-tela");
/// Nunca o motor de verdade: ele usaria a configuração e as conversas de quem roda o teste.
const MOTOR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/motor-falso.sh");
static N: AtomicU32 = AtomicU32::new(0);

struct Tmux(String);

impl Tmux {
    fn novo() -> Option<Tmux> {
        Self::com_path(None, "")
    }
    /// `pasta` entra na frente do PATH, e `env` são outras variáveis.
    fn com_path(pasta: Option<&str>, env: &str) -> Option<Tmux> {
        if Command::new("tmux").arg("-V").output().is_err() {
            eprintln!("sem tmux: teste pulado");
            return None;
        }
        let t = Tmux(format!("tela-teste-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let path = std::env::var("PATH").unwrap();
        let path = pasta.map_or(path.clone(), |p| format!("{p}:{path}"));
        let o = Command::new("tmux")
            .args(["-L", &t.0, "-f", "/dev/null", "new-session", "-d", "-x", "80", "-y", "24"])
            .arg(format!("env PS1='PRONTO> ' PATH='{path}' SILICONFLOWER_ENGINE='{MOTOR}' {env} bash --norc --noprofile"))
            .env_remove("TMUX")
            .output()
            .unwrap();
        assert!(o.status.success(), "{o:?}");
        t.espera(|t| t.tela().contains("PRONTO>"), "shell");
        Some(t)
    }
    fn cmd(&self, a: &[&str]) -> Output {
        Command::new("tmux").args(["-L", &self.0]).args(a).env_remove("TMUX").output().unwrap()
    }
    fn diz(&self, a: &[&str]) -> String {
        String::from_utf8(self.cmd(a).stdout).unwrap()
    }
    fn tela(&self) -> String {
        self.diz(&["capture-pane", "-p", "-e"])
    }
    /// Cada célula com letra, cor e estilo, sem depender de como o tmux as escreve.
    fn celulas(&self) -> Vec<String> {
        let tam = self.diz(&["display-message", "-p", "#{pane_width} #{pane_height}"]);
        let (w, h) = tam.trim().split_once(' ').unwrap();
        let (w, h): (u16, u16) = (w.parse().unwrap(), h.parse().unwrap());
        let mut p = vt100::Parser::new(h, w, 0);
        p.process(self.tela().trim_end_matches('\n').replace('\n', "\r\n").as_bytes());
        let celula = |y, x| {
            let c = p.screen().cell(y, x).unwrap();
            let t = if c.has_contents() { c.contents() } else { " " };
            // num espaço vazio só o fundo aparece
            let estilo = if t == " " { String::new() } else { format!("{:?}{}", c.fgcolor(), c.bold()) };
            format!("{y},{x} {t:?} {estilo} {:?}{}", c.bgcolor(), c.inverse())
        };
        (0..h).flat_map(|y| (0..w).map(move |x| (y, x))).map(|(y, x)| celula(y, x)).collect()
    }
    fn texto(&self, s: &str) {
        self.cmd(&["send-keys", "-l", s]);
        self.cmd(&["send-keys", "Enter"]);
    }
    fn tecla(&self, s: &str) {
        self.cmd(&["send-keys", s]);
    }
    /// alternate_on, cursor visível, quebra automática
    fn modos(&self) -> String {
        self.diz(&["display-message", "-p", "#{alternate_on}#{cursor_flag}#{wrap_flag}"]).trim().into()
    }
    fn tty(&self) -> String {
        self.diz(&["display-message", "-p", "#{pane_tty}"]).trim().into()
    }
    fn stty(&self) -> String {
        String::from_utf8(Command::new("stty").args(["-g", "-F", &self.tty()]).output().unwrap().stdout).unwrap()
    }
    fn pid(&self) -> Option<String> {
        let shell = self.diz(&["display-message", "-p", "#{pane_pid}"]);
        let o = Command::new("pgrep").args(["-P", shell.trim()]).output().unwrap();
        String::from_utf8(o.stdout).unwrap().lines().next().map(String::from)
    }
    fn espera(&self, f: impl Fn(&Tmux) -> bool, o_que: &str) {
        let fim = Instant::now() + Duration::from_secs(10);
        while !f(self) {
            assert!(Instant::now() < fim, "esperando {o_que}; modos={} tela:\n{}", self.modos(), self.tela());
            std::thread::sleep(Duration::from_millis(15));
        }
    }
    fn abre(&self, arg: &str) -> String {
        self.texto(&format!("{TELA} {arg}"));
        self.espera(|t| t.modos() == "100" && t.tela().contains('╭'), "tela cheia");
        self.pid().expect("processo da tela")
    }
}

impl Drop for Tmux {
    fn drop(&mut self) {
        self.cmd(&["kill-server"]);
    }
}

fn vivo(pid: &str) -> bool {
    std::path::Path::new(&format!("/proc/{pid}")).exists()
}

fn filhos(pid: &str) -> Vec<String> {
    let o = Command::new("pgrep").args(["-P", pid]).output().unwrap();
    String::from_utf8(o.stdout).unwrap().lines().map(String::from).collect()
}

fn descendentes(pid: &str) -> Vec<String> {
    filhos(pid).into_iter().flat_map(|f| std::iter::once(f.clone()).chain(descendentes(&f)).collect::<Vec<_>>()).collect()
}

/// Abre a tela e pede um comando demorado ao motor. Devolve o registro de como ele foi
/// aberto, e os números da tela, do motor e do comando.
fn trabalhando(sono: &str) -> Option<(Tmux, std::path::PathBuf, [String; 3])> {
    let log = std::env::temp_dir().join(format!("tela-motor-{}-{sono}", std::process::id()));
    let t = Tmux::com_path(None, &format!("MOTOR_LOG={} MOTOR_SONO={sono}", log.display()))?;
    let tela = t.abre("");
    t.espera(|t| t.tela().contains("falso"), "motor");
    t.texto("trabalhe");
    t.espera(|t| t.tela().contains("Rodando execute_command"), "ferramenta");
    let motor = std::fs::read_to_string(&log).unwrap().split(' ').next().unwrap().to_string();
    let o = || Command::new("pgrep").args(["-fx", &format!("sleep {sono}")]).output().unwrap().stdout;
    t.espera(|_| !o().is_empty(), "comando");
    let comando = String::from_utf8(o()).unwrap().trim().to_string();
    Some((t, log, [tela, motor, comando]))
}

#[test]
fn matar_o_motor_nao_deixa_comando_solto_e_a_conversa_continua() {
    let Some((t, log, [tela, motor, comando])) = trabalhando("98771") else { return };
    assert!(Command::new("kill").args(["-KILL", &motor]).status().unwrap().success());
    t.espera(|t| t.tela().contains("O motor parou: ele foi encerrado pelo sinal 9"), "aviso");
    t.espera(|_| !vivo(&motor) && !vivo(&comando), "nada sobrar");
    assert!(vivo(&tela));
    // escrever de novo liga outro motor, na mesma conversa
    t.texto("continue daí");
    t.espera(|t| t.tela().contains("resposta falsa"), "motor novo responder");
    let log_final = std::fs::read_to_string(&log).unwrap();
    assert!(log_final.lines().nth(1).unwrap().contains("--resume conversa-1 bridge --restore {"), "{log_final}");
    std::fs::remove_file(log).unwrap();
}

#[test]
fn matar_a_tela_encerra_o_motor() {
    let Some((t, log, [tela, motor, comando])) = trabalhando("98772") else { return };
    let todos = descendentes(&tela);
    assert!(Command::new("kill").args(["-KILL", &tela]).status().unwrap().success());
    t.espera(|_| !vivo(&motor) && !vivo(&comando) && todos.iter().all(|p| !vivo(p)), "nada sobrar");
    std::fs::remove_file(log).unwrap();
}

/// Um motor travado, que não sai quando a tela fecha, é morto depois do prazo.
#[test]
fn motor_que_nao_sai_e_morto() {
    let Some(t) = Tmux::novo() else { return };
    let tela = t.abre("teimoso");
    t.espera(|t| t.tela().contains("não saio"), "motor");
    let todos = descendentes(&tela);
    sinal("-KILL")(&t, &tela);
    let fim = Instant::now() + Duration::from_secs(13);
    while todos.iter().any(|p| vivo(p)) {
        assert!(Instant::now() < fim, "sobrou processo");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn motor_que_nao_abre_diz_por_que() {
    let Some(t) = Tmux::com_path(None, "SILICONFLOWER_ENGINE=/nao/existe") else { return };
    t.abre("");
    t.espera(|t| t.tela().contains("O motor não abriu: não consegui abrir /nao/existe"), "aviso");
    t.tecla("C-d");
    t.espera(|t| t.modos() == "011", "sair");
}

/// Abre com uma resposta chegando, encerra com `f` e confere que tudo voltou.
fn devolve(f: impl Fn(&Tmux, &str)) {
    let Some(t) = Tmux::novo() else { return };
    t.texto("echo antes");
    t.espera(|t| t.tela().matches("PRONTO>").count() >= 2, "segundo prompt");
    let stty = t.stty();
    let pid = t.abre("/longa");
    assert_ne!(t.stty(), stty);
    t.espera(|t| t.tela().contains("falso"), "motor responder");
    let outros = descendentes(&pid);
    assert!(outros.len() >= 3, "o vigia, quem cuida do motor e o motor");
    f(&t, &pid);
    t.espera(|_| !vivo(&pid) && outros.iter().all(|p| !vivo(p)), "processos acabarem");
    t.espera(|t| t.modos() == "011", "modos normais");
    t.espera(|t| t.stty() == stty, "stty de antes");
    assert!(t.tela().contains("antes"), "o que havia no terminal voltou");
    // e o shell continua usável
    t.texto("echo de$((40+2))pois");
    t.espera(|t| t.tela().contains("\nde42pois"), "shell responder");
}

fn sinal(nome: &'static str) -> impl Fn(&Tmux, &str) {
    move |_, pid| assert!(Command::new("kill").args([nome, pid]).status().unwrap().success())
}

#[test]
fn devolve_no_ctrl_c() {
    devolve(|t, _| {
        for _ in 0..3 {
            t.tecla("C-c"); // cancela, avisa, sai
        }
    });
}
#[test]
fn devolve_no_ctrl_d() {
    devolve(|t, _| t.tecla("C-d"));
}
#[test]
fn devolve_no_sair() {
    devolve(|t, _| {
        t.tecla("Escape");
        t.espera(|t| t.tela().contains("cancelada"), "cancelar");
        t.texto("/sair");
    });
}
#[test]
fn devolve_no_term() {
    devolve(sinal("-TERM"));
}
#[test]
fn devolve_no_hup() {
    devolve(sinal("-HUP"));
}
#[test]
fn devolve_no_int() {
    devolve(sinal("-INT"));
}
#[test]
fn devolve_no_quit() {
    devolve(sinal("-QUIT"));
}
#[test]
fn devolve_no_kill_9() {
    devolve(sinal("-KILL"));
}
#[test]
fn devolve_no_abort() {
    devolve(sinal("-ABRT"));
}

#[test]
fn pausa_e_volta() {
    devolve(|t, pid| {
        sinal("-TSTP")(t, pid);
        t.espera(|t| t.modos() == "011" && t.tela().contains("PRONTO>"), "pausar");
        t.texto("fg");
        t.espera(|t| t.modos() == "100" && t.tela().contains('╭'), "voltar");
        t.tecla("C-d");
    });
}

#[test]
fn ctrl_z_pausa_e_volta() {
    devolve(|t, _| {
        t.tecla("C-z");
        t.espera(|t| t.modos() == "011" && t.tela().contains("PRONTO>"), "pausar");
        t.texto("fg");
        t.espera(|t| t.modos() == "100" && t.tela().contains('╭'), "voltar");
        t.tecla("C-d");
    });
}

#[test]
fn fechar_a_janela_nao_deixa_processo() {
    let Some(t) = Tmux::novo() else { return };
    let pid = t.abre("/longa");
    t.espera(|t| t.tela().contains("falso"), "motor responder");
    let outros = descendentes(&pid);
    t.cmd(&["kill-server"]);
    let fim = Instant::now() + Duration::from_secs(5);
    while vivo(&pid) || outros.iter().any(|v| vivo(v)) {
        assert!(Instant::now() < fim, "sobrou processo");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Rajadas de redimensionamento com a resposta chegando; no fim de cada uma, a
/// tela tem de ser igual à redesenhada do zero (Ctrl+L apaga tudo antes).
fn redimensiona(semente: u64) {
    let Some(t) = Tmux::novo() else { return };
    let mut s = semente;
    let mut sorte = |a: u64, b: u64| {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        a + s % (b - a + 1)
    };
    let tela = t.abre("/longa");
    let muda = |w: u64, h: u64| t.cmd(&["resize-window", "-x", &w.to_string(), "-y", &h.to_string()]);
    for _ in 0..60 {
        muda(sorte(20, 300), sorte(5, 80)); // durante a resposta
    }
    t.tecla("Escape");
    t.espera(|t| t.tela().contains("cancelada"), "cancelar");
    t.cmd(&["send-keys", "-l", "rascunho que fica na caixa 🌸 com acentuação"]);
    for n in 0..25 {
        for _ in 0..sorte(1, 6) {
            muda(sorte(20, 300), sorte(5, 80));
        }
        // o tmux só avisa o novo tamanho 250 ms depois da última mudança
        std::thread::sleep(Duration::from_millis(550));
        let antes = t.celulas();
        // voltar de uma pausa repinta tudo
        assert!(Command::new("kill").args(["-CONT", &tela]).status().unwrap().success());
        std::thread::sleep(Duration::from_millis(100));
        let zero = t.celulas();
        assert!(t.tela().contains('╭') && t.tela().contains("Modelo:"));
        assert_eq!(antes.len(), zero.len());
        for (a, z) in antes.iter().zip(&zero) {
            assert_eq!(a, z, "rajada {n}");
        }
    }
}

#[test]
fn redimensiona_a() {
    redimensiona(0xA11CE);
}
#[test]
fn redimensiona_b() {
    redimensiona(0xB0B0);
}
#[test]
fn redimensiona_c() {
    redimensiona(0xCAFE);
}
#[test]
fn redimensiona_d() {
    redimensiona(0xD1CE);
}

/// Mouse, cópia, colagem e imagem de ponta a ponta, com um `xclip` de mentira que
/// guarda tudo numa pasta: o teste não mexe na área de transferência de verdade.
#[test]
fn mouse_copia_e_cola() {
    use std::os::unix::fs::PermissionsExt;
    let pasta = std::env::temp_dir().join(format!("tela-xclip-{}", std::process::id()));
    std::fs::create_dir_all(&pasta).unwrap();
    let p = pasta.to_str().unwrap().to_string();
    let script = format!(
        "#!/bin/sh\nif [ \"$1\" = -in ]; then cat > {p}/$3; exit; fi\ncase $5 in\n\
TARGETS) [ -f {p}/imagem ] && echo image/png || echo UTF8_STRING;;\nimage/png) cat {p}/imagem;;\n*) cat {p}/$3;;\nesac\n"
    );
    std::fs::write(pasta.join("xclip"), script).unwrap();
    std::fs::set_permissions(pasta.join("xclip"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let Some(t) = Tmux::com_path(Some(&p), "") else { return };
    // sem esta garantia o teste escreveria na área de transferência de quem o roda
    t.texto("command -v xclip");
    t.espera(|t| t.tela().contains(&format!("\n{p}/xclip")), "o xclip de mentira valer");
    let pid = t.abre("'/exemplo 4'");
    t.espera(|t| t.tela().contains("Os 12 testes") && !t.tela().contains("Respondendo"), "exemplo");

    // arrasta sobre as linhas da tela que têm estes textos
    let linha = |o: &str| t.diz(&["capture-pane", "-p"]).lines().position(|l| l.contains(o)).unwrap() + 1;
    let evento = |b: u8, x: usize, y: usize, fim: char| t.cmd(&["send-keys", "-l", &format!("\x1b[<{b};{x};{y}{fim}")]);
    let (a, b) = (linha("nunca passa da metade"), linha("return Math.min"));
    evento(0, 1, a, 'M');
    evento(32, 80, b, 'M');
    evento(0, 80, b, 'm');
    t.espera(|t| t.tela().contains("Copiado"), "aviso de cópia");
    let esperado = "+  // nunca passa da metade do pedido\n+  return Math.min(valor, pedido.total * LIMITE);";
    for area in ["clipboard", "primary"] {
        t.espera(|_| std::fs::read_to_string(pasta.join(area)).is_ok_and(|s| s == esperado), area);
    }

    // a marca some ao copiar
    t.espera(|t| !t.celulas().iter().any(|c| c.starts_with(&format!("{},", a - 1)) && c.ends_with("true")), "desmarcar");

    // o botão direito na conversa não cola; na caixa cola, e o Ctrl+V também
    evento(2, 10, 10, 'M');
    evento(2, 10, 10, 'm');
    std::thread::sleep(Duration::from_millis(300));
    assert!(!t.diz(&["capture-pane", "-p"]).contains("│ +  return Math.min"));
    let caixa = t.diz(&["capture-pane", "-p"]).lines().position(|l| l.starts_with('╭')).unwrap() + 2;
    evento(2, 10, caixa, 'M');
    evento(2, 10, caixa, 'm');
    t.espera(|t| t.diz(&["capture-pane", "-p"]).contains("│ +  return Math.min"), "colar");
    t.tecla("C-c");
    std::fs::write(pasta.join("clipboard"), "cola ação").unwrap();
    t.tecla("C-v");
    t.espera(|t| t.tela().contains("cola ação"), "Ctrl+V");

    // imagem vira anexo, guardado só para o dono, e some ao sair
    std::fs::write(pasta.join("imagem"), b"png de mentira").unwrap();
    t.tecla("C-v");
    t.espera(|t| t.tela().contains("[Imagem 1]"), "anexo");
    let base = std::env::var_os("XDG_RUNTIME_DIR").map_or_else(std::env::temp_dir, Into::into);
    let anexos = base.join(format!("siliconflower-tela-{pid}"));
    assert_eq!(std::fs::read(anexos.join("imagem-1.png")).unwrap(), b"png de mentira");
    assert_eq!(std::fs::metadata(&anexos).unwrap().permissions().mode() & 0o777, 0o700);
    t.tecla("C-c");
    t.tecla("C-d");
    t.espera(|t| t.modos() == "011" && !vivo(&pid), "sair");
    assert!(!anexos.exists());
    // o mouse voltou a ser do terminal
    assert_eq!(t.diz(&["display-message", "-p", "#{mouse_any_flag}#{mouse_button_flag}"]).trim(), "00");
    std::fs::remove_dir_all(&pasta).unwrap();
}
