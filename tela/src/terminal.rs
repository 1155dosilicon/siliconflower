//! Entrar na tela cheia e devolver o terminal como estava, aconteça o que for.
//!
//! Saída normal, erro, panic e sinais são tratados aqui mesmo. Para o `kill -9`,
//! que nenhum programa consegue tratar, um processo vigia pequeno fica esperando:
//! quando a tela some sem avisar, é ele quem devolve o terminal.
use anyhow::{Context, Result, bail};
use std::fs::File;
use std::io::{Read, Write};
use std::mem::{MaybeUninit, size_of};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

pub const ARG_VIGIA: &str = "--vigia-do-terminal";

// ?7l: sem quebra automática. Se a janela encolher no meio de um quadro, o que
// passar da borda é cortado em vez de empurrar a tela.
// ?1002h ?1006h: cliques, rodinha e arrastar. =1u: em terminal que conhece (kitty,
// Alacritty), Shift+Enter chega diferente de Enter; a tela cheia tem o seu, que
// some ao sair dela.
const ENTRAR: &str = "\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[=1u\x1b[0m\x1b[2J\x1b[H";
const SAIR: &str = "\x1b[?2026l\x1b[0m\x1b[=0u\x1b[?1006l\x1b[?1002l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l";

const ATIVO: u8 = b'a';
const SOLTO: u8 = b's';

struct Estado {
    tty: File,
    original: libc::termios,
    cru: libc::termios,
    ativo: bool,
    vigia: Option<Child>,
}

static ESTADO: Mutex<Option<Estado>> = Mutex::new(None);

fn com_estado<T>(f: impl FnOnce(&mut Estado) -> T) -> Option<T> {
    // um panic com a trava na mão não pode impedir a devolução do terminal
    ESTADO.lock().unwrap_or_else(|e| e.into_inner()).as_mut().map(f)
}

fn ler_modo() -> std::io::Result<libc::termios> {
    let mut t = MaybeUninit::uninit();
    // SAFETY: tcgetattr preenche a estrutura inteira quando devolve 0.
    unsafe { if libc::tcgetattr(0, t.as_mut_ptr()) == 0 { Ok(t.assume_init()) } else { Err(std::io::Error::last_os_error()) } }
}

fn por_modo(t: &libc::termios) {
    // SAFETY: `t` é uma estrutura válida; a falha (terminal fechado) não tem conserto.
    unsafe { libc::tcsetattr(0, libc::TCSANOW, t) };
}

/// Prepara tudo e entra na tela cheia.
pub fn iniciar() -> Result<()> {
    // SAFETY: isatty não tem pré-condições.
    if unsafe { libc::isatty(0) == 0 || libc::isatty(1) == 0 } {
        bail!("a tela precisa de um terminal (a entrada ou a saída está redirecionada)");
    }
    let tty = File::from(std::io::stdout().as_fd().try_clone_to_owned()?);
    let original = ler_modo().context("não consegui ler o modo do terminal")?;
    let mut cru = original;
    // SAFETY: só altera a estrutura.
    unsafe { libc::cfmakeraw(&mut cru) };
    let vigia = criar_vigia(&original, &cru);
    *ESTADO.lock().unwrap_or_else(|e| e.into_inner()) = Some(Estado { tty, original, cru, ativo: false, vigia });

    let antigo = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        soltar();
        antigo(info);
    }));
    entrar().context("não consegui escrever no terminal")?;
    // já está em modo cru; isto só conta ao crossterm, que sem saber leria Ctrl+J como Enter
    let _ = crossterm::terminal::enable_raw_mode();
    Ok(())
}

/// Entra (ou reentra, depois de uma pausa) na tela cheia.
pub fn entrar() -> std::io::Result<()> {
    com_estado(|e| {
        avisar(e, ATIVO);
        e.ativo = true;
        por_modo(&e.cru);
        e.tty.write_all(ENTRAR.as_bytes())
    })
    .unwrap_or(Ok(()))
}

/// Devolve o terminal. Pode ser chamada mais de uma vez.
pub fn soltar() {
    com_estado(|e| {
        if e.ativo {
            let _ = e.tty.write_all(SAIR.as_bytes());
            por_modo(&e.original);
            e.ativo = false;
            avisar(e, SOLTO);
        }
    });
}

/// Devolve o terminal e dispensa o vigia.
pub fn encerrar() {
    soltar();
    if let Some(mut v) = com_estado(|e| e.vigia.take()).flatten() {
        drop(v.stdin.take());
        let _ = v.wait();
    }
}

pub fn escrever(s: &str) -> std::io::Result<()> {
    com_estado(|e| e.tty.write_all(s.as_bytes())).unwrap_or(Ok(()))
}

/// Tamanho de agora, perguntado ao sistema.
pub fn tamanho() -> (u16, u16) {
    // SAFETY: TIOCGWINSZ preenche a estrutura; zerada ela também é válida.
    let ws = unsafe {
        let mut ws: libc::winsize = std::mem::zeroed();
        libc::ioctl(1, libc::TIOCGWINSZ, &mut ws);
        ws
    };
    if ws.ws_col == 0 || ws.ws_row == 0 { (80, 24) } else { (ws.ws_col, ws.ws_row) }
}

fn avisar(e: &mut Estado, b: u8) {
    if let Some(p) = e.vigia.as_mut().and_then(|v| v.stdin.as_mut()) {
        let _ = p.write_all(&[b]);
    }
}

const TAM: usize = size_of::<libc::termios>();

fn bytes(t: &libc::termios) -> [u8; TAM] {
    // SAFETY: mesmo tamanho; a estrutura veio do sistema ou foi copiada dele.
    unsafe { std::mem::transmute_copy(t) }
}

/// Sem o vigia a tela funciona igual; só o `kill -9` deixa de ser coberto.
fn criar_vigia(original: &libc::termios, cru: &libc::termios) -> Option<Child> {
    let mut cmd = Command::new("/proc/self/exe");
    // outro nome, para um `pkill siliconflower-tela` não levar os dois
    cmd.arg0("vigia-do-terminal").arg(ARG_VIGIA).stdin(Stdio::piped());
    cmd.stdout(std::io::stdin().as_fd().try_clone_to_owned().ok()?).stderr(Stdio::null());
    // sessão própria: não morre junto com a tela nem recebe o Ctrl+C dela
    // SAFETY: setsid pode ser chamada entre o fork e o exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut v = cmd.spawn().ok()?;
    let p = v.stdin.as_mut()?;
    p.write_all(&bytes(original)).and_then(|()| p.write_all(&bytes(cru))).ok()?;
    Some(v)
}

/// O processo vigia: espera a tela acabar e, se ela não devolveu o terminal, devolve.
pub fn vigiar() {
    // SAFETY: ignorar sinais não tem pré-condições.
    unsafe {
        for s in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTTOU] {
            libc::signal(s, libc::SIG_IGN);
        }
    }
    let mut dados = Vec::new();
    if std::io::stdin().read_to_end(&mut dados).is_err() || dados.len() <= 2 * TAM || dados.last() != Some(&ATIVO) {
        return;
    }
    let _ = std::io::stdout().write_all(SAIR.as_bytes()).and_then(|()| std::io::stdout().flush());
    // SAFETY: os bytes são as duas estruturas escritas por `criar_vigia`.
    unsafe {
        let original: libc::termios = std::ptr::read_unaligned(dados.as_ptr().cast());
        let mut agora = MaybeUninit::<libc::termios>::zeroed().assume_init();
        // se o shell já pôs o modo dele, mexer aqui estragaria a digitação
        if libc::tcgetattr(1, &mut agora) == 0 && bytes(&agora)[..] == dados[TAM..2 * TAM] {
            libc::tcsetattr(1, libc::TCSANOW, &original);
        }
    }
}
