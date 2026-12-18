//! Tela nova do siliconflower. Etapa 1: só a tela, com uma conversa falsa.
mod app;
mod codigo;
mod diff;
mod logo;
mod markdown;
mod pintor;
mod tela;
mod tema;
mod terminal;
mod texto;

use anyhow::Result;
use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};
use signal_hook::consts::{SIGCONT, SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGTSTP};
use std::process::ExitCode;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

/// Tudo que acorda a tela chega pelo mesmo canal. O motor (etapa 4) entra aqui.
enum Aviso {
    Terminal(Event),
    Sinal(i32),
    /// O terminal foi fechado.
    Fim,
}

const AJUDA: &str = "siliconflower-tela: tela nova do siliconflower, em teste (a conversa é de mentira)

Uso: siliconflower-tela [mensagem]

Na tela: /exemplo lista os exemplos, /arquivo nome.md mostra um arquivo,
/longa mostra uma resposta comprida, /sair encerra. PgUp e PgDn rolam.
Esc ou Ctrl+C cancela a resposta, Ctrl+C duas vezes sai, Ctrl+L redesenha.";

/// Tempo entre dois quadros: rajadas de eventos viram um quadro só.
const QUADRO: Duration = Duration::from_millis(16);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some(terminal::ARG_VIGIA) => {
            terminal::vigiar();
            return ExitCode::SUCCESS;
        }
        Some("-h" | "--help") => {
            println!("{AJUDA}");
            return ExitCode::SUCCESS;
        }
        Some("-V" | "--version") => {
            println!("siliconflower-tela {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        Some(a) if a.starts_with('-') => {
            eprintln!("opção desconhecida: {a}\n\n{AJUDA}");
            return ExitCode::from(2);
        }
        _ => {}
    }
    let res = rodar(args.join(" "));
    terminal::encerrar();
    match res {
        Ok(0) => ExitCode::SUCCESS,
        Ok(sinal) => ExitCode::from(128 + sinal as u8),
        Err(e) => {
            eprintln!("siliconflower-tela: {e:#}");
            ExitCode::FAILURE
        }
    }
}

/// Roda até sair. Devolve o sinal que encerrou a tela, ou 0.
fn rodar(primeira: String) -> Result<i32> {
    let (tx, rx) = channel();
    ouvir_sinais(tx.clone())?;
    terminal::iniciar()?;
    ouvir_terminal(tx);

    let mut app = app::App::default();
    if !primeira.trim().is_empty() {
        app.mandar(texto::limpar(primeira.trim()), Instant::now());
    }
    laco(&mut app, &rx)
}

fn laco(app: &mut app::App, rx: &Receiver<Aviso>) -> Result<i32> {
    let no_tmux = ["TMUX", "STY"].iter().any(|v| std::env::var_os(v).is_some());
    let mut pintor = pintor::Pintor::default();
    pintor.emoji_simples = no_tmux;
    let mut sujo = true;
    let mut ultimo: Option<Instant> = None;
    // repintura de garantia depois que a janela para de mudar de tamanho
    let mut assentar: Option<Instant> = None;
    loop {
        let agora = Instant::now();
        if assentar.is_some_and(|t| agora >= t) {
            assentar = None;
            pintor.repintar_tudo();
            sujo = true;
        }
        sujo |= app.passo(agora);
        let pode = ultimo.map_or(agora, |u| u + QUADRO);
        if sujo && agora >= pode {
            let (w, h) = terminal::tamanho();
            let bytes = pintor.quadro(tela::desenhar(app, w, h, agora));
            if !bytes.is_empty() {
                terminal::escrever(&bytes)?;
            }
            sujo = false;
            ultimo = Some(agora);
        }
        let acordar = [app.proximo(), assentar, sujo.then_some(pode)].into_iter().flatten().min();
        let primeiro = match acordar {
            Some(t) => rx.recv_timeout(t.saturating_duration_since(Instant::now())),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let primeiro = match primeiro {
            Ok(a) => a,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Ok(0),
        };
        for aviso in std::iter::once(primeiro).chain(rx.try_iter()) {
            match aviso {
                Aviso::Fim => return Ok(SIGHUP),
                Aviso::Sinal(SIGTSTP) => {
                    terminal::soltar();
                    let _ = signal_hook::low_level::raise(libc::SIGSTOP);
                }
                Aviso::Sinal(SIGCONT) => {
                    terminal::entrar()?;
                    pintor.repintar_tudo();
                }
                Aviso::Sinal(s) => return Ok(s),
                Aviso::Terminal(Event::Resize(..)) => {
                    // mesmo que o tamanho volte ao que era, o terminal já mexeu na tela
                    pintor.repintar_tudo();
                    assentar = Some(Instant::now() + Duration::from_millis(150));
                }
                Aviso::Terminal(Event::Key(k)) if k.kind != KeyEventKind::Release => {
                    if k.code == KeyCode::Char('l') && k.modifiers.contains(KeyModifiers::CONTROL) {
                        terminal::entrar()?;
                        pintor.repintar_tudo();
                    } else {
                        app.tecla(k, Instant::now());
                    }
                }
                Aviso::Terminal(Event::Paste(s)) => app.colar(&s),
                Aviso::Terminal(_) => continue,
            }
            sujo = true;
            if app.sair {
                return Ok(0);
            }
        }
    }
}

fn ouvir_terminal(tx: Sender<Aviso>) {
    std::thread::spawn(move || {
        while let Ok(e) = crossterm::event::read() {
            if tx.send(Aviso::Terminal(e)).is_err() {
                return;
            }
        }
        let _ = tx.send(Aviso::Fim);
    });
}

fn ouvir_sinais(tx: Sender<Aviso>) -> Result<()> {
    let mut sinais = signal_hook::iterator::Signals::new([SIGTERM, SIGHUP, SIGINT, SIGQUIT, SIGTSTP, SIGCONT])?;
    std::thread::spawn(move || {
        for s in sinais.forever() {
            let _ = tx.send(Aviso::Sinal(s));
            if ![SIGTSTP, SIGCONT].contains(&s) {
                // se a tela estiver presa escrevendo num terminal travado, sai
                // assim mesmo; o vigia devolve o terminal
                std::thread::sleep(Duration::from_secs(2));
                std::process::exit(128 + s);
            }
        }
    });
    Ok(())
}
