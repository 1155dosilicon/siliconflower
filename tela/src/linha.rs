//! Uma linha pronta para a tela, que sabe o que nela é texto e o que é enfeite.
//! É isso que faz a cópia sair igual ao original: borda, recuo e número de linha
//! não são texto, e uma linha quebrada pela largura volta a ser uma só.
use crate::texto::{largura as larg_de, quebrar};
use ratatui::style::Style;
use ratatui::text::Span;
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub type Trecho = (String, Style);

/// Um pedaço que pode ser copiado.
#[derive(Clone, Default, Debug)]
pub struct Pedaco {
    /// Coluna em que aparece.
    pub col: usize,
    pub texto: String,
    /// Coluna da tabela; fora de tabela, zero.
    pub celula: usize,
    /// O que havia entre o pedaço anterior e este, e a quebra de linha escondeu.
    pub cola: String,
}

#[derive(Clone, Default)]
pub struct Linha {
    pub spans: Vec<Span<'static>>,
    pub pedacos: Vec<Pedaco>,
    /// Linhas da tela com o mesmo número são uma linha só do texto.
    pub logica: usize,
}

impl Linha {
    /// Só enfeite: aparece na tela e não vai na cópia.
    pub fn enfeite(t: impl Into<String>, st: Style) -> Linha {
        Linha { spans: vec![Span::styled(t.into(), st)], ..Default::default() }
    }

    pub fn em_branco() -> Linha {
        Linha { pedacos: vec![Pedaco::default()], ..Default::default() }
    }

    pub fn largura(&self) -> usize {
        self.spans.iter().map(|s| s.content.width()).sum()
    }

    /// Põe algo à esquerda; `copia` é o que aquilo vale no texto, se valer.
    pub fn antes(&mut self, t: impl Into<String>, st: Style, copia: Option<&str>) {
        let t = t.into();
        let w = t.width();
        for p in &mut self.pedacos {
            p.col += w;
        }
        if let Some(c) = copia {
            self.pedacos.insert(0, Pedaco { texto: c.into(), ..Default::default() });
        }
        self.spans.insert(0, Span::styled(t, st));
    }
}

/// Recorta os trechos pelas faixas do texto todo, mantendo o estilo de cada um.
/// Faixas encostadas são a mesma linha do texto. `aparar` tira o espaço do fim.
pub fn fatiar(trechos: &[Trecho], faixas: &[Range<usize>], aparar: bool) -> Vec<Linha> {
    let tudo: String = trechos.iter().map(|t| t.0.as_str()).collect();
    let (mut logica, mut fim, mut cola) = (0, None, String::new());
    let mut out = Vec::new();
    for f in faixas {
        if fim != Some(f.start) {
            logica += usize::from(fim.is_some());
            cola.clear();
        }
        fim = Some(f.end);
        let visivel = if aparar { tudo[f.clone()].trim_end().len() } else { f.len() };
        let f_vis = f.start..f.start + visivel;
        let mut base = 0;
        let mut spans = Vec::new();
        for (t, st) in trechos {
            let (a, b) = (f_vis.start.max(base), f_vis.end.min(base + t.len()));
            if a < b {
                spans.push(Span::styled(t[a - base..b - base].replace('\t', "    "), *st));
            }
            base += t.len();
        }
        let p = Pedaco { texto: tudo[f_vis.clone()].into(), cola: std::mem::take(&mut cola), ..Default::default() };
        cola = tudo[f_vis.end..f.end].into();
        out.push(Linha { spans, pedacos: vec![p], logica });
    }
    out
}

/// Quebra por palavra na largura dada.
pub fn dobrar(trechos: &[Trecho], largura: usize) -> Vec<Linha> {
    let tudo: String = trechos.iter().map(|t| t.0.as_str()).collect();
    fatiar(trechos, &quebrar(&tudo, largura.min(u16::MAX as usize) as u16), true)
}

/// Corta em qualquer letra, sem procurar espaço: em código o recuo e as colunas importam.
pub fn cortar(s: &str, largura: usize) -> Vec<Range<usize>> {
    let (mut ini, mut larg) = (0, 0);
    let mut out = Vec::new();
    for (i, g) in s.grapheme_indices(true) {
        let w = larg_de(g);
        if larg + w > largura && i > ini {
            out.push(ini..i);
            (ini, larg) = (i, 0);
        }
        larg += w;
    }
    out.push(ini..s.len());
    out
}

/// A parte de `s`, desenhado a partir da coluna `col`, que encosta nas colunas pedidas.
pub fn recorte(s: &str, col: usize, pedidas: &Range<usize>) -> Range<usize> {
    let mut c = col;
    let mut r: Option<Range<usize>> = None;
    for (i, g) in s.grapheme_indices(true) {
        let w = larg_de(g);
        if c < pedidas.end && c + w.max(1) > pedidas.start {
            r = Some(r.map_or(i, |r| r.start)..i + g.len());
        }
        c += w;
    }
    r.unwrap_or(0..0)
}

/// Texto das linhas selecionadas. Cada uma vem com o número da mensagem e as
/// colunas pedidas. Células de tabela saem separadas por tab.
pub fn copiar<'a>(linhas: impl Iterator<Item = (usize, &'a Linha, Range<usize>)>) -> String {
    let mut out = String::new();
    let mut atual: Option<(usize, usize)> = None;
    let mut celulas: Vec<(usize, String)> = Vec::new();
    let fechar = |out: &mut String, c: &mut Vec<(usize, String)>| {
        let t: Vec<String> = c.drain(..).map(|c| c.1).collect();
        out.push_str(&t.join("\t"));
    };
    for (msg, l, cols) in linhas {
        if l.pedacos.is_empty() {
            continue;
        }
        let chave = (msg, l.logica);
        if let Some(a) = atual.filter(|a| *a != chave) {
            fechar(&mut out, &mut celulas);
            out.push_str(if a.0 == msg { "\n" } else { "\n\n" });
        }
        atual = Some(chave);
        for p in &l.pedacos {
            let r = recorte(&p.texto, p.col, &cols);
            if r.is_empty() && !p.texto.is_empty() {
                continue;
            }
            match celulas.iter_mut().find(|c| c.0 == p.celula) {
                Some((_, t)) => {
                    t.push_str(&p.cola);
                    t.push_str(&p.texto[r]);
                }
                None => celulas.push((p.celula, p.texto[r].to_string())),
            }
        }
    }
    fechar(&mut out, &mut celulas);
    out.trim_matches('\n').to_string()
}
