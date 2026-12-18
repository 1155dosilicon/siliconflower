//! Markdown vira linhas prontas para a tela, já na largura certa.
use crate::codigo::colorir;
use crate::diff;
use crate::linha::{Linha, Pedaco, Trecho, cortar, dobrar, fatiar};
use crate::tema::*;
use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Modifier, Style};
use ratatui::text::Span;
use std::borrow::Cow;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Enquanto a resposta chega, o fim do texto está pela metade: `**neg` viraria
/// asteriscos na tela e um instante depois negrito. Aqui o fim é completado, ou
/// guardado até dar para saber o que é.
fn completar(s: &str) -> Cow<'_, str> {
    let ini = s.rfind('\n').map_or(0, |i| i + 1);
    let cercas = s.lines().filter(|l| l.trim_start().starts_with("```") || l.trim_start().starts_with("~~~")).count();
    let ultima = s[ini..].trim_start();
    if ultima.starts_with("```") || ultima.starts_with("~~~") {
        // a linha que abre (ou fecha) o código ainda está chegando
        return Cow::Borrowed(&s[..ini]);
    }
    if cercas % 2 == 1 {
        return Cow::Borrowed(s);
    }
    if ultima.starts_with('|') {
        // tabela: só linhas inteiras, e só depois da linha `|---|`
        let antes = &s[..ini];
        let tabela = antes.lines().rev().take_while(|l| l.trim_start().starts_with('|')).count();
        let corte = if tabela == 1 { antes.trim_end_matches('\n').rfind('\n').map_or(0, |i| i + 1) } else { ini };
        return Cow::Borrowed(&s[..corte]);
    }
    if ini > 0 && ultima.is_empty() {
        let antes = s[..ini - 1].rfind('\n').map_or(0, |i| i + 1);
        let cabeca = s[antes..].trim();
        let sozinha = antes == 0 || !s[..antes - 1].lines().next_back().unwrap_or("").trim_start().starts_with('|');
        if cabeca.starts_with('|') && cabeca.ends_with('|') && sozinha {
            return Cow::Borrowed(&s[..antes]);
        }
    }
    // só a marca de uma lista, de um título ou de um traço: ainda não dá para saber
    let marca = ultima.trim_end();
    if !marca.is_empty() && marca.chars().all(|c| "-=*_#>`~+.)".contains(c) || c.is_ascii_digit()) {
        return Cow::Borrowed(&s[..ini]);
    }
    let limpa = s.trim_end_matches(['*', '`', '~']);
    let linha = &limpa[ini.min(limpa.len())..];
    let mut fecha = String::new();
    if linha.matches('`').count() % 2 == 1 {
        fecha.push('`');
    }
    let sem_codigo: String = linha.split('`').step_by(2).collect();
    for m in ["**", "~~"] {
        if sem_codigo.matches(m).count() % 2 == 1 {
            fecha.push_str(m);
        }
    }
    let sobra = &s[limpa.len()..];
    if fecha.is_empty() {
        // marca no fim: ou fecha algo (e o texto já está certo) ou está abrindo
        let completa = format!("{linha}{sobra}");
        let abre = !sobra.is_empty() && (completa.matches('`').count() % 2 == 1 || completa.matches("**").count() % 2 == 1 || sobra == "*");
        return Cow::Borrowed(if abre { limpa } else { s });
    }
    let base = if fecha.starts_with('`') { limpa } else { limpa.trim_end() };
    Cow::Owned(format!("{base}{fecha}"))
}

pub fn montar(texto: &str, largura: u16, chegando: bool) -> Vec<Linha> {
    let texto = if chegando { completar(texto) } else { Cow::Borrowed(texto) };
    let mut m = Montador { largura: largura.max(1) as usize, inicio: true, ..Default::default() };
    for e in Parser::new_ext(&texto, Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS) {
        m.evento(e);
    }
    m.soltar();
    if m.out.is_empty() {
        m.out.push(Linha::em_branco());
    }
    m.out
}

/// Conteúdo do último bloco de código.
pub fn ultimo_codigo(texto: &str) -> Option<String> {
    let (mut ultimo, mut atual) = (None, None::<String>);
    for e in Parser::new(texto) {
        match e {
            Event::Start(Tag::CodeBlock(_)) => atual = Some(String::new()),
            Event::Text(t) => {
                if let Some(a) = &mut atual {
                    a.push_str(&t);
                }
            }
            Event::End(TagEnd::CodeBlock) => ultimo = atual.take().map(|c| c.trim_end_matches('\n').to_string()),
            _ => {}
        }
    }
    ultimo
}

/// O que vai à esquerda do texto: a marca da lista só na primeira linha, a da citação em todas.
struct Margem {
    primeira: Option<Trecho>,
    resto: Trecho,
}

#[derive(Default)]
struct Lista {
    numero: Option<u64>,
    solta: bool,
    itens: usize,
}

#[derive(Default)]
struct Tabela {
    lados: Vec<Alignment>,
    linhas: Vec<Vec<Vec<Trecho>>>,
}

#[derive(Default)]
struct Montador {
    largura: usize,
    out: Vec<Linha>,
    /// Próximo número de linha do texto.
    logica: usize,
    margens: Vec<Margem>,
    /// Nada foi escrito ainda no bloco de fora: não precisa de linha em branco.
    inicio: bool,
    linha: Vec<Trecho>,
    estilos: Vec<Style>,
    listas: Vec<Lista>,
    /// Começo do texto do link atual em `linha`, e o endereço.
    links: Vec<(usize, String)>,
    codigo: Option<(String, String)>,
    tabela: Option<Tabela>,
}

impl Montador {
    fn estilo(&self) -> Style {
        self.estilos.iter().fold(Style::new(), |a, b| a.patch(*b))
    }

    fn texto(&mut self, s: &str) {
        let st = self.estilo();
        self.linha.push((s.to_string(), st));
    }

    fn evento(&mut self, e: Event) {
        match e {
            Event::Start(t) => self.abrir(t),
            Event::End(t) => self.fechar(t),
            Event::Text(t) => match &mut self.codigo {
                Some((_, c)) => c.push_str(&t),
                None => self.texto(&t),
            },
            Event::Code(t) => {
                let st = self.estilo().fg(CODIGO);
                self.linha.push((t.to_string(), st));
            }
            Event::InlineHtml(t) if matches!(t.as_ref(), "<br>" | "<br/>" | "<br />") => self.texto("\n"),
            Event::Html(t) | Event::InlineHtml(t) => {
                let st = self.estilo().fg(TEXTO_FRACO);
                self.linha.push((t.to_string(), st));
            }
            // o modelo quebra a linha porque quer: não junta como um navegador faria
            Event::SoftBreak | Event::HardBreak => self.texto("\n"),
            Event::Rule => {
                self.espaco();
                let w = self.util();
                self.por(vec![Linha::enfeite("─".repeat(w), Style::new().fg(BORDA))]);
            }
            Event::TaskListMarker(feito) => {
                let (t, c) = if feito { ("[x] ", SUCESSO) } else { ("[ ] ", TEXTO_FRACO) };
                self.linha.push((t.into(), Style::new().fg(c)));
            }
            Event::FootnoteReference(t) | Event::InlineMath(t) | Event::DisplayMath(t) => self.texto(&t),
        }
    }

    fn abrir(&mut self, t: Tag) {
        let fraco = Style::new().fg(TEXTO_FRACO);
        match t {
            Tag::Paragraph => {
                self.espaco();
                if let Some(l) = self.listas.last_mut() {
                    l.solta = true;
                }
            }
            Tag::Heading { level, .. } => {
                self.espaco();
                let st = Style::new().add_modifier(Modifier::BOLD);
                self.estilos.push(if level <= HeadingLevel::H2 { st.fg(MARCA) } else { st });
            }
            Tag::BlockQuote(_) => {
                self.espaco();
                self.inicio = true;
                self.estilos.push(fraco.add_modifier(Modifier::ITALIC));
                self.margens.push(Margem { primeira: None, resto: ("│ ".into(), Style::new().fg(BORDA)) });
            }
            Tag::CodeBlock(k) => {
                self.espaco();
                let nome = if let CodeBlockKind::Fenced(n) = &k { n.split([' ', ',', '{']).next().unwrap_or("") } else { "" };
                self.codigo = Some((nome.to_string(), String::new()));
            }
            Tag::HtmlBlock => self.espaco(),
            Tag::List(numero) => {
                if self.listas.is_empty() || !self.margens.last().is_some_and(|m| m.resto.0.trim().is_empty()) {
                    self.espaco();
                } else {
                    self.soltar();
                }
                self.listas.push(Lista { numero, ..Default::default() });
            }
            Tag::Item => {
                let l = self.listas.last_mut().expect("item dentro de lista");
                let marca = match &mut l.numero {
                    Some(n) => {
                        *n += 1;
                        format!("{}. ", *n - 1)
                    }
                    None => "• ".into(),
                };
                let separa = l.solta && l.itens > 0;
                l.itens += 1;
                if separa {
                    self.inicio = false;
                    self.espaco();
                }
                self.inicio = true;
                let resto = (" ".repeat(marca.width()), Style::new());
                self.margens.push(Margem { primeira: Some((marca, Style::new().fg(MARCA))), resto });
            }
            Tag::Table(lados) => {
                self.espaco();
                self.tabela = Some(Tabela { lados, linhas: Vec::new() });
            }
            Tag::TableHead | Tag::TableRow => {
                if let Some(t) = &mut self.tabela {
                    t.linhas.push(Vec::new());
                }
            }
            Tag::Emphasis => self.estilos.push(Style::new().add_modifier(Modifier::ITALIC)),
            Tag::Strong => self.estilos.push(Style::new().add_modifier(Modifier::BOLD)),
            Tag::Strikethrough => self.estilos.push(Style::new().add_modifier(Modifier::CROSSED_OUT)),
            Tag::Link { dest_url, .. } => {
                self.links.push((self.linha.len(), dest_url.to_string()));
                self.estilos.push(Style::new().add_modifier(Modifier::UNDERLINED));
            }
            Tag::Image { dest_url, .. } => {
                self.links.push((self.linha.len(), dest_url.to_string()));
                self.estilos.push(fraco);
                self.texto("imagem: ");
            }
            _ => {}
        }
    }

    fn fechar(&mut self, t: TagEnd) {
        match t {
            TagEnd::Paragraph | TagEnd::HtmlBlock => self.soltar(),
            TagEnd::Heading(_) => {
                self.soltar();
                self.estilos.pop();
            }
            TagEnd::BlockQuote(_) => {
                self.soltar();
                self.estilos.pop();
                self.margens.pop();
                self.inicio = false;
            }
            TagEnd::CodeBlock => {
                if let Some((nome, c)) = self.codigo.take() {
                    self.bloco_de_codigo(&nome, c.strip_suffix('\n').unwrap_or(&c));
                }
            }
            TagEnd::List(_) => {
                self.listas.pop();
                self.inicio = false;
            }
            TagEnd::Item => {
                self.soltar();
                // item vazio: a marca ainda não foi escrita
                if self.margens.last().is_some_and(|m| m.primeira.is_some()) {
                    self.por(vec![Linha::em_branco()]);
                }
                self.margens.pop();
                self.inicio = false;
            }
            TagEnd::TableCell => {
                let c = std::mem::take(&mut self.linha);
                if let Some(l) = self.tabela.as_mut().and_then(|t| t.linhas.last_mut()) {
                    l.push(c);
                }
            }
            TagEnd::Table => {
                if let Some(t) = self.tabela.take() {
                    self.desenhar_tabela(t);
                }
            }
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough => {
                self.estilos.pop();
            }
            TagEnd::Link | TagEnd::Image => {
                self.estilos.pop();
                if let Some((i, url)) = self.links.pop() {
                    let nome: String = self.linha[i..].iter().map(|t| t.0.as_str()).collect();
                    if !url.is_empty() && nome != url && format!("mailto:{nome}") != url {
                        self.linha.push((format!(" ({url})"), Style::new().fg(TEXTO_FRACO)));
                    }
                }
            }
            _ => {}
        }
    }

    /// Linha em branco antes de um bloco novo, menos no começo.
    fn espaco(&mut self) {
        self.soltar();
        if !std::mem::take(&mut self.inicio) {
            self.por(vec![Linha::em_branco()]);
        }
    }

    /// Quanto sobra para o texto, tirando as margens.
    fn util(&self) -> usize {
        self.largura.saturating_sub(self.margens[self.cabem()..].iter().map(|m| m.resto.0.width()).sum()).max(1)
    }

    /// Em janela estreita, as margens de fora somem antes de faltar lugar para o texto.
    fn cabem(&self) -> usize {
        let mut soma = 0;
        let n = self.margens.iter().rev().take_while(|m| {
            soma += m.resto.0.width();
            soma <= self.largura / 2
        });
        self.margens.len() - n.count()
    }

    fn por(&mut self, linhas: Vec<Linha>) {
        let de = self.cabem();
        let base = self.logica;
        for mut l in linhas {
            l.logica += base;
            self.logica = l.logica + 1;
            // da direita para a esquerda: o recuo só é texto quando vem antes da marca de um item
            let mut tem_marca = false;
            for (i, m) in self.margens.iter_mut().enumerate().rev() {
                let primeira = m.primeira.take();
                if i < de {
                    continue;
                }
                if let Some((t, st)) = primeira {
                    tem_marca = true;
                    let copia = t.replace('•', "-");
                    l.antes(t, st, Some(&copia));
                } else {
                    let (t, st) = m.resto.clone();
                    let recuo = tem_marca && t.trim().is_empty();
                    l.antes(t.clone(), st, recuo.then_some(&t));
                }
            }
            self.out.push(l);
        }
    }

    fn soltar(&mut self) {
        if self.tabela.is_some() || self.linha.is_empty() {
            return;
        }
        let mut linha = std::mem::take(&mut self.linha);
        if let Some(u) = linha.last_mut() {
            u.0.truncate(u.0.trim_end_matches('\n').len());
        }
        self.inicio = false;
        let l = dobrar(&linha, self.util());
        self.por(l);
    }

    fn bloco_de_codigo(&mut self, nome: &str, c: &str) {
        let util = self.util().saturating_sub(2).max(1);
        let mut out = Vec::new();
        let e_diff = nome == "diff" || nome == "patch";
        if e_diff {
            out = diff::desenhar(c, util);
        } else {
            let cores = colorir(nome, c);
            let mut trechos: Vec<Trecho> = Vec::new();
            let mut fim = 0;
            for (r, st) in cores {
                trechos.push((c[fim..r.start].to_string(), Style::new()));
                trechos.push((c[r.clone()].to_string(), st));
                fim = r.end;
            }
            trechos.push((c[fim..].to_string(), Style::new()));
            let mut faixas = Vec::new();
            let mut base = 0;
            for l in c.split('\n') {
                faixas.extend(cortar(l, util).into_iter().map(|r| base + r.start..base + r.end));
                base += l.len() + 1;
            }
            out.extend(fatiar(&trechos, &faixas, false));
        }
        // o diff já se apresenta sozinho
        if !nome.is_empty() && !e_diff {
            let rotulo = nome.graphemes(true).take(util).collect::<String>();
            out.insert(0, Linha::enfeite(rotulo, Style::new().fg(TEXTO_FRACO)));
        }
        for l in &mut out {
            l.antes("│ ", Style::new().fg(BORDA), None);
        }
        self.inicio = false;
        self.por(out);
    }

    fn desenhar_tabela(&mut self, mut t: Tabela) {
        self.inicio = false;
        let n = t.lados.len();
        if n == 0 || t.linhas.is_empty() {
            return;
        }
        for c in t.linhas[0].iter_mut().flatten() {
            c.1 = c.1.add_modifier(Modifier::BOLD);
        }
        let natural = |i: usize| {
            let celula = |l: &Vec<Vec<Trecho>>| l.get(i).map_or(0, |c| dobrar(c, 10_000).iter().map(Linha::largura).max().unwrap_or(0));
            t.linhas.iter().map(celula).max().unwrap_or(0).max(1)
        };
        let mut col: Vec<usize> = (0..n).map(natural).collect();
        let Some(livre) = self.util().checked_sub(3 * n + 1).filter(|l| *l >= col.iter().map(|c| (*c).min(8)).sum()) else {
            return self.tabela_em_fichas(t);
        };
        // falta lugar: encolhe sempre a coluna mais larga
        while col.iter().sum::<usize>() > livre {
            *col.iter_mut().max().unwrap() -= 1;
        }

        let borda = Style::new().fg(BORDA);
        let regua = |a: &str, m: &str, f: &str| {
            let meio: Vec<String> = col.iter().map(|w| "─".repeat(w + 2)).collect();
            Linha::enfeite(format!("{a}{}{f}", meio.join(m)), borda)
        };
        let linhas: Vec<Vec<Vec<Linha>>> =
            t.linhas.iter().map(|l| (0..n).map(|i| l.get(i).map_or(Vec::new(), |c| dobrar(c, col[i]))).collect()).collect();
        let altas = linhas.iter().skip(1).any(|l: &Vec<Vec<Linha>>| l.iter().any(|c| c.len() > 1));
        let mut out = vec![regua("┌", "┬", "┐")];
        for (j, l) in linhas.iter().enumerate() {
            if j == 1 || (j > 1 && altas) {
                out.push(regua("├", "┼", "┤"));
            }
            for y in 0..l.iter().map(Vec::len).max().unwrap_or(1).max(1) {
                let mut linha = Linha { logica: j, ..Linha::enfeite("│", borda) };
                for (i, c) in l.iter().enumerate() {
                    let c = c.get(y).cloned().unwrap_or_default();
                    let sobra = col[i].saturating_sub(c.largura());
                    let esq = match t.lados[i] {
                        Alignment::Right => sobra,
                        Alignment::Center => sobra / 2,
                        _ => 0,
                    };
                    linha.spans.push(Span::raw(" ".repeat(esq + 1)));
                    let col = linha.largura();
                    linha.pedacos.extend(c.pedacos.into_iter().map(|mut p| {
                        // `<br>` dentro da célula
                        if y > 0 && p.cola.is_empty() && c.logica > 0 {
                            p.cola = " ".into();
                        }
                        Pedaco { col: col + p.col, celula: i, ..p }
                    }));
                    linha.spans.extend(c.spans);
                    linha.spans.push(Span::raw(" ".repeat(sobra - esq + 1)));
                    linha.spans.push(Span::styled("│", borda));
                }
                out.push(linha);
            }
        }
        out.push(regua("└", "┴", "┘"));
        self.por(out);
    }

    /// A tabela não cabe: cada linha vira uma ficha, "Coluna: valor".
    fn tabela_em_fichas(&mut self, t: Tabela) {
        let (cabeca, corpo) = t.linhas.split_first().expect("a tabela tem cabeçalho");
        let w = self.util();
        if corpo.is_empty() {
            for c in cabeca {
                self.por(dobrar(c, w));
            }
        }
        for (j, l) in corpo.iter().enumerate() {
            if j > 0 {
                self.por(vec![Linha::enfeite("─".repeat(w.min(12)), Style::new().fg(BORDA))]);
            }
            for (i, c) in l.iter().enumerate() {
                let mut ficha = cabeca.get(i).cloned().unwrap_or_default();
                if !ficha.is_empty() {
                    ficha.push((": ".into(), Style::new()));
                }
                ficha.extend(c.iter().cloned());
                self.por(dobrar(&ficha, w));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linhas(s: &str, w: u16) -> Vec<String> {
        montar(s, w, false).iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>().trim_end().into()).collect()
    }
    fn chegando(s: &str) -> Vec<String> {
        montar(s, 60, true).iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect::<String>().trim_end().into()).collect()
    }

    #[test]
    fn blocos() {
        assert_eq!(
            linhas("# Um\ntexto **n** e `c`\n\n---\n> cita\n> dois", 10),
            ["Um", "", "texto n e", "c", "", "──────────", "", "│ cita", "│ dois"]
        );
        assert_eq!(linhas("- a\n- b\n  - c d e f\n1. x\n2. y", 9), ["• a", "• b", "  • c d e", "    f", "", "1. x", "2. y"]);
        assert_eq!(linhas("1. a\n\n   b\n\n2. c", 20), ["1. a", "", "   b", "", "2. c"]);
        assert_eq!(linhas("- [x] a\n- [ ] b\n-", 20), ["• [x] a", "• [ ] b", "•"]);
        assert_eq!(linhas("[a](http://b) <http://c>", 40), ["a (http://b) http://c"]);
        assert_eq!(linhas("", 10), [""]);
    }

    #[test]
    fn codigo_mantem_recuo_e_corta_sem_perder() {
        assert_eq!(linhas("```rust\nfn a() {\n    b();\n}\n```\nfim", 20), ["│ rust", "│ fn a() {", "│     b();", "│ }", "", "fim"]);
        assert_eq!(linhas("```\nabcdefgh\n\nx\n```", 6), ["│ abcd", "│ efgh", "│", "│ x"]);
    }

    #[test]
    fn tabela_se_ajusta_a_largura() {
        let t = "| Nome | Vale |\n|:--|--:|\n| pão 🌸 | 1 |\n| b | 22 |";
        assert_eq!(
            linhas(t, 40),
            ["┌────────┬──────┐", "│ Nome   │ Vale │", "├────────┼──────┤", "│ pão 🌸 │    1 │", "│ b      │   22 │", "└────────┴──────┘"]
        );
        assert_eq!(linhas(t, 12), ["Nome: pão 🌸", "Vale: 1", "────────────", "Nome: b", "Vale: 22"]);
    }

    #[test]
    fn o_fim_pela_metade_nao_mostra_marcas() {
        assert_eq!(chegando("um **neg"), ["um neg"]);
        assert_eq!(chegando("um **"), ["um"]);
        assert_eq!(chegando("um **neg*"), ["um neg"]);
        assert_eq!(chegando("um **neg**"), ["um neg"]);
        assert_eq!(chegando("um `co"), ["um co"]);
        assert_eq!(chegando("um `a ** b`"), ["um a ** b"]);
        assert_eq!(chegando("texto\n-"), ["texto"]);
        assert_eq!(chegando("texto\n\n##"), ["texto"]);
        assert_eq!(chegando("a\n\n``"), ["a"]);
        assert_eq!(chegando("a\n\n| x | y |\n"), ["a"]);
        assert_eq!(chegando("a\n\n| x | y |\n|--"), ["a"]);
        assert_eq!(chegando("```js\nlet **a"), ["│ js", "│ let **a"]);
        assert_eq!(chegando("2 * 3"), ["2 * 3"]);
    }

    /// Roda sobre uma pasta de respostas reais: `TELA_REAIS=pasta cargo test`.
    #[test]
    fn respostas_reais() {
        let Ok(pasta) = std::env::var("TELA_REAIS") else { return };
        let arquivos: Vec<_> = std::fs::read_dir(pasta).unwrap().map(|e| e.unwrap().path()).collect();
        let (mut sumiu, total) = (Vec::new(), arquivos.len());
        for a in arquivos {
            let s = crate::texto::limpar(&std::fs::read_to_string(&a).unwrap());
            for w in [8, 18, 40, 78, 140] {
                let l = montar(&s, w, false);
                assert!(l.iter().all(|l| l.largura() <= w as usize), "{a:?} passa de {w}");
            }
            let junto: String = linhas(&s, 5000).concat();
            let letras = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).collect::<String>();
            let tela = letras(&junto);
            for p in s.split(|c: char| !c.is_alphanumeric()).filter(|p| p.chars().count() > 3) {
                if !tela.contains(p) {
                    sumiu.push((a.file_name().unwrap().to_owned(), p.to_string()));
                }
            }
            for (i, _) in s.char_indices().step_by(97) {
                montar(&s[..i], 60, true);
            }
        }
        println!("{total} respostas, {} palavras sumidas: {:?}", sumiu.len(), &sumiu[..sumiu.len().min(40)]);
        assert!(sumiu.is_empty());
    }
}
