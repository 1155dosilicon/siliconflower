//! Quebra de linha que conta colunas de verdade: acento junto da letra é uma
//! coluna, emoji e ideograma são duas.
use std::ops::Range;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Tira o que o terminal interpretaria como comando e troca tab por espaços.
pub fn limpar(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let s = s.replace("\r\n", "\n");
    for c in s.chars() {
        match c {
            '\n' | '\r' => out.push('\n'),
            '\t' => out.push_str("    "),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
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
            let w = g.width();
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
        assert_eq!(limpar("a\x1b[31mb\tc\r\nd\x07"), "a[31mb    c\nd");
    }
}
