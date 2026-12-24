use crate::{SIGHUP, Sinal};
use std::sync::OnceLock;
use std::time::Duration;
use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler};
use windows_sys::core::BOOL;

type Avisar = Box<dyn Fn(Sinal) + Send + Sync>;
static AVISAR: OnceLock<Avisar> = OnceLock::new();

/// O Windows chama isto numa linha de execução só dele.
unsafe extern "system" fn chegou(evento: u32) -> BOOL {
    let Some(avisar) = AVISAR.get() else { return 0 };
    if evento == CTRL_C_EVENT {
        return 1; // na tela cheia o Ctrl+C é uma tecla; de fora, não quer dizer sair
    }
    avisar(Sinal::Sair(if evento == CTRL_BREAK_EVENT { 2 } else { SIGHUP }));
    if evento != CTRL_BREAK_EVENT {
        // janela fechada: o Windows encerra o programa assim que esta função volta, ou
        // depois de 5 s. A linha principal sai antes, e o motor salva por conta própria
        std::thread::sleep(Duration::from_secs(10));
    }
    1
}

pub fn ouvir(avisar: impl Fn(Sinal) + Send + Sync + 'static) -> std::io::Result<()> {
    let _ = AVISAR.set(Box::new(avisar));
    // SAFETY: `chegou` vale enquanto o programa existir.
    if unsafe { SetConsoleCtrlHandler(Some(chegou), 1) } == 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
}

/// Não existe pausar um programa do console.
pub fn pedir_pausa() -> bool {
    false
}

/// Nunca é chamada: ninguém manda `Sinal::Pausar`.
pub fn pausar() {}
