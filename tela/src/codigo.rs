//! Cores do código. Usa as cores ANSI do terminal (azul, ciano, verde…), e não
//! RGB, para combinar com o tema que o terminal já tem.
use ratatui::style::{Color, Style};
use std::ops::Range;

const CHAVE: Color = Color::Blue;
const TIPO: Color = Color::Cyan;
const COMENTARIO: Color = Color::Green;
const NUMERO: Color = Color::Green;
const CADEIA: Color = Color::Red;
const META: Color = Color::DarkGray;

#[derive(Clone, Copy, Default)]
struct Ling {
    linha: &'static [&'static str],
    bloco: Option<(&'static str, &'static str)>,
    aspas: &'static str,
    /// Aspas que podem atravessar linhas.
    longas: &'static str,
    chaves: &'static str,
    tipos: &'static str,
    /// `Nome` com maiúscula é tipo.
    maiuscula: bool,
    sem_caixa: bool,
    /// Começo de anotação ou diretiva: `#[`, `@`, `#include`.
    meta: &'static [&'static str],
    cifrao: bool,
    /// Cadeia seguida de `:` é nome de campo.
    campos: bool,
    marcacao: bool,
}

const C: Ling = Ling {
    linha: &["//"],
    bloco: Some(("/*", "*/")),
    aspas: "\"'",
    longas: "",
    chaves: "",
    tipos: "",
    maiuscula: true,
    sem_caixa: false,
    meta: &[],
    cifrao: false,
    campos: false,
    marcacao: false,
};

fn ling(nome: &str) -> Option<Ling> {
    Some(match nome.to_ascii_lowercase().as_str() {
        "rust" | "rs" => Ling {
            longas: "\"",
            chaves: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
            tipos: "bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize",
            meta: &["#[", "#!["],
            ..C
        },
        "js" | "javascript" | "jsx" | "mjs" | "ts" | "typescript" | "tsx" => Ling {
            aspas: "\"'`",
            longas: "`",
            chaves: "abstract as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while yield",
            tipos: "any bigint boolean console never number object string symbol unknown",
            meta: &["@"],
            ..C
        },
        "python" | "py" => Ling {
            linha: &["#"],
            bloco: None,
            chaves: "and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return True try while with yield",
            tipos: "bool bytes dict enumerate float int isinstance len list object open print range self set sorted str super tuple type zip",
            meta: &["@"],
            ..C
        },
        "bash" | "sh" | "shell" | "zsh" | "console" | "fish" => Ling {
            linha: &["#"],
            bloco: None,
            longas: "\"'",
            chaves: "case do done elif else esac fi for function if in select then until while",
            tipos: "alias bun cargo cat cd chmod chown cp curl echo eval exec exit export find git grep kill local ls mkdir mv npm printf pwd read return rm sed set shift source sudo test trap unset wget",
            maiuscula: false,
            cifrao: true,
            ..C
        },
        "json" | "jsonc" | "json5" => Ling { aspas: "\"", chaves: "true false null", maiuscula: false, campos: true, ..C },
        "toml" | "ini" | "conf" | "cfg" | "env" => {
            Ling { linha: &["#", ";"], bloco: None, longas: "", chaves: "true false", maiuscula: false, cifrao: true, meta: &["["], ..C }
        }
        "yaml" | "yml" => Ling { linha: &["#"], bloco: None, chaves: "true false null yes no", maiuscula: false, campos: true, ..C },
        "c" | "h" | "cpp" | "c++" | "cc" | "hpp" | "cs" | "csharp" | "java" | "kotlin" | "kt" | "swift" | "php" | "dart" | "zig" => Ling {
            chaves: "abstract auto break case catch class const constexpr continue default delete do else enum explicit extends extern false final finally for foreach friend fun func function goto if implements import in inline interface internal let namespace new null nullptr operator override package private protected public return sealed sizeof static struct super switch template this throw throws true try typedef typename union using val var virtual void volatile when while",
            tipos: "bool boolean byte char double float int long short signed size_t string uint8_t uint16_t uint32_t uint64_t unsigned",
            meta: &["#", "@"],
            ..C
        },
        "go" | "golang" => Ling {
            aspas: "\"'`",
            longas: "`",
            chaves: "break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var",
            tipos: "any bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 append cap copy len make new panic print println",
            ..C
        },
        "sql" | "mysql" | "postgres" | "postgresql" | "sqlite" => Ling {
            linha: &["--"],
            chaves: "add all alter and as asc begin between by case column commit constraint create cross database default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then transaction trigger truncate union unique update values view when where with",
            tipos: "avg bigint blob boolean char count date decimal float int integer json max min numeric real serial sum text timestamp uuid varchar",
            maiuscula: false,
            sem_caixa: true,
            ..C
        },
        "ruby" | "rb" | "lua" | "perl" | "r" | "elixir" | "make" | "makefile" | "dockerfile" | "docker" | "cmake" | "nix"
        | "powershell" => Ling {
            linha: if matches!(nome, "lua") { &["--"] } else { &["#"] },
            bloco: None,
            chaves: "and begin break case class def do else elseif elsif end ensure false for function goto if in local module next nil not or redo repeat require rescue retry return self super then true undef unless until when while yield FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER VOLUME",
            cifrao: true,
            ..C
        },
        "css" | "scss" | "less" => Ling { linha: &[], maiuscula: false, meta: &["@"], ..C },
        "html" | "xml" | "svg" | "vue" | "svelte" => {
            Ling { linha: &[], bloco: Some(("<!--", "-->")), maiuscula: false, marcacao: true, ..C }
        }
        _ => return None,
    })
}

fn de_nome(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Trechos coloridos do código, em ordem. O que não aparece fica na cor do texto.
pub fn colorir(linguagem: &str, s: &str) -> Vec<(Range<usize>, Style)> {
    let Some(l) = ling(linguagem) else { return Vec::new() };
    let mut out = Vec::new();
    let mut marca = |r: Range<usize>, c: Color| out.push((r, Style::new().fg(c)));
    let fim_da_linha = |i: usize| s[i..].find('\n').map_or(s.len(), |n| i + n);
    let tem = |lista: &str, p: &str| lista.split(' ').any(|k| if l.sem_caixa { k.eq_ignore_ascii_case(p) } else { k == p });

    let mut i = 0;
    let mut dentro_da_tag = false;
    while let Some(c) = s[i..].chars().next() {
        let resto = &s[i..];
        let antes = s[..i].chars().next_back();
        let comeca_linha = s[..i].trim_end_matches([' ', '\t']).chars().next_back().is_none_or(|c| c == '\n');
        let ini = i;

        if let Some((a, f)) = l.bloco.filter(|(a, _)| resto.starts_with(a)) {
            i = resto[a.len()..].find(f).map_or(s.len(), |n| i + a.len() + n + f.len());
            marca(ini..i, COMENTARIO);
        } else if l.linha.iter().any(|p| resto.starts_with(p)) && (!matches!(c, '#' | ';') || antes.is_none_or(char::is_whitespace)) {
            i = fim_da_linha(i);
            marca(ini..i, COMENTARIO);
        } else if l.marcacao && !dentro_da_tag {
            if c == '<' {
                i += resto[1..].find(|c: char| !de_nome(c) && !matches!(c, '/' | '!' | '-' | ':')).map_or(resto.len(), |n| n + 1);
                marca(ini..i, META);
                dentro_da_tag = true;
            } else {
                i += c.len_utf8();
            }
        } else if l.marcacao && c == '>' {
            i += 1;
            marca(ini..i, META);
            dentro_da_tag = false;
        } else if l.meta.iter().any(|m| resto.starts_with(m) && (*m == "@" || comeca_linha)) {
            i += match c {
                '@' => resto[1..].find(|c| !de_nome(c)).map_or(resto.len(), |n| n + 1),
                '#' if !resto.starts_with("#[") && !resto.starts_with("#!") => {
                    resto[1..].find(|c| !de_nome(c)).map_or(resto.len(), |n| n + 1)
                }
                _ => resto.find('\n').unwrap_or(resto.len()),
            };
            marca(ini..i, META);
        } else if l.aspas.contains(c) && !(c == '\'' && antes.is_some_and(de_nome)) {
            let Some(f) = cadeia(resto, c, &l) else {
                i += 1; // `'a` do Rust: não é texto
                continue;
            };
            i += f;
            let campo = l.campos && s[i..].trim_start_matches(' ').starts_with(':');
            marca(ini..i, if campo { TIPO } else { CADEIA });
        } else if l.cifrao && c == '$' {
            let n = if resto.starts_with("${") {
                resto.find(['}', '\n']).map_or(resto.len(), |n| n + usize::from(resto[n..].starts_with('}')))
            } else {
                resto[1..].find(|c| !de_nome(c)).map_or(resto.len(), |n| n + 1)
            };
            i += n;
            if n > 1 {
                marca(ini..i, TIPO);
            }
        } else if c.is_ascii_digit() {
            i += resto.find(|c| !de_nome(c) && c != '.').unwrap_or(resto.len());
            // `1..5` e `fim 3.`: o ponto não é do número
            i -= s[ini..i].find("..").map_or(s[ini..i].len() - s[ini..i].trim_end_matches('.').len(), |n| i - ini - n);
            marca(ini..i, NUMERO);
        } else if de_nome(c) {
            i += resto.find(|c| !de_nome(c)).unwrap_or(resto.len());
            let p = &s[ini..i];
            let campo = l.campos && s[i..].starts_with(':');
            if tem(l.chaves, p) && antes != Some('.') {
                marca(ini..i, CHAVE);
            } else if campo || dentro_da_tag || tem(l.tipos, p) || (l.maiuscula && c.is_uppercase()) {
                marca(ini..i, TIPO);
            }
        } else {
            i += c.len_utf8();
        }
    }
    out
}

/// Tamanho da cadeia que começa em `s`, com as aspas.
fn cadeia(s: &str, aspa: char, l: &Ling) -> Option<usize> {
    let tripla: String = std::iter::repeat_n(aspa, 3).collect();
    if l.linha.contains(&"#") && aspa != '`' && s.starts_with(&tripla) {
        return Some(s[3..].find(&tripla).map_or(s.len(), |n| n + 6));
    }
    let rust_char = aspa == '\'' && l.meta.contains(&"#[");
    if rust_char && !s[1..].starts_with('\\') && s[1..].chars().nth(1) != Some('\'') {
        return None;
    }
    let mut pulou = false;
    for (i, c) in s.char_indices().skip(1) {
        match c {
            _ if pulou => pulou = false,
            '\\' => pulou = true,
            '\n' if !l.longas.contains(aspa) => return Some(i),
            c if c == aspa => return Some(i + c.len_utf8()),
            _ => {}
        }
    }
    Some(s.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cores(l: &str, s: &str) -> Vec<(String, Color)> {
        colorir(l, s).into_iter().map(|(r, st)| (s[r].to_string(), st.fg.unwrap())).collect()
    }
    fn tem(l: &str, s: &str, esperado: &[(&str, Color)]) {
        assert_eq!(cores(l, s), esperado.iter().map(|(t, c)| (t.to_string(), *c)).collect::<Vec<_>>());
    }

    #[test]
    fn linguagens() {
        tem("rust", "let x: &'a str = \"oi\"; // fim", &[("let", CHAVE), ("str", TIPO), ("\"oi\"", CADEIA), ("// fim", COMENTARIO)]);
        tem("rust", "#[test]\n'x' 0..10", &[("#[test]", META), ("'x'", CADEIA), ("0", NUMERO), ("10", NUMERO)]);
        tem("ts", "const a = `x\ny` + 1.5;", &[("const", CHAVE), ("`x\ny`", CADEIA), ("1.5", NUMERO)]);
        tem("bash", "echo \"a\" $HOME a#b # c", &[("echo", TIPO), ("\"a\"", CADEIA), ("$HOME", TIPO), ("# c", COMENTARIO)]);
        tem("json", "{\"a\": \"b\", \"n\": null}", &[("\"a\"", TIPO), ("\"b\"", CADEIA), ("\"n\"", TIPO), ("null", CHAVE)]);
        tem("python", "def f():\n  '''a\nb'''", &[("def", CHAVE), ("'''a\nb'''", CADEIA)]);
        tem("sql", "SELECT id from t -- x", &[("SELECT", CHAVE), ("from", CHAVE), ("-- x", COMENTARIO)]);
        tem("html", "<a href=\"x\">oi</a>", &[("<a", META), ("href", TIPO), ("\"x\"", CADEIA), (">", META), ("</a", META), (">", META)]);
        assert!(cores("text", "let x = 1").is_empty());
    }

    #[test]
    fn codigo_pela_metade_nao_trava_nem_sai_de_ordem() {
        let s = "#[a]\nfn é('x', \"ç\\\" 'a ${x} $ @ç <b c='d'> 1.. /* ``` ''' \"\"\" # -- [x";
        for l in ["rust", "ts", "python", "bash", "json", "toml", "yaml", "c", "go", "sql", "lua", "css", "html"] {
            for (i, _) in s.char_indices() {
                for t in [&s[..i], &s[i..]] {
                    let mut fim = 0;
                    for (r, _) in colorir(l, t) {
                        assert!(r.start >= fim && r.end > r.start && t.get(r.clone()).is_some(), "{l} {t:?} {r:?}");
                        fim = r.end;
                    }
                }
            }
        }
    }
}
