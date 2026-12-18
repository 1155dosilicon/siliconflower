//! Uma ferramenta que o motor usou: uma linha só, com a saída ao vivo enquanto
//! roda, o diff quando mexe em arquivo e o erro quando falha.
use crate::diff;
use crate::linha::{Linha, Trecho, cortar, fatiar};
use crate::tema::*;
use crate::texto::{limpar, revelar};
use ratatui::style::{Color, Modifier, Style};
use serde_json::Value;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

const AO_VIVO: usize = 3;
const DIFF_MAX: usize = 60;
/// Da saída ao vivo só interessa o fim.
const SAIDA_MAX: usize = 8000;

pub struct Ferramenta {
    pub id: String,
    pub nome: String,
    resumo: String,
    args: String,
    saida: String,
    pub andamento: Option<String>,
    fim: Option<Fim>,
    inicio: Instant,
}

struct Fim {
    texto: String,
    erro: bool,
    diff: Option<String>,
    durou: Duration,
}

impl Ferramenta {
    pub fn nova(id: String, nome: String, args: &str, agora: Instant) -> Ferramenta {
        let v: Option<Value> = serde_json::from_str(args).ok();
        let bonito = v.as_ref().and_then(|v| serde_json::to_string_pretty(v).ok()).unwrap_or_else(|| args.into());
        let resumo = v.as_ref().map_or(args.into(), resumir);
        Ferramenta {
            id,
            nome: revelar(&nome),
            resumo: uma_linha(&resumo),
            args: revelar(&bonito),
            saida: String::new(),
            andamento: None,
            fim: None,
            inicio: agora,
        }
    }

    pub fn rodando(&self) -> bool {
        self.fim.is_none()
    }

    pub fn cor(&self) -> Color {
        match &self.fim {
            None => MARCA,
            Some(f) if f.erro => ERRO,
            Some(_) => SUCESSO,
        }
    }

    pub fn saiu(&mut self, t: &str) {
        self.saida.push_str(t);
        let mut sobra = self.saida.len().saturating_sub(SAIDA_MAX);
        while !self.saida.is_char_boundary(sobra) {
            sobra += 1;
        }
        self.saida.drain(..sobra);
    }

    pub fn acabou(&mut self, texto: &str, erro: bool, diff: Option<&str>, agora: Instant) {
        let durou = agora.saturating_duration_since(self.inicio);
        self.fim = Some(Fim { texto: revelar(texto), erro, diff: diff.map(limpar), durou });
        self.saida = String::new();
        self.andamento = None;
    }

    pub fn linhas(&self, largura: usize, detalhes: bool) -> Vec<Linha> {
        let fraco = Style::new().fg(TEXTO_FRACO);
        let durou = self.fim.as_ref().filter(|f| f.durou.as_secs() > 0).map_or(String::new(), |f| format!("  {}s", f.durou.as_secs()));
        let cabe = largura.saturating_sub(self.nome.width() + 2 + durou.width());
        let mut trechos: Vec<Trecho> = vec![(self.nome.clone(), Style::new().add_modifier(Modifier::BOLD))];
        if cabe >= 4 && !self.resumo.is_empty() {
            trechos.push((format!("  {}", encurtar(&self.resumo, cabe)), fraco));
        }
        trechos.push((durou, fraco));
        let mut out = em_linhas(&trechos, largura);
        let dentro = largura.saturating_sub(2).max(1);
        let mut por = |novas: Vec<Linha>, marca: &str| {
            for mut l in novas {
                l.antes(marca, fraco, None);
                l.logica = out.last().map_or(0, |u: &Linha| u.logica) + 1;
                out.push(l);
            }
        };
        if detalhes {
            por(texto(&self.args, dentro, fraco, usize::MAX), "│ ");
        }
        match &self.fim {
            None => {
                let t = match &self.andamento {
                    Some(a) => vec![a.clone()],
                    None => ultimas_linhas(&self.saida, AO_VIVO),
                };
                for l in t {
                    por(em_linhas(&[(encurtar(&l, dentro), fraco)], dentro), "│ ");
                }
            }
            Some(f) if f.erro => {
                let quantas = if detalhes { usize::MAX } else { 4 };
                por(texto(&f.texto, dentro, Style::new().fg(ERRO), quantas), "  ");
            }
            Some(f) => {
                if let Some(d) = &f.diff {
                    let mut l = diff::desenhar(d, dentro);
                    let sobra = l.len().saturating_sub(DIFF_MAX);
                    if !detalhes && sobra > 0 {
                        l.truncate(DIFF_MAX);
                        l.push(Linha::enfeite(format!("… mais {sobra} linhas: /detalhes mostra"), fraco));
                    }
                    por(l, "  ");
                } else if detalhes {
                    por(texto(&f.texto, dentro, fraco, usize::MAX), "  ");
                }
            }
        }
        out
    }
}

fn em_linhas(t: &[Trecho], largura: usize) -> Vec<Linha> {
    let tudo: String = t.iter().map(|t| t.0.as_str()).collect();
    fatiar(t, &cortar(&tudo, largura), false)
}

/// As linhas que têm algo, até `quantas`, cada uma inteira.
fn texto(t: &str, largura: usize, st: Style, quantas: usize) -> Vec<Linha> {
    let cheias: Vec<&str> = t.lines().filter(|l| !l.trim().is_empty()).collect();
    let mut out: Vec<Linha> = cheias.iter().take(quantas).flat_map(|l| em_linhas(&[(l.to_string(), st)], largura)).collect();
    if cheias.len() > quantas {
        out.push(Linha::enfeite(format!("… mais {} linhas: /detalhes mostra", cheias.len() - quantas), Style::new().fg(TEXTO_FRACO)));
    }
    out
}

/// O argumento que diz o que a ferramenta vai fazer.
fn resumir(v: &Value) -> String {
    const PRINCIPAIS: [&str; 10] = ["command", "path", "source", "pattern", "query", "url", "description", "prompt", "name", "taskId"];
    let Some(o) = v.as_object() else { return v.to_string() };
    let principal = PRINCIPAIS.iter().find_map(|c| o.get(*c)).or_else(|| o.values().find(|v| v.is_string()));
    match principal {
        Some(Value::String(s)) => na_pasta(s, std::env::current_dir().ok().as_deref()),
        Some(v) => v.to_string(),
        None if o.is_empty() => String::new(),
        None => v.to_string(),
    }
}

/// Caminho dentro da pasta do projeto: o começo, que é sempre o mesmo, não diz nada.
fn na_pasta(s: &str, pasta: Option<&std::path::Path>) -> String {
    let dentro = pasta.and_then(|p| std::path::Path::new(s).strip_prefix(p).ok()).filter(|d| !d.as_os_str().is_empty());
    dentro.map_or(s.into(), |d| d.to_string_lossy().into_owned())
}

fn uma_linha(s: &str) -> String {
    revelar(s).split_whitespace().collect::<Vec<_>>().join(" ")
}

fn encurtar(s: &str, largura: usize) -> String {
    if s.width() <= largura {
        return s.into();
    }
    let mut w = 1;
    let t: String = s
        .graphemes(true)
        .take_while(|g| {
            w += g.width();
            w <= largura
        })
        .collect();
    format!("{t}…")
}

/// O fim da saída de um comando. Um `\r` sozinho reescreve a linha (barra de
/// progresso): vale só o que veio depois do último.
fn ultimas_linhas(s: &str, n: usize) -> Vec<String> {
    let l: Vec<String> = s
        .split('\n')
        .map(|l| revelar(l.trim_end_matches('\r').rsplit('\r').next().unwrap_or("")))
        .filter(|l| !l.trim().is_empty())
        .collect();
    l[l.len().saturating_sub(n)..].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ver(f: &Ferramenta, w: usize, d: bool) -> Vec<String> {
        let l = f.linhas(w, d);
        assert!(l.iter().all(|l| l.largura() <= w), "passou da largura {w}");
        l.iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect()).collect()
    }

    #[test]
    fn uma_linha_com_a_saida_ao_vivo_e_depois_so_a_linha() {
        let t = Instant::now();
        let mut f = Ferramenta::nova("1".into(), "execute_command".into(), r#"{"command":"npm\n  test","timeout":5}"#, t);
        assert_eq!(ver(&f, 40, false), ["execute_command  npm test"]);
        f.saiu("um\ndois\ntrês\n10%\r50%\r\x1b[32m90%\n");
        assert_eq!(ver(&f, 40, false)[1..], ["│ dois", "│ três", "│ 90%"]);
        f.acabou("Código de saída: 0\ntudo", false, None, t + Duration::from_secs(3));
        assert_eq!(ver(&f, 40, false), ["execute_command  npm test  3s"]);
        assert_eq!(ver(&f, 22, false), ["execute_command  3s"]);
        assert!(ver(&f, 40, true).iter().any(|l| l == "  tudo"));
    }

    #[test]
    fn erro_e_diff_aparecem() {
        let t = Instant::now();
        let mut f = Ferramenta::nova("1".into(), "edit_file".into(), r#"{"path":"a.ts","oldText":"x"}"#, t);
        f.acabou("ok", false, Some("@@ -1 +1 @@\n-x\n+y"), t);
        let l = ver(&f, 40, false).join("\n");
        assert!(l.starts_with("edit_file  a.ts\n") && l.contains("- x") && l.contains("+ y"), "{l}");
        f.acabou("um\ndois\n\ntrês\nquatro\ncinco", true, None, t);
        assert_eq!(ver(&f, 40, false)[1..], ["  um", "  dois", "  três", "  quatro", "  … mais 1 linhas: /detalhes mostra"]);
        for w in 1..60 {
            f.linhas(w, true);
        }
    }

    #[test]
    fn caminho_do_projeto_fica_curto() {
        let p = Some(std::path::Path::new("/casa/proj"));
        for (de, para) in [
            ("/casa/proj/src/a.ts", "src/a.ts"),
            ("/casa/proj", "/casa/proj"),
            ("/casa/projeto/a", "/casa/projeto/a"),
            ("ls /casa/proj", "ls /casa/proj"),
        ] {
            assert_eq!(na_pasta(de, p), para);
        }
    }

    #[test]
    fn comando_disfarcado_aparece_como_e() {
        let f = Ferramenta::nova("1".into(), "execute_command".into(), "{\"command\":\"echo \u{202e}mr\"}", Instant::now());
        assert_eq!(ver(&f, 60, false), ["execute_command  echo <U+202E>mr"]);
    }
}
