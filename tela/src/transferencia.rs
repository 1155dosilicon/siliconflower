//! Área de transferência, pelo `xclip`.
use std::io::{Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::mpsc::channel;
use std::time::Duration;

/// Maior coisa que se cola. Uma foto de tela tem poucos MB.
const LIMITE: u64 = 20 * 1024 * 1024;
const ESPERA: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Area {
    /// A do Ctrl+C / Ctrl+V.
    Copia,
    /// A do texto selecionado, colada com o botão do meio.
    Selecao,
}

impl Area {
    fn nome(self) -> &'static str {
        if self == Area::Copia { "clipboard" } else { "primary" }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Colado {
    Texto(String),
    /// Bytes e extensão.
    Imagem(Vec<u8>, &'static str),
    Nada,
    Erro(String),
}

/// Guarda nas duas áreas, como os terminais fazem.
pub fn copiar(texto: &str) -> Result<(), String> {
    for area in [Area::Copia, Area::Selecao] {
        let mut cmd = Command::new("xclip");
        cmd.args(["-in", "-selection", area.nome()]).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        // o xclip fica vivo guardando o texto; em sessão própria ele sobrevive à
        // janela fechada, e o que foi copiado não se perde
        // SAFETY: setsid pode ser chamada entre o fork e o exec.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut x = cmd.spawn().map_err(erro)?;
        let escrita = x.stdin.take().map_or(Ok(()), |mut e| e.write_all(texto.as_bytes()));
        let s = x.wait().map_err(erro)?;
        if escrita.is_err() || !s.success() {
            return Err("o xclip não conseguiu copiar".into());
        }
    }
    Ok(())
}

fn erro(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound { "o programa xclip não está instalado".into() } else { format!("xclip: {e}") }
}

/// O dono da área pode estar travado: passou do tempo, desiste.
fn ler(area: Area, tipo: &str) -> Result<Option<Vec<u8>>, String> {
    let mut x = Command::new("xclip")
        .args(["-out", "-selection", area.nome(), "-target", tipo])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(erro)?;
    let saida = x.stdout.take().expect("saída em pipe");
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut v = Vec::new();
        let r = saida.take(LIMITE + 1).read_to_end(&mut v);
        let _ = tx.send(r.map(|_| v));
    });
    let r = rx.recv_timeout(ESPERA);
    if !matches!(&r, Ok(Ok(v)) if v.len() as u64 <= LIMITE) {
        let _ = x.kill();
    }
    let ok = x.wait().is_ok_and(|s| s.success());
    match r {
        Ok(Ok(v)) if v.len() as u64 > LIMITE => Err("o conteúdo copiado passa de 20 MB".into()),
        Ok(Ok(v)) => Ok(ok.then_some(v)),
        _ => Err("o programa de onde você copiou não respondeu".into()),
    }
}

pub fn colar(area: Area) -> Colado {
    let tentar = || -> Result<Colado, String> {
        let Some(tipos) = ler(area, "TARGETS")? else { return Ok(Colado::Nada) };
        let tipos = String::from_utf8_lossy(&tipos).into_owned();
        let tem = |t: &str| tipos.lines().any(|l| l == t);
        // texto primeiro: planilha e editor oferecem também uma foto do que foi copiado
        for t in ["UTF8_STRING", "text/plain;charset=utf-8", "text/plain", "STRING"] {
            if tem(t)
                && let Some(v) = ler(area, t)?.filter(|v| !v.is_empty())
            {
                return Ok(Colado::Texto(String::from_utf8_lossy(&v).into_owned()));
            }
        }
        for (t, ext) in [("image/png", "png"), ("image/jpeg", "jpg"), ("image/webp", "webp"), ("image/gif", "gif"), ("image/bmp", "bmp")] {
            if tem(t)
                && let Some(v) = ler(area, t)?.filter(|v| !v.is_empty())
            {
                return Ok(Colado::Imagem(v, ext));
            }
        }
        Ok(Colado::Nada)
    };
    tentar().unwrap_or_else(Colado::Erro)
}
