//! O nome em letras grandes. Escolhe o maior que cabe na largura E na altura;
//! nunca corta uma letra no meio.

const INTEIRO: [&str; 6] = [
    "███████╗██╗██╗     ██╗ ██████╗ ██████╗ ███╗   ██╗███████╗██╗      ██████╗ ██╗    ██╗███████╗██████╗",
    "██╔════╝██║██║     ██║██╔════╝██╔═══██╗████╗  ██║██╔════╝██║     ██╔═══██╗██║    ██║██╔════╝██╔══██╗",
    "███████╗██║██║     ██║██║     ██║   ██║██╔██╗ ██║█████╗  ██║     ██║   ██║██║ █╗ ██║█████╗  ██████╔╝",
    "╚════██║██║██║     ██║██║     ██║   ██║██║╚██╗██║██╔══╝  ██║     ██║   ██║██║███╗██║██╔══╝  ██╔══██╗",
    "███████║██║███████╗██║╚██████╗╚██████╔╝██║ ╚████║██║     ███████╗╚██████╔╝╚███╔███╔╝███████╗██║  ██║",
    "╚══════╝╚═╝╚══════╝╚═╝ ╚═════╝ ╚═════╝ ╚═╝  ╚═══╝╚═╝     ╚══════╝ ╚═════╝  ╚══╝╚══╝ ╚══════╝╚═╝  ╚═╝",
];
/// Coluna em que começa o "FLOWER".
const MEIO: usize = 49;
const NOME: &str = "SILICONFLOWER";
/// Linhas que precisam sobrar para a saudação, a caixa de digitação e a barra.
const RESTO: usize = 9;

fn largura(linhas: &[String]) -> usize {
    linhas.iter().map(|l| l.chars().count()).max().unwrap_or(0)
}

pub fn logo(colunas: u16, linhas: u16) -> Vec<String> {
    let inteiro: Vec<String> = INTEIRO.iter().map(|l| l.to_string()).collect();
    let pedaco = |f: &dyn Fn(&str) -> String| INTEIRO.iter().map(|l| f(l).trim_end().to_string()).collect::<Vec<_>>();
    let mut empilhado = pedaco(&|l| l.chars().take(MEIO).collect());
    empilhado.extend(pedaco(&|l| l.chars().skip(MEIO).collect()));
    for arte in [inteiro, empilhado, vec![NOME.to_string()]] {
        let cabe_na_altura = arte.len() == 1 || arte.len() + RESTO <= linhas as usize;
        if largura(&arte) < colunas as usize && cabe_na_altura {
            return arte;
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escolhe_pela_largura_e_pela_altura() {
        assert_eq!(logo(120, 40).len(), 6);
        assert_eq!(logo(80, 24).len(), 12);
        assert_eq!(logo(80, 20), vec![NOME]); // largo, mas baixo demais
        assert_eq!(logo(120, 14), vec![NOME]);
        assert_eq!(logo(40, 40), vec![NOME]);
        assert!(logo(13, 40).is_empty());
    }

    #[test]
    fn o_corte_cai_entre_o_silicon_e_o_flower() {
        let l = logo(80, 24);
        assert!(l[0].ends_with("███╗   ██╗"), "{}", l[0]);
        assert!(l[6].starts_with("███████╗██╗ "), "{}", l[6]);
    }

    #[test]
    fn nunca_passa_da_tela() {
        for w in 1..=300 {
            for h in 1..=80 {
                let l = logo(w, h);
                assert!(largura(&l) < w as usize || l.is_empty());
                assert!(l.len() <= 1 || l.len() < h as usize);
            }
        }
    }
}
