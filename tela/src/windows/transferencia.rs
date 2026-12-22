//! Pela API do Windows. Só existe uma área: a do texto selecionado é a mesma.
use crate::transferencia::{Area, Colado, LIMITE};
use std::os::windows::ffi::OsStrExt;
use std::time::Duration;
use windows_sys::Win32::Foundation::GlobalFree;
use windows_sys::Win32::Graphics::GdiPlus::{
    GdipCreateBitmapFromFile, GdipDisposeImage, GdipSaveImageToFile, GdiplusShutdown, GdiplusStartup, GdiplusStartupInput,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock};
use windows_sys::core::GUID;

const TEXTO: u32 = 13; // CF_UNICODETEXT
const DIB: u32 = 8; // CF_DIB
/// Uma foto sem compressão: a de duas telas 4K tem 64 MB. Depois ela vira PNG.
const LIMITE_DIB: u64 = 256 * 1024 * 1024;

/// Enquanto existe, a área é deste programa.
struct Aberta;

impl Aberta {
    /// Outro programa pode estar com ela por um instante.
    fn abrir() -> Result<Aberta, String> {
        for _ in 0..25 {
            // SAFETY: sem janela, a área fica com esta linha de execução.
            if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
                return Ok(Aberta);
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err("outro programa está usando a área de transferência".into())
    }

    fn ler(&self, formato: u32, limite: u64) -> Result<Option<Vec<u8>>, String> {
        // SAFETY: a área está aberta; o bloco é dela e vale até ela fechar.
        unsafe {
            if IsClipboardFormatAvailable(formato) == 0 {
                return Ok(None);
            }
            let h = GetClipboardData(formato);
            if h.is_null() {
                return Ok(None);
            }
            let n = GlobalSize(h);
            if n as u64 > limite {
                return Err(format!("o conteúdo copiado passa de {} MB", limite >> 20));
            }
            let p = GlobalLock(h).cast::<u8>();
            if p.is_null() {
                return Ok(None);
            }
            let v = std::slice::from_raw_parts(p, n).to_vec();
            GlobalUnlock(h);
            Ok(Some(v))
        }
    }
}

impl Drop for Aberta {
    fn drop(&mut self) {
        // SAFETY: foi aberta por esta linha de execução.
        unsafe { CloseClipboard() };
    }
}

pub fn copiar(texto: &str) -> Result<(), String> {
    let w: Vec<u16> = texto.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain([0]).collect();
    let _aberta = Aberta::abrir()?;
    // SAFETY: o bloco tem o tamanho de `w`; se a área o aceita, passa a ser dela.
    unsafe {
        let h = GlobalAlloc(GMEM_MOVEABLE, w.len() * 2);
        let p = if h.is_null() { std::ptr::null_mut() } else { GlobalLock(h) };
        if p.is_null() {
            return Err("falta memória".into());
        }
        std::ptr::copy_nonoverlapping(w.as_ptr(), p.cast(), w.len());
        GlobalUnlock(h);
        if EmptyClipboard() == 0 || SetClipboardData(TEXTO, h).is_null() {
            let e = std::io::Error::last_os_error();
            GlobalFree(h);
            return Err(e.to_string());
        }
    }
    Ok(())
}

pub fn colar(_: Area) -> Colado {
    let tentar = || -> Result<Colado, String> {
        let nome: Vec<u16> = "PNG\0".encode_utf16().collect();
        // SAFETY: `nome` termina em zero.
        let png = unsafe { RegisterClipboardFormatW(nome.as_ptr()) };
        let aberta = Aberta::abrir()?;
        // texto primeiro: planilha e editor oferecem também uma foto do que foi copiado
        if let Some(t) = aberta.ler(TEXTO, LIMITE)?.map(|v| texto(&v)).filter(|t| !t.is_empty()) {
            return Ok(Colado::Texto(t));
        }
        if let Some(v) = aberta.ler(png, LIMITE)?.filter(|v| !v.is_empty()) {
            return Ok(Colado::Imagem(v, "png"));
        }
        let foto = aberta.ler(DIB, LIMITE_DIB)?.and_then(|v| bmp(&v));
        drop(aberta); // comprimir demora: a área já pode ser de outro
        Ok(match foto {
            Some(v) => para_png(&v).map_or(Colado::Imagem(v, "bmp"), |v| Colado::Imagem(v, "png")),
            None => Colado::Nada,
        })
    };
    tentar().unwrap_or_else(Colado::Erro)
}

fn texto(v: &[u8]) -> String {
    let w: Vec<u16> = v.as_chunks().0.iter().map(|b| u16::from_le_bytes(*b)).take_while(|c| *c != 0).collect();
    String::from_utf16_lossy(&w).replace("\r\n", "\n")
}

/// A área guarda um BMP sem o começo do arquivo, que diz onde estão os pontos.
fn bmp(dib: &[u8]) -> Option<Vec<u8>> {
    let n = |i: usize, t: usize| dib.get(i..i + t).map(|b| b.iter().rev().fold(0u32, |a, b| a << 8 | u32::from(*b)));
    let (cabecalho, bits, compressao, cores) = (n(0, 4)?, n(14, 2)?, n(16, 4)?, n(32, 4)?);
    let cores = if cores == 0 && bits <= 8 { 1 << bits } else { cores.min(256) };
    // as máscaras das cores só vêm à parte no cabeçalho mais antigo (40 bytes)
    let mascaras = if cabecalho == 40 && compressao == 3 { 12 } else { 0 };
    let pontos = 14 + cabecalho.checked_add(mascaras + cores * 4)?;
    let tamanho = 14 + dib.len() as u32;
    let mut v = b"BM".to_vec();
    for x in [tamanho, 0, pontos] {
        v.extend(x.to_le_bytes());
    }
    v.extend(dib);
    (pontos < tamanho).then_some(v)
}

/// O mesmo desenho em PNG: uma tela inteira em BMP passa do que o modelo aceita. Por arquivos, para
/// quem confere o tamanho dos dados ser o próprio Windows.
fn para_png(bmp: &[u8]) -> Option<Vec<u8>> {
    const PNG: GUID = GUID::from_u128(0x557cf406_1a04_11d3_9a73_0000f81ef32e);
    let agora = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    let base = std::env::temp_dir().join(format!("siliconflower-{}-{agora}", std::process::id()));
    let (de, para) = (base.with_extension("bmp"), base.with_extension("png"));
    let largo = |p: &std::path::Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    std::fs::write(&de, bmp).ok()?;
    let inicio = GdiplusStartupInput { GdiplusVersion: 1, ..Default::default() };
    let (mut sessao, mut imagem) = (0, std::ptr::null_mut());
    // SAFETY: os nomes terminam em zero, e a imagem só se usa entre a criação e o descarte.
    let ok = unsafe {
        GdiplusStartup(&mut sessao, &inicio, std::ptr::null_mut()) == 0 && {
            let ok = GdipCreateBitmapFromFile(largo(&de).as_ptr(), &mut imagem) == 0 && {
                let salvou = GdipSaveImageToFile(imagem.cast(), largo(&para).as_ptr(), &PNG, std::ptr::null()) == 0;
                GdipDisposeImage(imagem.cast());
                salvou
            };
            GdiplusShutdown(sessao);
            ok
        }
    };
    let png = if ok { std::fs::read(&para).ok() } else { None };
    let _ = std::fs::remove_file(&de);
    let _ = std::fs::remove_file(&para);
    png.filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn o_texto_acaba_no_zero_e_perde_o_retorno() {
        let v: Vec<u8> = "a\r\nç\0lixo".encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(texto(&v), "a\nç");
    }

    #[test]
    fn a_foto_de_uma_tela_inteira_cabe_em_png() {
        let (w, h) = (1920u32, 1080u32);
        let mut dib = vec![0u8; 40];
        dib[0] = 40;
        dib[4..8].copy_from_slice(&w.to_le_bytes());
        dib[8..12].copy_from_slice(&h.to_le_bytes());
        (dib[12], dib[14]) = (1, 32);
        dib.extend((0..w * h).flat_map(|i| [(i % w / 8) as u8, (i / w / 8) as u8, 90, 0]));
        let png = para_png(&bmp(&dib).unwrap()).unwrap();
        let lado = |i: usize| u32::from_be_bytes(png[i..i + 4].try_into().unwrap());
        assert_eq!((&png[1..4], lado(16), lado(20)), (&b"PNG"[..], w, h));
        assert!(png.len() < 7_000_000);
        assert_eq!(para_png(b"BM quebrado"), None);
    }

    #[test]
    fn a_foto_vira_arquivo_bmp() {
        let mut dib = vec![0u8; 40 + 4];
        (dib[0], dib[4], dib[8], dib[12], dib[14]) = (40, 1, 1, 1, 32);
        let v = bmp(&dib).unwrap();
        assert_eq!((&v[..2], v[2], v[10], v.len()), (&b"BM"[..], 58, 54, 58));
        dib[16] = 3; // com máscaras, faltam os pontos
        assert_eq!(bmp(&dib), None);
        assert_eq!(bmp(&[1, 2]), None);
    }
}
