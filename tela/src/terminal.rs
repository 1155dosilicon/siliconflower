//! Entrar na tela cheia e devolver o terminal como estava, aconteça o que for.
//!
//! Saída normal, erro, panic e sinais são tratados aqui mesmo. Para o `kill -9`,
//! que nenhum programa consegue tratar, um processo vigia pequeno fica esperando:
//! quando a tela some sem avisar, é ele quem devolve o terminal.
use crate::so::terminal::{self as so, ENTRAR, Modo, SAIR, por_modo};
use anyhow::{Context, Result, bail};
use std::fs::File;
use std::io::Write;
use std::process::{Child, Stdio};
use std::sync::Mutex;

pub use so::{ler_evento, tamanho, vigiar};

pub const ARG_VIGIA: &str = "--vigia-do-terminal";

pub const ATIVO: u8 = b'a';
const SOLTO: u8 = b's';

struct Estado {
    tty: File,
    original: Modo,
    cru: Modo,
    ativo: bool,
    vigia: Option<Child>,
}

static ESTADO: Mutex<Option<Estado>> = Mutex::new(None);

fn com_estado<T>(f: impl FnOnce(&mut Estado) -> T) -> Option<T> {
    // um panic com a trava na mão não pode impedir a devolução do terminal
    ESTADO.lock().unwrap_or_else(|e| e.into_inner()).as_mut().map(f)
}

/// Prepara tudo e entra na tela cheia.
pub fn iniciar() -> Result<()> {
    if !so::e_terminal() {
        bail!("a tela precisa de um terminal (a entrada ou a saída está redirecionada)");
    }
    let tty = so::saida()?;
    let original = so::ler_modo().context("não consegui ler o modo do terminal")?;
    let cru = so::cru(&original);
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

fn avisar(e: &mut Estado, b: u8) {
    if let Some(p) = e.vigia.as_mut().and_then(|v| v.stdin.as_mut()) {
        let _ = p.write_all(&[b]);
    }
}

/// Sem o vigia a tela funciona igual; só o `kill -9` deixa de ser coberto.
fn criar_vigia(original: &Modo, cru: &Modo) -> Option<Child> {
    let mut v = so::comando_do_vigia()?.arg(ARG_VIGIA).stdin(Stdio::piped()).spawn().ok()?;
    let p = v.stdin.as_mut()?;
    p.write_all(&so::bytes(original)).and_then(|()| p.write_all(&so::bytes(cru))).ok()?;
    Some(v)
}
