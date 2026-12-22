use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{IsTerminal, Read, Write};
use std::os::windows::io::AsHandle;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use windows_sys::Win32::Globalization::CP_UTF8;
use windows_sys::Win32::System::Console::{
    CONSOLE_SCREEN_BUFFER_INFO, DISABLE_NEWLINE_AUTO_RETURN, ENABLE_EXTENDED_FLAGS, ENABLE_MOUSE_INPUT, ENABLE_PROCESSED_OUTPUT,
    ENABLE_VIRTUAL_TERMINAL_PROCESSING, ENABLE_WINDOW_INPUT, ENABLE_WRAP_AT_EOL_OUTPUT, GetConsoleMode, GetConsoleOutputCP,
    GetConsoleScreenBufferInfo, GetNumberOfConsoleInputEvents, GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetConsoleMode,
    SetConsoleOutputCP,
};
use windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP;

/// Os modos do console e a página de código em que ele lê o que se escreve.
#[derive(Clone, Copy)]
pub struct Modo {
    entrada: u32,
    saida: u32,
    pagina: u32,
}

// ?7l: sem quebra automática. Se a janela encolher no meio de um quadro, o que
// passar da borda é cortado em vez de empurrar a tela.
// O mouse, a colagem e o Shift+Enter não se pedem por aqui: vêm como eventos do console.
pub const ENTRAR: &str = "\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[0m\x1b[2J\x1b[H";
pub const SAIR: &str = "\x1b[?2026l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l";

pub fn e_terminal() -> bool {
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

pub fn saida() -> std::io::Result<File> {
    Ok(File::from(std::io::stdout().as_handle().try_clone_to_owned()?))
}

pub fn ler_modo() -> std::io::Result<Modo> {
    let (mut entrada, mut saida) = (0, 0);
    // SAFETY: só preenche os dois números.
    unsafe {
        if GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &mut entrada) == 0
            || GetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), &mut saida) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Modo { entrada, saida, pagina: GetConsoleOutputCP() })
    }
}

pub fn por_modo(m: &Modo) {
    // SAFETY: sem ponteiros; a falha (janela fechada) não tem conserto.
    unsafe {
        SetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), m.entrada);
        SetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), m.saida);
        SetConsoleOutputCP(m.pagina);
    }
}

pub fn cru(_: &Modo) -> Modo {
    Modo {
        // ENABLE_EXTENDED_FLAGS sozinha desliga a seleção do próprio console, que ficaria com o mouse
        entrada: ENABLE_WINDOW_INPUT | ENABLE_MOUSE_INPUT | ENABLE_EXTENDED_FLAGS,
        saida: ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN,
        pagina: CP_UTF8,
    }
}

/// Tamanho de agora, perguntado ao sistema.
pub fn tamanho() -> (u16, u16) {
    let mut i = CONSOLE_SCREEN_BUFFER_INFO::default();
    // SAFETY: só preenche a estrutura.
    let ok = unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut i) } != 0;
    let (w, h) = (i.srWindow.Right - i.srWindow.Left + 1, i.srWindow.Bottom - i.srWindow.Top + 1);
    if ok && w > 0 && h > 0 { (w as u16, h as u16) } else { (80, 24) }
}

pub const TAM: usize = 12;

pub fn bytes(m: &Modo) -> [u8; TAM] {
    let mut b = [0; TAM];
    for (lugar, n) in b.as_chunks_mut::<4>().0.iter_mut().zip([m.entrada, m.saida, m.pagina]) {
        *lugar = n.to_le_bytes();
    }
    b
}

fn de_bytes(b: &[u8]) -> Modo {
    let n = |i: usize| u32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().expect("quatro bytes"));
    Modo { entrada: n(0), saida: n(1), pagina: n(2) }
}

/// O programa que vai ser o vigia: no mesmo console, mas fora do alcance do Ctrl+C.
pub fn comando_do_vigia() -> Option<Command> {
    let mut cmd = Command::new(std::env::current_exe().ok()?);
    cmd.stderr(Stdio::null()).creation_flags(CREATE_NEW_PROCESS_GROUP);
    Some(cmd)
}

/// O processo vigia: espera a tela acabar e, se ela não devolveu o terminal, devolve.
pub fn vigiar() {
    let mut dados = Vec::new();
    if std::io::stdin().read_to_end(&mut dados).is_err() || dados.len() <= 2 * TAM || dados.last() != Some(&crate::terminal::ATIVO) {
        return;
    }
    // a entrada deste processo é o pipe: a do console se abre pelo nome
    let Ok(teclado) = File::options().read(true).write(true).open("CONIN$") else { return };
    let _ = std::io::stdout().write_all(SAIR.as_bytes()).and_then(|()| std::io::stdout().flush());
    let (original, cru) = (de_bytes(&dados), de_bytes(&dados[TAM..]));
    let mut agora = 0;
    use std::os::windows::io::AsRawHandle;
    // SAFETY: `teclado` está aberto, e `agora` é só um número.
    unsafe {
        // se o shell já pôs o modo dele, mexer aqui estragaria a digitação
        if GetConsoleMode(teclado.as_raw_handle(), &mut agora) != 0 && agora == cru.entrada {
            SetConsoleMode(teclado.as_raw_handle(), original.entrada);
            SetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), original.saida);
            SetConsoleOutputCP(original.pagina);
        }
    }
}

/// Entre um pedaço e outro do que se cola.
const PAUSA: Duration = Duration::from_millis(15);
static FILA: Mutex<VecDeque<Event>> = Mutex::new(VecDeque::new());

/// O próximo evento. O console entrega o que se cola como teclas, uma por letra e todas de uma
/// vez, e o Enter no meio delas enviaria a mensagem: um punhado que chega junto vira colagem.
pub fn ler_evento() -> std::io::Result<Event> {
    let mut fila = FILA.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(e) = fila.pop_front() {
        return Ok(e);
    }
    let primeiro = sem_altgr(crossterm::event::read()?);
    let Some(c) = letra(&primeiro) else { return Ok(primeiro) };
    let (mut texto, mut teclas) = (String::from(c), VecDeque::from([primeiro]));
    // uma tecla sozinha não espera nada: a próxima ainda não está lá
    while chegou(if teclas.len() > 1 { PAUSA } else { Duration::ZERO })? {
        let e = sem_altgr(crossterm::event::read()?);
        if matches!(&e, Event::Key(k) if k.kind == KeyEventKind::Release) {
            continue;
        }
        let c = letra(&e);
        teclas.push_back(e);
        match c {
            Some(c) => texto.push(c),
            None => break,
        }
    }
    if colagem(&texto) {
        // o que veio depois e não é letra continua sendo tecla
        fila.extend(teclas.pop_back().filter(|e| letra(e).is_none()));
        return Ok(Event::Paste(texto));
    }
    let primeiro = teclas.pop_front().expect("tem ao menos a primeira");
    fila.extend(teclas);
    Ok(primeiro)
}

/// Se há outro evento. O `poll` do crossterm também diz que não quando só leu um Shift, que vem
/// antes de cada maiúscula, e o resto do que se cola ainda está na fila do console.
fn chegou(espera: Duration) -> std::io::Result<bool> {
    loop {
        if crossterm::event::poll(espera)? {
            return Ok(true);
        }
        let mut faltam = 0;
        // SAFETY: só preenche o número.
        if unsafe { GetNumberOfConsoleInputEvents(GetStdHandle(STD_INPUT_HANDLE), &mut faltam) } == 0 || faltam == 0 {
            return Ok(false);
        }
    }
}

/// Rápido demais para dedos: várias letras juntas, ou um Enter grudado nelas.
fn colagem(t: &str) -> bool {
    let n = t.chars().count();
    n >= 8 || n >= 3 && t.contains('\n')
}

/// A letra que a tecla escreve, se escreve alguma.
fn letra(e: &Event) -> Option<char> {
    let Event::Key(k) = e else { return None };
    if k.kind == KeyEventKind::Release {
        return None;
    }
    let so_shift = (k.modifiers - KeyModifiers::SHIFT).is_empty();
    match k.code {
        KeyCode::Char(c) if so_shift => Some(c),
        KeyCode::Enter if k.modifiers.is_empty() => Some('\n'),
        // é como chega a quebra de linha sem retorno
        KeyCode::Char('j') | KeyCode::Enter if k.modifiers == KeyModifiers::CONTROL => Some('\n'),
        KeyCode::Tab if k.modifiers.is_empty() => Some('\t'),
        _ => None,
    }
}

/// O AltGr chega como Ctrl+Alt: `/`, `[` e `€` em muitos teclados não seriam letras.
fn sem_altgr(e: Event) -> Event {
    let altgr = KeyModifiers::CONTROL | KeyModifiers::ALT;
    match e {
        Event::Key(KeyEvent { code: KeyCode::Char(c), modifiers, kind, state })
            if modifiers.contains(altgr) && !c.is_ascii_alphabetic() =>
        {
            Event::Key(KeyEvent { code: KeyCode::Char(c), modifiers: modifiers - altgr, kind, state })
        }
        e => e,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tecla(code: KeyCode, m: KeyModifiers) -> Event {
        Event::Key(KeyEvent::new(code, m))
    }

    #[test]
    fn o_que_se_cola_nao_e_digitado() {
        assert!(colagem("uma linha\noutra") && colagem("ls\n") && colagem("a\nb"));
        assert!(!colagem("oi") && !colagem("a\n") && !colagem("\n\n"));
        assert_eq!(letra(&tecla(KeyCode::Enter, KeyModifiers::NONE)), Some('\n'));
        assert_eq!(letra(&tecla(KeyCode::Enter, KeyModifiers::SHIFT)), None);
        assert_eq!(letra(&tecla(KeyCode::Char('c'), KeyModifiers::CONTROL)), None);
        assert_eq!(letra(&tecla(KeyCode::Char('Ç'), KeyModifiers::SHIFT)), Some('Ç'));
    }

    #[test]
    fn altgr_escreve() {
        let altgr = KeyModifiers::CONTROL | KeyModifiers::ALT;
        assert_eq!(letra(&sem_altgr(tecla(KeyCode::Char('/'), altgr))), Some('/'));
        assert_eq!(letra(&sem_altgr(tecla(KeyCode::Char('v'), altgr))), None);
    }

    #[test]
    fn os_modos_vao_e_voltam_pelo_vigia() {
        let m = Modo { entrada: 0x1f7, saida: 7, pagina: 850 };
        assert_eq!(bytes(&de_bytes(&bytes(&m))), bytes(&m));
    }
}
