//! O texto dos comandos do motor vem com as cores de terminal da tela antiga.
//! Aqui elas viram as cores desta; qualquer outro comando de terminal é descartado.
use crate::linha::Trecho;
use crate::tema::*;
use crate::texto::limpar_com_tab;
use ratatui::style::{Modifier, Style};

pub fn trechos(s: &str) -> Vec<Trecho> {
    let base = Style::new().fg(TEXTO);
    let (mut out, mut st): (Vec<Trecho>, _) = (Vec::new(), base);
    let mut resto = s;
    while let Some((antes, codigos, depois)) = proxima_cor(resto) {
        out.push((limpar_com_tab(antes), st));
        for c in codigos.split(';') {
            st = match c {
                "" | "0" => base,
                "1" => st.add_modifier(Modifier::BOLD),
                "2" | "90" => st.fg(TEXTO_FRACO),
                "3" => st.add_modifier(Modifier::ITALIC),
                "9" => st.add_modifier(Modifier::CROSSED_OUT),
                "31" => st.fg(ERRO),
                "32" => st.fg(SUCESSO),
                "33" => st.fg(AVISO),
                "34" => st.fg(MARCA),
                "35" | "36" | "95" => st.fg(CODIGO),
                _ => st,
            };
        }
        resto = depois;
    }
    out.push((limpar_com_tab(resto), st));
    out.retain(|t| !t.0.is_empty());
    // a linha nova do fim costuma vir antes da volta à cor normal
    while let Some(t) = out.last_mut() {
        t.0.truncate(t.0.trim_end().len());
        if !t.0.is_empty() {
            break;
        }
        out.pop();
    }
    out
}

/// O que vem antes da próxima mudança de cor (`ESC[1;31m`), os números dela e o que vem depois.
fn proxima_cor(s: &str) -> Option<(&str, &str, &str)> {
    s.match_indices("\x1b[").find_map(|(i, _)| {
        let d = &s[i + 2..];
        let n = d.find(|c: char| !c.is_ascii_digit() && c != ';')?;
        d[n..].starts_with('m').then(|| (&s[..i], &d[..n], &d[n + 1..]))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn so_as_cores_passam() {
        let t = trechos("a\x1b[1m\x1b[34mtítulo\x1b[0m b\x1b[2J\x1b[90mfraco\x1b]0;x\x07\x1b[0m");
        let textos: Vec<&str> = t.iter().map(|t| t.0.as_str()).collect();
        assert_eq!(textos, ["a", "título", " b", "fraco"]);
        assert_eq!(t[1].1, Style::new().fg(MARCA).add_modifier(Modifier::BOLD));
        assert_eq!((t[2].1.fg, t[3].1.fg), (Some(TEXTO), Some(TEXTO_FRACO)));
        assert_eq!(trechos("a\x1b[90m\nb\n\x1b[0m\n").last().unwrap().0, "\nb");
        assert!(trechos("").is_empty());
        assert_eq!(trechos("\x1b[31").len(), 0);
    }
}
