//! Diff com número de linha, fundo colorido e a parte que mudou em destaque.
use crate::linha::{Linha, Trecho, cortar, fatiar};
use crate::tema::*;
use ratatui::style::{Modifier, Style};
use ratatui::text::Span;
use std::ops::Range;

enum Item<'a> {
    Arquivo(&'a str, usize, usize),
    Nota(&'a str),
    /// número da linha, texto, parte que mudou
    Mais(Option<usize>, &'a str, Range<usize>),
    Menos(Option<usize>, &'a str, Range<usize>),
    Igual(Option<usize>, &'a str),
}

/// `@@ -a,b +c,d @@` → (a, b, c, d)
fn trecho(l: &str) -> Option<(usize, usize, usize, usize)> {
    let (velho, novo) = l.strip_prefix("@@ -")?.split_once(" @@")?.0.split_once(" +")?;
    let par = |s: &str| {
        let (a, b) = s.split_once(',').unwrap_or((s, "1"));
        Some((a.parse().ok()?, b.parse().ok()?))
    };
    let ((a, b), (c, d)) = (par(velho)?, par(novo)?);
    Some((a, b, c, d))
}

fn ler(s: &str) -> Vec<Item<'_>> {
    let mut out: Vec<Item> = Vec::new();
    // número e linhas que faltam no trecho atual; sem `@@` não há números
    let mut n: Option<(usize, usize)> = None;
    let (mut falta_v, mut falta_n) = (0, 0);
    let mut arquivo = None;
    let linhas: Vec<&str> = s.split('\n').collect();
    for (i, &l) in linhas.iter().enumerate() {
        // `---` só é cabeçalho fora de um trecho: dentro, é uma linha removida que começa com `--`
        let no_trecho = falta_v > 0 || falta_n > 0;
        if !no_trecho {
            let cabeca = |p: &str| l.strip_prefix(p).map(|c| c.split('\t').next().unwrap_or(c));
            if let Some(c) = cabeca("--- ").filter(|_| linhas.get(i + 1).is_none_or(|p| p.starts_with("+++"))) {
                arquivo = Some(c.strip_prefix("a/").unwrap_or(c));
                continue;
            }
            if let Some(c) = cabeca("+++ ") {
                let nome = if c == "/dev/null" { arquivo.unwrap_or(c) } else { c.strip_prefix("b/").unwrap_or(c) };
                out.push(Item::Arquivo(nome, 0, 0));
                n = None;
                continue;
            }
            if l.starts_with("diff --git ") || l.starts_with("index ") {
                continue;
            }
        }
        if let Some((a, b, c, d)) = trecho(l) {
            (n, falta_v, falta_n) = (Some((a, c)), b, d);
            out.push(Item::Nota(l));
        } else if let Some(t) = l.strip_prefix('+') {
            out.push(Item::Mais(n.map(|n| n.1), t, 0..0));
            n = n.map(|(v, n)| (v, n + 1));
            falta_n = falta_n.saturating_sub(1);
        } else if let Some(t) = l.strip_prefix('-') {
            out.push(Item::Menos(n.map(|n| n.0), t, 0..0));
            n = n.map(|(v, n)| (v + 1, n));
            falta_v = falta_v.saturating_sub(1);
        } else if l.starts_with('\\') {
            out.push(Item::Nota(l));
        } else {
            out.push(Item::Igual(n.map(|n| n.1), l.strip_prefix(' ').unwrap_or(l)));
            n = n.map(|(v, n)| (v + 1, n + 1));
            (falta_v, falta_n) = (falta_v.saturating_sub(1), falta_n.saturating_sub(1));
        }
    }
    out
}

/// Conta as linhas de cada arquivo e acha, em cada troca, o pedaço que mudou.
fn comparar(itens: &mut [Item]) {
    let mut arq = None;
    for i in 0..itens.len() {
        match itens[i] {
            Item::Arquivo(..) => arq = Some(i),
            Item::Mais(..) | Item::Menos(..) => {
                let mais = matches!(itens[i], Item::Mais(..));
                if let Some(Item::Arquivo(_, a, b)) = arq.map(|a| &mut itens[a]) {
                    *if mais { a } else { b } += 1;
                }
            }
            _ => {}
        }
    }
    let mut i = 0;
    while i < itens.len() {
        let conta = |de: usize, f: fn(&Item) -> bool| itens[de..].iter().take_while(|x| f(x)).count();
        let m = conta(i, |x| matches!(x, Item::Menos(..)));
        let p = conta(i + m, |x| matches!(x, Item::Mais(..)));
        for k in 0..m.min(p) {
            let (Item::Menos(_, a, _), Item::Mais(_, b, _)) = (&itens[i + k], &itens[i + m + k]) else { continue };
            let (ra, rb) = mudou(a, b);
            if let Item::Menos(_, _, r) = &mut itens[i + k] {
                *r = ra;
            }
            if let Item::Mais(_, _, r) = &mut itens[i + m + k] {
                *r = rb;
            }
        }
        i += (m + p).max(1);
    }
}

/// O miolo diferente de duas linhas, sem cortar palavra. Vazio se elas têm pouco em comum.
fn mudou(a: &str, b: &str) -> (Range<usize>, Range<usize>) {
    let palavra = |c: char| c.is_alphanumeric() || c == '_';
    let borda = |s: &str, i: usize| !(s[..i].chars().next_back().is_some_and(palavra) && s[i..].chars().next().is_some_and(palavra));
    let mut ini = a.char_indices().zip(b.chars()).find(|((_, x), y)| x != y).map_or(a.len().min(b.len()), |((i, _), _)| i);
    while !(borda(a, ini) && borda(b, ini)) {
        ini = a[..ini].char_indices().next_back().map_or(0, |(i, _)| i);
    }
    let mut fim: usize = a[ini..].chars().rev().zip(b[ini..].chars().rev()).take_while(|(x, y)| x == y).map(|(c, _)| c.len_utf8()).sum();
    while fim > 0 && !(borda(a, a.len() - fim) && borda(b, b.len() - fim)) {
        fim -= a[a.len() - fim..].chars().next().unwrap().len_utf8();
    }
    let comum = a[..ini].trim().len() + a[a.len() - fim..].trim().len();
    if comum * 3 < a.trim().len().max(b.trim().len()) { (0..0, 0..0) } else { (ini..a.len() - fim, ini..b.len() - fim) }
}

pub fn desenhar(s: &str, largura: usize) -> Vec<Linha> {
    let mut itens = ler(s);
    comparar(&mut itens);
    let maior =
        itens.iter().filter_map(|i| if let Item::Mais(n, ..) | Item::Menos(n, ..) | Item::Igual(n, _) = i { *n } else { None }).max();
    let col = maior.map_or(0, |n| n.to_string().len() + 1);
    // numa janela muito estreita os números dão lugar ao código
    let col = if col + 10 > largura { 0 } else { col };
    let fraco = Style::new().fg(TEXTO_FRACO);

    let mut out: Vec<Linha> = Vec::new();
    let mut logica = 0;
    for item in &itens {
        let (n, sinal, t, base, forte, mudado) = match item {
            Item::Arquivo(nome, mais, menos) => {
                let t: Vec<Trecho> = vec![
                    (nome.to_string(), Style::new().add_modifier(Modifier::BOLD)),
                    (format!("  +{mais}"), Style::new().fg(SUCESSO)),
                    (format!(" -{menos}"), Style::new().fg(ERRO)),
                ];
                let tudo: String = t.iter().map(|t| t.0.as_str()).collect();
                let mut linhas = fatiar(&t, &cortar(&tudo, largura), false);
                // a contagem é nossa: a cópia leva só o nome do arquivo
                let mut resta = nome.len();
                for p in linhas.iter_mut().flat_map(|l| &mut l.pedacos) {
                    p.texto.truncate(resta);
                    resta -= p.texto.len();
                }
                juntar(&mut out, &mut logica, linhas);
                continue;
            }
            Item::Nota(t) => {
                juntar(&mut out, &mut logica, fatiar(&[(t.to_string(), fraco)], &cortar(t, largura), false));
                continue;
            }
            Item::Mais(n, t, r) => (n, "+", *t, Style::new().fg(BRANCO).bg(DIFF_MAIS), DIFF_MAIS_PALAVRA, r.clone()),
            Item::Menos(n, t, r) => (n, "-", *t, Style::new().fg(BRANCO).bg(DIFF_MENOS), DIFF_MENOS_PALAVRA, r.clone()),
            Item::Igual(n, t) => (n, " ", *t, Style::new(), DIFF_MAIS, 0..0),
        };
        let trechos =
            [(t[..mudado.start].to_string(), base), (t[mudado.clone()].to_string(), base.bg(forte)), (t[mudado.end..].to_string(), base)];
        let util = largura.saturating_sub(col + 2).max(1);
        let mut linhas = fatiar(&trechos, &cortar(t, util), false);
        for (i, l) in linhas.iter_mut().enumerate() {
            let num = n.filter(|_| i == 0).map_or(String::new(), |n| n.to_string());
            let sobra = util.saturating_sub(l.largura());
            let st_num = if base.bg.is_some() { base } else { fraco };
            if i == 0 {
                l.antes(format!("{sinal} "), base, Some(sinal));
            } else {
                l.antes("  ", base, None);
            }
            if col > 0 {
                l.antes(format!("{num:>w$} ", w = col - 1), st_num, None);
            }
            if base.bg.is_some() {
                l.spans.push(Span::styled(" ".repeat(sobra), base));
            }
        }
        juntar(&mut out, &mut logica, linhas);
    }
    out
}

/// Acrescenta linhas, seguindo a numeração das que já estão lá.
fn juntar(out: &mut Vec<Linha>, logica: &mut usize, linhas: Vec<Linha>) {
    for mut l in linhas {
        l.logica = *logica;
        out.push(l);
    }
    *logica += 1;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texto(s: &str, w: usize) -> Vec<String> {
        desenhar(s, w).iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>().trim_end().to_string()).collect()
    }

    #[test]
    fn numera_e_conta() {
        let d = "--- a/x.ts\n+++ b/x.ts\n@@ -9,3 +9,3 @@\n a\n-b\n+c\n--- sai\n+++ entra";
        assert_eq!(texto(d, 40), ["x.ts  +2 -2", "@@ -9,3 +9,3 @@", " 9   a", "10 - b", "10 + c", "11 - -- sai", "11 + ++ entra"]);
    }

    #[test]
    fn diff_solto_sem_cabecalho() {
        assert_eq!(texto("-a\n+b\n c", 20), ["- a", "+ b", "  c"]);
    }

    #[test]
    fn destaca_so_a_palavra_que_mudou() {
        let (a, b) = ("const total = soma(1);", "const total = media(1);");
        let (ra, rb) = mudou(a, b);
        assert_eq!((&a[ra], &b[rb]), ("soma", "media"));
        assert_eq!(mudou("abc def", "xyz"), (0..0, 0..0));
        assert_eq!(mudou("ação é", "ação ê"), ("ação ".len().."ação é".len(), "ação ".len().."ação ê".len()));
        assert_eq!(mudou("", "novo"), (0..0, 0..0));
    }

    #[test]
    fn linhas_longas_quebram_e_o_fundo_vai_ate_a_borda() {
        for l in desenhar("@@ -1 +1 @@\n-abcdefghijklmnopqrstuvwxyz\n+abc 🌸", 16).iter().skip(1) {
            assert_eq!(l.largura(), 16);
        }
    }
}
