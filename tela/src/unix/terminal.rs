use std::fs::File;
use std::io::{Read, Write};
use std::mem::{MaybeUninit, size_of};
use std::os::fd::AsFd;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};

pub type Modo = libc::termios;

// ?7l: sem quebra automática. Se a janela encolher no meio de um quadro, o que
// passar da borda é cortado em vez de empurrar a tela.
// ?1002h ?1006h: cliques, rodinha e arrastar. =1u: em terminal que conhece (kitty,
// Alacritty), Shift+Enter chega diferente de Enter; a tela cheia tem o seu, que
// some ao sair dela.
pub const ENTRAR: &str = "\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[=1u\x1b[0m\x1b[2J\x1b[H";
pub const SAIR: &str = "\x1b[?2026l\x1b[0m\x1b[=0u\x1b[?1006l\x1b[?1002l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l";

pub fn e_terminal() -> bool {
    // SAFETY: isatty não tem pré-condições.
    unsafe { libc::isatty(0) != 0 && libc::isatty(1) != 0 }
}

pub fn saida() -> std::io::Result<File> {
    Ok(File::from(std::io::stdout().as_fd().try_clone_to_owned()?))
}

pub fn ler_modo() -> std::io::Result<Modo> {
    let mut t = MaybeUninit::uninit();
    // SAFETY: tcgetattr preenche a estrutura inteira quando devolve 0.
    unsafe { if libc::tcgetattr(0, t.as_mut_ptr()) == 0 { Ok(t.assume_init()) } else { Err(std::io::Error::last_os_error()) } }
}

pub fn por_modo(t: &Modo) {
    // SAFETY: `t` é uma estrutura válida; a falha (terminal fechado) não tem conserto.
    unsafe { libc::tcsetattr(0, libc::TCSANOW, t) };
}

pub fn cru(original: &Modo) -> Modo {
    let mut cru = *original;
    // SAFETY: só altera a estrutura.
    unsafe { libc::cfmakeraw(&mut cru) };
    cru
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

pub const TAM: usize = size_of::<Modo>();

pub fn bytes(t: &Modo) -> [u8; TAM] {
    // SAFETY: mesmo tamanho; a estrutura veio do sistema ou foi copiada dele.
    unsafe { std::mem::transmute_copy(t) }
}

/// O programa que vai ser o vigia: com o terminal na saída e numa sessão própria.
pub fn comando_do_vigia() -> Option<Command> {
    let mut cmd = Command::new("/proc/self/exe");
    // outro nome, para um `pkill siliconflower-tela` não levar os dois
    cmd.arg0("vigia-do-terminal");
    cmd.stdout(std::io::stdin().as_fd().try_clone_to_owned().ok()?).stderr(Stdio::null());
    // sessão própria: não morre junto com a tela nem recebe o Ctrl+C dela
    // SAFETY: setsid pode ser chamada entre o fork e o exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    Some(cmd)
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
    if std::io::stdin().read_to_end(&mut dados).is_err() || dados.len() <= 2 * TAM || dados.last() != Some(&crate::terminal::ATIVO) {
        return;
    }
    let _ = std::io::stdout().write_all(SAIR.as_bytes()).and_then(|()| std::io::stdout().flush());
    // SAFETY: os bytes são as duas estruturas escritas por `terminal::criar_vigia`.
    unsafe {
        let original: Modo = std::ptr::read_unaligned(dados.as_ptr().cast());
        let mut agora = MaybeUninit::<Modo>::zeroed().assume_init();
        // se o shell já pôs o modo dele, mexer aqui estragaria a digitação
        if libc::tcgetattr(1, &mut agora) == 0 && bytes(&agora)[..] == dados[TAM..2 * TAM] {
            libc::tcsetattr(1, libc::TCSANOW, &original);
        }
    }
}

pub use crossterm::event::read as ler_evento;
