use crate::Sinal;
use signal_hook::consts::{SIGCONT, SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGTSTP};
use std::time::Duration;

pub fn ouvir(avisar: impl Fn(Sinal) + Send + 'static) -> std::io::Result<()> {
    let mut sinais = signal_hook::iterator::Signals::new([SIGTERM, SIGHUP, SIGINT, SIGQUIT, SIGTSTP, SIGCONT])?;
    std::thread::spawn(move || {
        for s in sinais.forever() {
            match s {
                SIGTSTP => avisar(Sinal::Pausar),
                SIGCONT => avisar(Sinal::Voltar),
                s => {
                    avisar(Sinal::Sair(s));
                    // se a tela estiver presa escrevendo num terminal travado, sai
                    // assim mesmo; o vigia devolve o terminal
                    std::thread::sleep(Duration::from_secs(2));
                    std::process::exit(128 + s);
                }
            }
        }
    });
    Ok(())
}

/// Para este processo até alguém mandar continuar (o `fg` do shell).
pub fn pausar() {
    let _ = signal_hook::low_level::raise(libc::SIGSTOP);
}
