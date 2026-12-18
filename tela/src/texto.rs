//! Quebra de linha que conta colunas de verdade: acento junto da letra é uma
//! coluna, emoji e ideograma são duas.
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Tira as sequências de comando do terminal (cor, título, limpar tela) e os
/// caracteres de controle, e troca tab por espaços até a próxima coluna de 4.
pub fn limpar(s: &str) -> String {
    limpar_com(s, false)
}

/// Igual, mas deixa o tab: num código copiado ele tem de sair como tab.
pub fn limpar_com_tab(s: &str) -> String {
    limpar_com(s, true)
}

/// Os caracteres que invertem a ordem do texto aparecem escritos: com eles, um
/// comando pode parecer outro na hora de dar permissão.
pub fn revelar(s: &str) -> String {
    let inverte = |c: char| matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let mut out = String::with_capacity(s.len());
    for c in limpar(s).chars() {
        if inverte(c) { out.push_str(&format!("<U+{:04X}>", c as u32)) } else { out.push(c) }
    }
    out
}

fn limpar_com(s: &str, com_tab: bool) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    let mut col = 0;
    while let Some(c) = it.next() {
        match c {
            '\x1b' => pular_comando(&mut it),
            '\r' if it.peek() == Some(&'\n') => {}
            '\n' | '\r' => {
                out.push('\n');
                col = 0;
            }
            '\t' if com_tab => out.push(c),
            '\t' => {
                let n = 4 - col % 4;
                out.extend(std::iter::repeat_n(' ', n));
                col += n;
            }
            c if c.is_control() => {}
            c => {
                out.push(c);
                col += 1;
            }
        }
    }
    out
}

/// O `ESC` já foi lido: descarta o resto da sequência.
fn pular_comando(it: &mut std::iter::Peekable<std::str::Chars>) {
    match it.peek() {
        Some('[') => {
            it.next();
            while it.next_if(|c| (' '..='?').contains(c)).is_some() {}
            it.next_if(|c| ('@'..='~').contains(c));
        }
        // texto até o BEL ou o `ESC \`; sem fim, vai só até o fim da linha
        Some(']' | 'P' | 'X' | '^' | '_') => {
            while it.next_if(|c| !matches!(c, '\x07' | '\x1b' | '\n')).is_some() {}
            if it.next_if_eq(&'\x1b').is_some() {
                it.next_if_eq(&'\\');
            } else {
                it.next_if_eq(&'\x07');
            }
        }
        _ => {
            while it.next_if(|c| (' '..='/').contains(c)).is_some() {}
            it.next_if(|c| ('0'..='~').contains(c));
        }
    }
}

/// Colunas que o texto ocupa. O tab vale 4: na tela ele vira espaços.
pub fn largura(s: &str) -> usize {
    s.width() + 3 * s.matches('\t').count()
}

/// Quebra por palavra; palavra maior que a linha é cortada entre letras. Devolve
/// os trechos do original, que juntos (mais os `\n`) formam o texto todo.
/// Espaços no fim de uma linha podem passar da largura: quem desenha recorta.
pub fn quebrar(texto: &str, largura: u16) -> Vec<Range<usize>> {
    let largura = largura.max(1) as usize;
    let mut linhas = Vec::new();
    let mut base = 0;
    for par in texto.split('\n') {
        let (mut ini, mut larg) = (0, 0);
        // depois do último espaço desta linha: onde dá para quebrar
        let (mut corte, mut larg_corte) = (0, 0);
        for (i, g) in par.grapheme_indices(true) {
            let w = self::largura(g);
            if g == " " {
                larg += 1;
                (corte, larg_corte) = (i + 1, larg);
                continue;
            }
            while larg + w > largura && i > ini {
                if corte > ini {
                    linhas.push(base + ini..base + corte);
                    ini = corte;
                    larg -= larg_corte;
                } else {
                    linhas.push(base + ini..base + i);
                    ini = i;
                    larg = 0;
                }
                larg_corte = 0;
            }
            larg += w;
        }
        linhas.push(base + ini..base + par.len());
        base += par.len() + 1;
    }
    linhas
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(s: &str, w: u16) -> Vec<&str> {
        quebrar(s, w).into_iter().map(|r| &s[r]).collect()
    }

    #[test]
    fn quebra_por_palavra() {
        assert_eq!(q("olá mundo novo", 9), ["olá mundo ", "novo"]);
        assert_eq!(q("a\n\nb", 9), ["a", "", "b"]);
        assert_eq!(q("", 9), [""]);
        assert_eq!(q("abcdefgh", 3), ["abc", "def", "gh"]);
        assert_eq!(q("oi abcdefgh", 4), ["oi ", "abcd", "efgh"]);
    }

    #[test]
    fn emoji_ocupa_duas_colunas_e_nao_e_partido() {
        assert_eq!(q("🌸🌸🌸", 5), ["🌸🌸", "🌸"]);
        assert_eq!(q("👩‍💻👩‍💻", 3), ["👩‍💻", "👩‍💻"]);
        assert_eq!(q("e\u{301}e\u{301}", 1), ["e\u{301}", "e\u{301}"]);
        assert_eq!(q("🌸a", 1), ["🌸", "a"]); // não cabe nunca: não pode travar
    }

    #[test]
    fn nada_se_perde_e_nada_passa_da_largura() {
        let t = "Então, açaí 🌸 com pão 日本語 e umapalavramuitocompridamesmo   fim.\n  recuo 👩‍💻 ok";
        for w in 2..60 {
            let linhas = quebrar(t, w);
            assert_eq!(linhas.iter().map(|r| &t[r.clone()]).collect::<String>(), t.replace('\n', ""));
            for r in linhas {
                assert!(t[r.clone()].trim_end().width() <= w as usize, "{w}: {:?}", &t[r]);
            }
        }
    }

    #[test]
    fn limpar_tira_comandos_do_terminal() {
        assert_eq!(limpar("a\x1b[31mb\tc\r\nd\x07"), "ab  c\nd");
        assert_eq!(limpar("\x1b]0;título\x07a\x1b]8;;x\x1b\\b\x1b[2J\x1b(Bc\x1b"), "abc");
        assert_eq!(limpar("\x1b]sem fim\nresto"), "\nresto");
    }
}
