//! Menus de `/comando` e `@arquivo` acima da caixa de digitação. A ordem das
//! sugestões é a mesma da tela antiga (`src/services/completion.ts`).
use crate::motor::{Argumento, Comando, Estado, Opcao};
use crate::texto::revelar;
use std::ops::Range;
use std::path::Path;

pub const A_VISTA: usize = 8;
const MAX_ARQUIVOS: usize = 20_000;

#[derive(Default)]
pub struct Item {
    pub rotulo: String,
    /// O que se manda ao motor, numa lista de escolher.
    pub valor: String,
    pub dica: String,
    /// Letras digitadas, dentro do rótulo.
    pub acha: Range<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tipo {
    Comando,
    Arquivo,
    /// De um prompt de MCP: `nome=`.
    Argumento,
    /// De um valor: não mexe no que está escrito na caixa.
    Escolha(Escolha),
}

pub struct Menu {
    pub tipo: Tipo,
    /// Trecho da entrada que a escolha substitui.
    pub troca: Range<usize>,
    pub itens: Vec<Item>,
    pub atual: usize,
}

impl Menu {
    /// Primeiro item à vista.
    pub fn topo(&self) -> usize {
        (self.atual + 1).saturating_sub(A_VISTA)
    }

    pub fn mover(&mut self, desce: bool) {
        let n = self.itens.len();
        self.atual = if desce { self.atual + 1 } else { self.atual + n - 1 } % n;
    }
}

/// Onde `busca` (em minúsculas) aparece em `s`, sem ligar para maiúsculas.
fn achar(s: &str, busca: &str, de: usize) -> Option<Range<usize>> {
    s[de..].char_indices().map(|(i, _)| de + i).chain([s.len()]).find_map(|i| {
        let mut fim = i;
        let mut letras = s[i..].chars();
        for b in busca.chars() {
            let c = letras.next()?;
            if !c.to_lowercase().eq(b.to_lowercase()) {
                return None;
            }
            fim += c.len_utf8();
        }
        Some(i..fim)
    })
}

pub fn abrir(texto: &str, cursor: usize, comandos: &[Comando], arquivos: &[String]) -> Option<Menu> {
    let antes = &texto[..cursor];
    let ini = antes.rfind([' ', '\n']).map_or(0, |i| i + 1);
    let palavra = &antes[ini..];
    let (tipo, itens) = if let Some(q) = palavra.strip_prefix('/').filter(|q| ini == 0 && !q.contains('/')) {
        // começa igual primeiro; depois, quem tem as letras no meio
        let mut achados: Vec<_> = comandos.iter().filter_map(|c| Some((achar(&c.name, q, 1)?, c))).collect();
        achados.sort_by_key(|(r, c)| (r.start > 1, r.end - r.start + 1 < c.name.len()));
        let item = |(acha, c): (_, &Comando)| Item { rotulo: c.name.clone(), dica: c.hint.clone(), acha, ..Default::default() };
        (Tipo::Comando, achados.into_iter().map(item).collect::<Vec<_>>())
    } else if antes.starts_with("/mcp:") && ini > 0 {
        let nome = antes.split([' ', '\n']).next()?;
        let c = comandos.iter().find(|c| c.name == nome)?;
        let comeca = |a: &&Argumento| !palavra.contains('=') && a.name.to_lowercase().starts_with(&palavra.to_lowercase());
        let item =
            |a: &Argumento| Item { rotulo: format!("{}=", a.name), dica: a.hint.clone(), acha: 0..palavra.len(), ..Default::default() };
        (Tipo::Argumento, c.args.iter().filter(comeca).map(item).collect())
    } else {
        let q = palavra.strip_prefix('@')?;
        let q = q.strip_prefix("./").unwrap_or(q);
        let mut achados: Vec<_> = arquivos.iter().filter_map(|a| Some((nota(a, q)?, a))).collect();
        achados.sort_by(|((na, _), a), ((nb, _), b)| na.cmp(nb).then(a.len().cmp(&b.len())).then(a.cmp(b)));
        achados.truncate(50);
        (Tipo::Arquivo, achados.into_iter().map(|((_, acha), a)| Item { rotulo: a.clone(), acha, ..Default::default() }).collect())
    };
    (!itens.is_empty()).then_some(Menu { tipo, troca: ini..cursor, itens, atual: 0 })
}

/// O que se escolhe numa lista.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Escolha {
    Raciocinio,
    Modelo,
    Modo,
    Conversa,
}

impl Escolha {
    pub fn titulo(self) -> &'static str {
        match self {
            Escolha::Raciocinio => "Raciocínio",
            Escolha::Modelo => "Modelo",
            Escolha::Modo => "Modo",
            Escolha::Conversa => "Conversas",
        }
    }

    /// No meio de uma frase.
    pub fn nome(self) -> &'static str {
        match self {
            Escolha::Raciocinio => "o raciocínio",
            Escolha::Modelo => "o modelo",
            Escolha::Modo => "o modo",
            Escolha::Conversa => "a conversa",
        }
    }

    /// As opções que vêm com o estado, e a que está valendo. As conversas só vêm quando pedidas.
    pub fn opcoes(self, e: &Estado) -> (&[Opcao], &str) {
        match self {
            Escolha::Raciocinio => (&e.choices.reasoning, &e.level),
            Escolha::Modelo => (&e.choices.model, &e.model),
            Escolha::Modo => (&e.choices.mode, &e.mode),
            Escolha::Conversa => (&[], e.conversation.as_deref().unwrap_or("")),
        }
    }
}

/// A lista, já no valor atual.
pub fn escolher(qual: Escolha, opcoes: &[Opcao], vale: &str) -> Menu {
    let item = |o: &Opcao| {
        let atual = if o.value == vale { "atual" } else { "" };
        let dica = [atual, &o.hint].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · ");
        // o título de uma conversa é texto de quem escreveu
        Item { rotulo: revelar(&o.label).replace('\n', " "), valor: o.value.clone(), dica, acha: 0..0 }
    };
    let atual = opcoes.iter().position(|o| o.value == vale).unwrap_or(0);
    Menu { tipo: Tipo::Escolha(qual), troca: 0..0, itens: opcoes.iter().map(item).collect(), atual }
}

/// Quanto menor, melhor: caminho igual, começo do caminho, começo do nome, meio.
fn nota(a: &str, q: &str) -> Option<(usize, Range<usize>)> {
    if q.is_empty() {
        return Some((a.matches('/').count(), 0..0));
    }
    let nome = a.rfind('/').map_or(0, |i| i + 1);
    let primeiro = achar(a, q, 0)?;
    if primeiro.start == 0 {
        return Some((usize::from(primeiro.end != a.len()), primeiro));
    }
    match achar(a, q, nome) {
        Some(r) if r.start == nome => Some((2, r)),
        Some(r) => Some((4, r)),
        None if a[..primeiro.start].ends_with('/') => Some((3, primeiro)),
        None => Some((5, primeiro)),
    }
}

/// Arquivos da pasta atual, respeitando o `.gitignore`.
pub fn listar(raiz: &Path) -> Vec<String> {
    // -z: sem ele o git escreve "a\303\247" no lugar de acento
    let git = std::process::Command::new("git")
        .args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .current_dir(raiz)
        .stdin(std::process::Stdio::null())
        .output();
    if let Ok(o) = git
        && o.status.success()
        && !o.stdout.is_empty()
    {
        let nomes = String::from_utf8_lossy(&o.stdout);
        return nomes.split('\0').filter(|n| visivel(n)).take(MAX_ARQUIVOS).map(String::from).collect();
    }
    let mut out = Vec::new();
    let mut pastas = vec![raiz.to_path_buf()];
    while let Some(p) = pastas.pop() {
        for e in std::fs::read_dir(&p).into_iter().flatten().flatten() {
            let nome = e.file_name();
            let nome = nome.to_string_lossy();
            let pular = ["node_modules", "dist", "build", "target", "__pycache__"];
            if nome.starts_with('.') || pular.contains(&nome.as_ref()) {
                continue;
            }
            match e.file_type() {
                Ok(t) if t.is_dir() => pastas.push(e.path()),
                Ok(t) if t.is_file() => {
                    let a = e
                        .path()
                        .strip_prefix(raiz)
                        .map(|a| a.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"))
                        .unwrap_or_default();
                    if visivel(&a) {
                        out.push(a);
                    }
                }
                _ => {}
            }
            if out.len() >= MAX_ARQUIVOS {
                return out;
            }
        }
    }
    out
}

/// Nome de arquivo pode ter até comando de terminal dentro: esses ficam de fora.
fn visivel(n: &str) -> bool {
    !n.is_empty() && !n.chars().any(char::is_control)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comandos_de_teste() -> Vec<Comando> {
        let nomes = ["/copiar", "/arquivo", "/exemplo", "/sair", "/arq"];
        let mut v: Vec<Comando> = nomes.iter().map(|n| Comando { name: n.to_string(), ..Default::default() }).collect();
        let args = ["cidade", "dia"].map(|n| Argumento { name: n.into(), hint: String::new() }).to_vec();
        v.push(Comando { name: "/mcp:tempo:previsao".into(), args, ..Default::default() });
        v
    }

    fn nomes(t: &str, arquivos: &[&str]) -> Vec<String> {
        let a: Vec<String> = arquivos.iter().map(|a| a.to_string()).collect();
        abrir(t, t.len(), &comandos_de_teste(), &a).map_or(vec![], |m| m.itens.into_iter().map(|i| i.rotulo).collect())
    }

    #[test]
    fn comandos() {
        assert_eq!(nomes("/", &[]).len(), 6);
        assert_eq!(nomes("/AR", &[]), ["/arquivo", "/arq", "/copiar"]);
        assert_eq!(nomes("/arq", &[]), ["/arq", "/arquivo"]); // o nome inteiro vem primeiro
        assert_eq!(nomes("/mcp:t", &[]), ["/mcp:tempo:previsao"]);
        assert_eq!(nomes("/mcp:tempo:previsao ", &[]), ["cidade=", "dia="]);
        assert_eq!(nomes("/mcp:tempo:previsao cidade=Natal d", &[]), ["dia="]);
        assert_eq!(nomes("/mcp:tempo:previsao cidade=", &[]), [""; 0]);
        assert_eq!(nomes("/ar x", &[]), [""; 0]);
        assert_eq!(nomes("oi /ar", &[]), [""; 0]);
        assert_eq!(nomes("/usr/bin", &[]), [""; 0]);
    }

    #[test]
    fn arquivos_na_ordem_da_tela_antiga() {
        let a = ["docs/app.md", "src/app.rs", "app", "x/maapp.rs", "app/z", "Ação.txt"];
        assert_eq!(nomes("veja @app", &a), ["app", "app/z", "src/app.rs", "docs/app.md", "x/maapp.rs"]);
        assert_eq!(nomes("@AÇ", &a), ["Ação.txt"]);
        assert_eq!(nomes("@nada", &a), [""; 0]);
    }

    #[test]
    fn marca_as_letras_digitadas() {
        let m = abrir("@PP.r", 5, &comandos_de_teste(), &["src/app.rs".into()]).unwrap();
        let i = &m.itens[0];
        assert_eq!(&i.rotulo[i.acha.clone()], "pp.r");
    }

    #[test]
    fn o_item_atual_fica_a_vista() {
        let mut m = Menu { tipo: Tipo::Comando, troca: 0..0, itens: Vec::new(), atual: 0 };
        m.itens.extend((0..20).map(|_| Item::default()));
        m.mover(false);
        assert_eq!((m.atual, m.topo()), (19, 12));
        m.mover(true);
        assert_eq!((m.atual, m.topo()), (0, 0));
    }
}
