//! Desenha o estado inteiro num quadro novo. Nunca olha o quadro anterior: o
//! resultado depende só do estado e do tamanho.
use crate::app::{App, Autor, Onde};
use crate::linha::recorte;
use crate::logo::logo;
use crate::menu::{A_VISTA, Menu, Tipo};
use crate::painel;
use crate::tema::*;
use crate::texto::{largura as larg_de, quebrar};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::widgets::{Block, BorderType, Widget};
use std::time::Instant;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Recuo do texto da conversa, onde fica o símbolo de quem falou.
const RECUO: u16 = 2;

pub fn desenhar(app: &mut App, largura: u16, altura: u16, agora: Instant) -> Buffer {
    let mut b = Buffer::empty(Rect::new(0, 0, largura, altura));
    if app.lugar.conversa.width != largura.saturating_sub(1) {
        app.largura_mudou();
    }
    let barra = u16::from(altura >= 4);
    let util = altura - barra;

    let linhas = quebrar(&app.entrada, largura.saturating_sub(4));
    let max = (altura / 3).clamp(1, 8);
    let caixa = (linhas.len() as u16).clamp(1, max) + 2;
    let caixa = if caixa <= util { caixa } else { util };
    let y_caixa = util - caixa;

    // linha do "Respondendo", sempre reservada para a conversa não pular
    let y_conversa = if y_caixa >= 4 { y_caixa - 1 } else { y_caixa };
    // com lugar sobrando, uma linha em branco separa o texto dela
    let folga = u16::from(y_caixa >= 12);
    conversa(&mut b, app, Rect::new(0, 0, largura, y_conversa - folga), altura);
    if y_conversa < y_caixa {
        let fraco = Style::new().fg(TEXTO_FRACO);
        let mut x = 0;
        if let Some((t, fazendo)) = app.respondendo(agora) {
            let cor = if t.as_millis() / 500 % 2 == 0 { MARCA } else { MARCA_CLARA };
            x = por(&mut b, 0, y_conversa, &format!("● {fazendo}… "), Style::new().fg(cor));
            x = por(&mut b, x, y_conversa, &format!("{}s · Esc cancela", t.as_secs()), fraco);
        } else if let Some((t, nome)) = app.comando_rodando(agora) {
            x = por(&mut b, 0, y_conversa, &format!("● Rodando {nome}… "), Style::new().fg(MARCA));
            x = por(&mut b, x, y_conversa, &format!("{}s", t.as_secs()), fraco);
        } else if let Some(t) = app.ligando() {
            x = por(&mut b, 0, y_conversa, &format!("● {t}"), fraco);
        }
        if let Some(topo) = app.topo {
            let abaixo = app.lugar.total.saturating_sub(topo + app.lugar.conversa.height as usize);
            let sep = if x > 0 { " · " } else { "" };
            por(&mut b, x, y_conversa, &format!("{sep}mais {abaixo} linhas abaixo (PgDn)"), fraco);
        }
    }
    painel(&mut b, app, y_conversa);
    entrada(&mut b, app, &linhas, Rect::new(0, y_caixa, largura, caixa));
    if let Some(m) = &app.menu {
        menu(&mut b, m, y_caixa);
    }
    if barra == 1 {
        rodape(&mut b, app, altura - 1);
    }
    b
}

/// Escreve cortando na borda direita e devolve a coluna seguinte.
fn por(b: &mut Buffer, x: u16, y: u16, s: &str, st: Style) -> u16 {
    let sobra = b.area.width.saturating_sub(x);
    if sobra == 0 || y >= b.area.height {
        return x;
    }
    b.set_stringn(x, y, s, sobra as usize, st).0
}

fn conversa(b: &mut Buffer, app: &mut App, area: Rect, altura: u16) {
    let arte = logo(area.width, altura);
    let marca = Style::new().fg(MARCA).add_modifier(Modifier::BOLD);
    let fraco = Style::new().fg(TEXTO_FRACO);
    let largura = area.width.saturating_sub(RECUO + 1).max(1); // uma coluna de respiro à direita
    let saudacao = "Escreva o que você quer fazer. /ajuda mostra as teclas.";
    let saudacao: Vec<&str> = quebrar(saudacao, area.width).into_iter().map(|r| &saudacao[r]).collect();

    // mudou a largura no meio da conversa: continua na mesma mensagem, e na mesma altura dela
    let ancora = app.topo.filter(|_| app.lugar.conversa.width != area.width.saturating_sub(1)).and_then(|t| {
        let i = app.lugar.inicios.partition_point(|i| *i <= t).checked_sub(1)?;
        let fim = app.lugar.inicios.get(i + 1).copied().unwrap_or(app.lugar.total);
        let ini = app.lugar.inicios[i];
        Some((i, t - ini, (fim - ini).max(1)))
    });
    let cabeca = arte.len() + 1 + saudacao.len();
    let mut total = cabeca;
    app.lugar.inicios.clear();
    let mut antes = None;
    for m in &mut app.conversa {
        let n = m.linhas(largura).len();
        // linha em branco entre as mensagens; ferramentas seguidas ficam juntas, e a escondida não conta
        // e a resposta de um comando fica logo abaixo dele
        let junto = matches!((antes, m.autor), (Some(Autor::Ferramenta), Autor::Ferramenta) | (Some(Autor::Voce), Autor::Saida));
        total += usize::from(n > 0 && !junto);
        app.lugar.inicios.push(total);
        total += n;
        if n > 0 {
            antes = Some(m.autor);
        }
    }
    if let Some((i, n, de)) = ancora {
        let fim = app.lugar.inicios.get(i + 1).copied().unwrap_or(total);
        app.topo = app.lugar.inicios.get(i).map(|ini| ini + n * (fim - ini) / de);
    }
    // a conversa encosta embaixo: mostra as últimas linhas que cabem, ou onde se parou de rolar
    let fim = total.saturating_sub(area.height as usize);
    app.topo = app.topo.filter(|t| *t < fim);
    let pular = app.topo.unwrap_or(fim);
    app.lugar.conversa = Rect { width: area.width.saturating_sub(1), ..area };
    (app.lugar.recuo, app.lugar.topo, app.lugar.total) = (RECUO, pular, total);
    app.lugar.barra = barra_de_rolagem(b, area, pular, total);
    let linha_y = |n: usize| (n >= pular && n - pular < area.height as usize).then(|| (n - pular) as u16);

    for (i, l) in arte.iter().enumerate() {
        if let Some(y) = linha_y(i) {
            por(b, 0, y, l, marca);
        }
    }
    for (i, l) in saudacao.iter().enumerate() {
        if let Some(y) = linha_y(arte.len() + 1 + i) {
            por(b, 0, y, l, fraco);
        }
    }
    let selecao = app.selecao.filter(|s| s.onde == Onde::Conversa);
    for (m, n) in app.conversa.iter_mut().zip(&app.lugar.inicios) {
        let (sinal, st) = m.sinal();
        for (i, l) in m.linhas(largura).iter().enumerate() {
            let Some(y) = linha_y(n + i) else { continue };
            if i == 0 {
                por(b, 0, y, sinal, st);
            }
            let mut x = RECUO;
            for s in &l.spans {
                x = b.set_stringn(x, y, &s.content, (RECUO + largura).saturating_sub(x) as usize, s.style).0;
            }
            // só o que é texto fica marcado: o que se vê marcado é o que se copia
            if let Some(cols) = selecao.and_then(|s| s.colunas(n + i)) {
                for p in &l.pedacos {
                    marcar(b, RECUO, y, &p.texto, p.col, &cols);
                }
            }
        }
    }
}

/// Inverte as cores da parte selecionada de um texto já desenhado.
fn marcar(b: &mut Buffer, x0: u16, y: u16, t: &str, col: usize, cols: &std::ops::Range<usize>) {
    let r = recorte(t, col, cols);
    let a = x0 as usize + col + larg_de(&t[..r.start]);
    for x in a..a + larg_de(&t[r]) {
        if let Some(c) = b.cell_mut((x.min(u16::MAX as usize) as u16, y)) {
            // uma cor só: azul ou verde invertidos ficam difíceis de ler
            (c.fg, c.bg) = (TEXTO, Color::Reset);
            c.modifier.insert(Modifier::REVERSED);
        }
    }
}

/// Devolve coluna, altura e linha do puxador, se a conversa não cabe inteira.
fn barra_de_rolagem(b: &mut Buffer, area: Rect, topo: usize, total: usize) -> Option<(u16, u16, u16)> {
    let alto = area.height as usize;
    if total <= alto || alto < 3 || area.width < 10 {
        return None;
    }
    let puxador = (alto * alto / total).max(1);
    let y = (topo * (alto - puxador) + (total - alto) / 2) / (total - alto);
    let x = area.right() - 1;
    for i in 0..alto {
        let (s, c) = if (y..y + puxador).contains(&i) { ("█", TEXTO_FRACO) } else { ("│", BORDA) };
        por(b, x, area.y + i as u16, s, Style::new().fg(c));
    }
    Some((x, puxador as u16, area.y + y as u16))
}

/// O `/painel`, por cima da conversa.
fn painel(b: &mut Buffer, app: &mut App, alto: u16) {
    let Some(topo) = app.painel_aberto else { return };
    let largura = b.area.width.saturating_sub(4).min(110);
    if largura < 12 || alto < 4 {
        return;
    }
    let linhas = painel::linhas(&app.painel, app.motor.as_ref(), &app.todos_os_comandos(), largura as usize - 4);
    let h = (linhas.len() as u16 + 2).min(alto);
    let dentro = h as usize - 2;
    let topo = topo.min(linhas.len() - dentro);
    app.painel_aberto = Some(topo);
    let area = Rect::new((b.area.width - largura) / 2, (alto - h) / 2, largura, h);
    // um emoji da conversa pela metade na borda deixaria a linha torta
    for y in area.top()..area.bottom() {
        if let Some(x) = area.x.checked_sub(1).filter(|x| b[(*x, y)].symbol().width() > 1) {
            b[(x, y)].set_symbol(" ");
        }
    }
    ratatui::widgets::Clear.render(area, b);
    let sobra = linhas.len() - dentro - topo;
    let embaixo = if sobra > 0 { format!(" mais {sobra} abaixo (PgDn) · Esc fecha ") } else { " Esc fecha ".into() };
    Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::new().fg(BORDA))
        .title(" Painel ")
        .title_bottom(embaixo)
        .render(area, b);
    for (i, l) in linhas.iter().skip(topo).take(dentro).enumerate() {
        let mut x = area.x + 2;
        for s in &l.spans {
            x = b.set_stringn(x, area.y + 1 + i as u16, &s.content, (area.right() - 2).saturating_sub(x) as usize, s.style).0;
        }
    }
}

/// As sugestões, logo acima da caixa, por cima da conversa.
fn menu(b: &mut Buffer, m: &Menu, y_caixa: u16) {
    let cabem = (y_caixa as usize).min(A_VISTA + 2).saturating_sub(2).min(m.itens.len());
    if cabem == 0 || b.area.width < 12 {
        return;
    }
    let topo = (m.atual + 1).saturating_sub(cabem).max(m.topo().min(m.itens.len() - cabem));
    let area = Rect::new(0, y_caixa - cabem as u16 - 2, b.area.width, cabem as u16 + 2);
    ratatui::widgets::Clear.render(area, b);
    let conta = format!(" {} de {} ", m.atual + 1, m.itens.len());
    let mut moldura = Block::bordered().border_type(BorderType::Rounded).border_style(Style::new().fg(BORDA)).title_bottom(conta);
    if let Tipo::Escolha(qual) = m.tipo {
        moldura = moldura.title_top(format!(" {}: setas escolhem, Enter confirma, Esc sai ", qual.titulo()));
    }
    moldura.render(area, b);
    let dentro = area.width as usize - 4;
    let mut nomes = m.itens.iter().map(|i| i.rotulo.width()).max().unwrap_or(0).min(dentro);
    let escolha = matches!(m.tipo, Tipo::Escolha(_));
    if escolha {
        // título comprido não empurra a data para fora
        let dicas = m.itens.iter().map(|i| i.dica.width() + 2).max().unwrap_or(0);
        nomes = nomes.min(dentro.saturating_sub(dicas).max(dentro / 2));
    }
    for (i, item) in m.itens.iter().enumerate().skip(topo).take(cabem) {
        let y = area.y + 1 + (i - topo) as u16;
        let st = if i == m.atual { Style::new().fg(CODIGO).add_modifier(Modifier::BOLD) } else { Style::new().fg(TEXTO) };
        por(b, 1, y, if i == m.atual { "›" } else { " " }, st);
        // caminho que não cabe perde o começo: o nome do arquivo é o que importa
        let mut ini = 0;
        if escolha && item.rotulo.width() > nomes {
            let (mut fim, mut larg) = (0, 1);
            for g in item.rotulo.graphemes(true) {
                larg += g.width();
                if larg > nomes {
                    break;
                }
                fim += g.len();
            }
            por(b, 3, y, &format!("{}…", &item.rotulo[..fim]), st);
            ini = item.rotulo.len();
        }
        while item.rotulo[ini..].width() > dentro.saturating_sub(usize::from(ini > 0)) {
            ini += item.rotulo[ini..].chars().next().map_or(1, char::len_utf8);
        }
        let mut x = if ini > 0 && !escolha { por(b, 3, y, "…", st) } else { 3 };
        let acha = item.acha.start.max(ini)..item.acha.end.max(ini);
        let letras = st.fg(MARCA).add_modifier(Modifier::BOLD);
        for (r, st) in [(ini..acha.start, st), (acha.clone(), letras), (acha.end..item.rotulo.len(), st)] {
            x = por(b, x, y, &item.rotulo[r], st);
        }
        let x = 3 + nomes + 2;
        if !item.dica.is_empty() && x + 8 < area.width as usize {
            b.set_stringn(x as u16, y, &item.dica, area.width as usize - x - 1, Style::new().fg(TEXTO_FRACO));
        }
    }
}

fn entrada(b: &mut Buffer, app: &mut App, linhas: &[std::ops::Range<usize>], area: Rect) {
    app.lugar.caixa = Rect::default();
    if area.height < 3 || area.width < 5 {
        return;
    }
    // a cor da borda diz em que modo se está
    let cor = match &app.motor {
        _ if app.respondivel() => PERGUNTA,
        Some(m) if m.bypass => LIBERADO,
        Some(m) if m.mode == "plano" => PLANO,
        _ => BORDA,
    };
    Block::bordered().border_type(BorderType::Rounded).border_style(Style::new().fg(cor)).render(area, b);
    if let Some(t) = app.instrucao() {
        let t = if pergunta_cortada(app) { "Role para ler a pergunta inteira (PgUp)".into() } else { t };
        b.set_stringn(2, area.y, format!(" {t} "), area.width as usize - 4, Style::new().fg(cor));
    }
    let (x0, y0, w, h) = (area.x + 2, area.y + 1, area.width - 4, (area.height - 2) as usize);
    let atual = linhas.iter().rposition(|r| r.start <= app.cursor).unwrap_or(0);
    let topo = (atual + 1).saturating_sub(h);
    app.lugar.caixa = Rect::new(x0, y0, w, h as u16);
    app.lugar.caixa_topo = topo;
    let selecao = app.selecao.filter(|s| s.onde == Onde::Caixa);
    for (i, r) in linhas.iter().enumerate().skip(topo).take(h) {
        let (t, y) = (&app.entrada[r.clone()], y0 + (i - topo) as u16);
        b.set_stringn(x0, y, t, w as usize, Style::new().fg(TEXTO));
        if let Some(cols) = selecao.and_then(|s| s.colunas(i)) {
            marcar(b, x0, y, t, 0, &cols);
        }
    }
    // cursor desenhado na tela: o do terminal pisca a cada quadro
    let col = app.entrada[linhas[atual].start..app.cursor].width() as u16;
    b[(x0 + col.min(w), y0 + (atual - topo) as u16)].modifier.insert(Modifier::REVERSED);
}

/// A pergunta não cabe na parte da conversa que aparece.
fn pergunta_cortada(app: &App) -> bool {
    let i = app.conversa.iter().rposition(|m| m.autor == Autor::Pergunta);
    i.and_then(|i| app.lugar.inicios.get(i)).is_some_and(|ini| app.topo.is_none() && *ini < app.lugar.topo)
}

fn rodape(b: &mut Buffer, app: &App, y: u16) {
    if let Some(a) = app.aviso() {
        por(b, 0, y, a, Style::new().fg(AVISO));
        return;
    }
    // campo que não cabe inteiro some; nunca fica uma palavra pela metade
    let mut x = 0;
    let Some(m) = &app.motor else { return };
    let mut campos = vec![("Modelo", &*m.model), ("Raciocínio", &*m.reasoning), ("Modo", &*m.mode), ("Tokens", &*m.tokens)];
    if let Some(a) = &m.agent {
        campos.insert(1, ("Agente", a));
    }
    // livre = nada é perguntado antes de rodar; restrita = ações de risco pedem aprovação.
    // ("Permissões: desligadas" soava como nada permitido, quando é o contrário.)
    campos.insert(campos.len() - 1, ("Execução", if m.bypass { "livre" } else { "restrita" }));
    // por último: numa janela estreita é ele que some, e não os tokens
    let mcp = app.painel.resumo_mcp();
    campos.extend(mcp.as_deref().map(|r| ("MCP", r)));
    let mcp_falhou = app.painel.mcp.iter().flatten().any(|s| s.falhou());
    for (nome, valor) in campos {
        let w = (nome.width() + valor.width() + 2) as u16;
        let ini = if x == 0 { 0 } else { x + 2 };
        if ini + w > b.area.width {
            break;
        }
        let f = por(b, ini, y, &format!("{nome}: "), Style::new().fg(TEXTO_FRACO));
        let cor = if nome == "MCP" && mcp_falhou { ERRO } else { TEXTO };
        x = por(b, f, y, valor, Style::new().fg(cor));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pintor::Pintor;
    use std::time::Duration;

    /// Números sempre iguais, para uma falha poder ser repetida.
    struct Sorte(u64);
    impl Sorte {
        fn entre(&mut self, a: u16, b: u16) -> u16 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            a + (self.0 % u64::from(b - a + 1)) as u16
        }
    }

    fn foto(p: &vt100::Parser) -> Vec<(String, String)> {
        let s = p.screen();
        let (h, w) = s.size();
        (0..h)
            .flat_map(|y| (0..w).map(move |x| (y, x)))
            .map(|(y, x)| {
                let c = s.cell(y, x).unwrap();
                let t = if c.has_contents() { c.contents() } else { " " };
                (t.to_string(), format!("{:?}{:?}{}{}", c.fgcolor(), c.bgcolor(), c.bold(), c.inverse()))
            })
            .collect()
    }

    /// Tamanhos seguidos com a resposta chegando: a tela tem de ficar igual à
    /// desenhada do zero, mesmo com lixo deixado pelo terminal no redimensionar.
    fn redimensiona(comando: &str, vezes: usize) {
        let mut sorte = Sorte(0x51C0);
        let mut app = App::default();
        let mut agora = Instant::now();
        app.mandar(comando.into(), agora);
        let mut pintor = Pintor::default();
        for n in 0..vezes {
            let (w, h) = (sorte.entre(20, 300), sorte.entre(5, 80));
            // o pior que o terminal pode deixar: todas as células com outra coisa
            let mut p = vt100::Parser::new(h, w, 0);
            for y in 1..=h {
                p.process(format!("\x1b[{y};1H\x1b[1;7;41m{}", "X".repeat(w as usize)).as_bytes());
            }
            pintor.repintar_tudo();
            for _ in 0..sorte.entre(1, 4) {
                agora += Duration::from_millis(40);
                app.passo(agora);
                if app.entrada.len() < 200 {
                    app.colar("ação 🌸 ");
                }
                p.process(pintor.quadro(desenhar(&mut app, w, h, agora)).as_bytes());
            }
            let mut zero = vt100::Parser::new(h, w, 0);
            zero.process(Pintor::default().quadro(desenhar(&mut app, w, h, agora)).as_bytes());
            assert!(foto(&p) == foto(&zero), "{comando}: tamanho {n} ({w}x{h}) difere");
        }
    }

    #[test]
    fn redimensionar_nao_deixa_resto() {
        redimensiona("/longa", 600);
        redimensiona("/painel", 120);
    }
    #[test]
    fn redimensionar_com_tabela_diff_codigo_e_emoji() {
        for n in 1..=5 {
            redimensiona(&format!("/exemplo {n}"), 120);
        }
    }

    #[test]
    fn nenhum_tamanho_da_panic_e_a_caixa_aparece() {
        let mut app = App::default();
        let agora = Instant::now();
        for j in [
            r#"{"type":"state","ready":true,"model":"exemplo","reasoning":"r","mode":"plano","agent":"a","bypass":false,"tokens":"1","conversation":null}"#,
            r#"{"type":"text","text":"ação 🌸\n\n```\n\tcom tab\n```"}"#,
            r#"{"type":"tool_call","id":"1","name":"execute_command","args":"{\"command\":\"ls 🌸 ação\"}"}"#,
            r#"{"type":"tool_output","name":"execute_command","text":"um\ndois 🌸 ação comprida"}"#,
            r#"{"type":"question","id":1,"question":"Qual?\numa pergunta comprida","options":["a","b"]}"#,
        ] {
            app.do_motor(serde_json::from_str(j).unwrap(), agora);
        }
        app.colar("rascunho com 🌸 acentuação e várias palavras\noutra linha");
        for w in 1..=130 {
            for h in 1..=50 {
                let b = desenhar(&mut app, w, h, agora);
                if w >= 20 && h >= 5 {
                    let tudo: String = b.content.iter().map(|c| c.symbol()).collect();
                    assert!(tudo.contains('╭') && tudo.contains('╯') && tudo.contains("Modelo: exemplo"), "{w}x{h}");
                }
            }
        }
    }

    #[test]
    fn quadro_igual_nao_escreve_nada_e_nunca_apaga_a_tela() {
        let mut app = App::default();
        let mut agora = Instant::now();
        let mut pintor = Pintor::default();
        app.mandar("/longa".into(), agora);
        for _ in 0..300 {
            agora += Duration::from_millis(40);
            app.passo(agora);
            let s = pintor.quadro(desenhar(&mut app, 80, 24, agora));
            assert!(!s.contains("\x1b[2J") && !s.contains("\x1b[J") && !s.contains("\x1b[K"));
            assert_eq!(pintor.quadro(desenhar(&mut app, 80, 24, agora)), "");
        }
    }

    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

    fn mouse(a: &mut App, kind: MouseEventKind, x: u16, y: u16) {
        a.mouse(MouseEvent { kind, column: x, row: y, modifiers: KeyModifiers::NONE }, Instant::now());
    }
    const DESCE: MouseEventKind = MouseEventKind::Down(MouseButton::Left);
    const ARRASTA: MouseEventKind = MouseEventKind::Drag(MouseButton::Left);
    const SOLTA: MouseEventKind = MouseEventKind::Up(MouseButton::Left);

    /// Só a resposta, já inteira, numa tela em que ela cabe.
    fn com_resposta(md: &str, w: u16) -> App {
        let mut a = App::default();
        a.conversa.push(crate::app::Mensagem::nova(Autor::Ia, md));
        let mut h = 60;
        loop {
            desenhar(&mut a, w, h, Instant::now());
            if a.lugar.total <= a.lugar.conversa.height as usize || h > 60_000 {
                return a;
            }
            h = h.saturating_mul(4);
        }
    }

    /// Arrasta do primeiro ao último canto da resposta.
    fn copiar_tudo(a: &mut App) -> String {
        let (c, ini) = (a.lugar.conversa, a.lugar.inicios[0]);
        mouse(a, DESCE, 0, (ini - a.lugar.topo) as u16);
        mouse(a, ARRASTA, c.right(), c.bottom() - 1);
        a.texto_selecionado()
    }

    #[test]
    fn a_copia_sai_sem_borda_nem_quebra() {
        let codigo = "fn a() {\n    let comprida = \"uma linha que não cabe\";\n\n\tb();\n}";
        let md = format!(
            "Um **texto** comprido o bastante para quebrar.\n\n```rust\n{codigo}\n```\n\n- item um\n  - de dentro\n\n> cita\n\n| a | b |\n|---|--:|\n| um dois três | 2 |"
        );
        let esperado =
            format!("Um texto comprido o bastante para quebrar.\n\n{codigo}\n\n- item um\n  - de dentro\n\ncita\n\na\tb\num dois três\t2");
        for w in [30, 44, 200] {
            assert_eq!(copiar_tudo(&mut com_resposta(&md, w)), esperado, "largura {w}");
        }
    }

    #[test]
    fn o_diff_copiado_tem_o_sinal_e_nao_tem_o_numero() {
        let d = "@@ -9,2 +9,2 @@\n a\n-velho\n+novo";
        assert_eq!(copiar_tudo(&mut com_resposta(&format!("```diff\n--- a/x.ts\n+++ b/x.ts\n{d}\n```"), 40)), format!("x.ts\n{d}"));
    }

    #[test]
    fn o_marcado_na_tela_e_o_que_se_copia() {
        let mut a = com_resposta("uma frase com ação 🌸 aqui\n\n```\n  recuo\n```", 60);
        let y = (a.lugar.inicios[0] - a.lugar.topo) as u16;
        mouse(&mut a, DESCE, 2 + 4, y);
        mouse(&mut a, ARRASTA, 2 + 20, y); // a segunda coluna do emoji
        assert_eq!(a.texto_selecionado(), "frase com ação 🌸");
        let b = desenhar(&mut a, 60, 60, Instant::now());
        let marcado: String = (0..60).filter(|x| b[(*x, y)].modifier.contains(Modifier::REVERSED)).map(|x| b[(x, y)].symbol()).collect();
        assert_eq!(marcado.trim_end(), "frase com ação 🌸");
        mouse(&mut a, SOLTA, 2 + 20, y);
        assert_eq!(a.pedidos, [crate::app::Pedido::Copiar("frase com ação 🌸".into())]);
        // dois cliques: a palavra; três: a linha
        for (n, t) in [(1, ""), (2, "ação"), (3, "uma frase com ação 🌸 aqui")] {
            mouse(&mut a, DESCE, 2 + 15, y);
            assert_eq!(a.texto_selecionado(), t, "{n} cliques");
            mouse(&mut a, SOLTA, 2 + 15, y);
        }
        // de baixo para cima, começando na borda do código
        mouse(&mut a, DESCE, 59, y + 2);
        mouse(&mut a, ARRASTA, 2 + 22, y);
        assert_eq!(a.texto_selecionado(), "aqui\n\n  recuo");
        // mudar a largura desfaz
        desenhar(&mut a, 50, 60, Instant::now());
        assert!(a.selecao.is_none());
    }

    #[test]
    fn depois_de_copiar_nada_fica_marcado() {
        let mut a = com_resposta("uma frase com ação aqui", 60);
        let y = (a.lugar.inicios[0] - a.lugar.topo) as u16;
        mouse(&mut a, DESCE, 2 + 4, y);
        mouse(&mut a, ARRASTA, 2 + 8, y);
        mouse(&mut a, SOLTA, 2 + 8, y);
        assert_eq!(a.pedidos, [crate::app::Pedido::Copiar("frase".into())]);
        assert!(a.selecao.is_none());
        // o clique logo depois, no mesmo lugar de onde se arrastou, não é um clique duplo
        mouse(&mut a, DESCE, 2 + 4, y);
        mouse(&mut a, SOLTA, 2 + 4, y);
        assert_eq!(a.pedidos.len(), 1);
    }

    #[test]
    fn o_botao_direito_so_cola_dentro_da_caixa() {
        use crate::{app::Pedido, transferencia::Area};
        let direito = MouseEventKind::Down(MouseButton::Right);
        let mut a = com_resposta("uma frase com ação aqui", 60);
        let y = (a.lugar.inicios[0] - a.lugar.topo) as u16;
        mouse(&mut a, DESCE, 2 + 4, y);
        mouse(&mut a, ARRASTA, 2 + 8, y);
        mouse(&mut a, direito, 2 + 4, y);
        assert_eq!((a.pedidos.len(), a.selecao.is_none()), (0, true));
        let c = a.lugar.caixa;
        mouse(&mut a, direito, c.x, c.y);
        assert_eq!(a.pedidos, [Pedido::Colar(Area::Copia)]);
    }

    /// Quem marca e aperta Ctrl+C por costume não pode perder a resposta nem o que escreveu.
    #[test]
    fn o_ctrl_c_logo_depois_de_copiar_nao_apaga_nada() {
        use crossterm::event::{KeyCode, KeyEvent};
        let mut a = com_resposta("uma frase com ação aqui", 60);
        a.colar("rascunho");
        let y = (a.lugar.inicios[0] - a.lugar.topo) as u16;
        mouse(&mut a, DESCE, 2 + 4, y);
        mouse(&mut a, ARRASTA, 2 + 8, y);
        mouse(&mut a, SOLTA, 2 + 8, y);
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        a.tecla(ctrl_c, Instant::now());
        assert_eq!((a.entrada.as_str(), a.pedidos.len()), ("rascunho", 1));
        a.tecla(ctrl_c, Instant::now());
        assert_eq!(a.entrada, "");
    }

    #[test]
    fn seleciona_dentro_da_caixa() {
        let mut a = App::default();
        a.colar("um texto que quebra em duas\ne outra");
        desenhar(&mut a, 24, 30, Instant::now());
        let c = a.lugar.caixa;
        mouse(&mut a, DESCE, c.x + 3, c.y);
        mouse(&mut a, ARRASTA, c.x, c.y + 2);
        assert_eq!(a.texto_selecionado(), "texto que quebra em duas\ne");
    }

    #[test]
    fn rodinha_barrinha_e_puxada() {
        let mut a = App::default();
        a.mandar("/longa".into(), Instant::now());
        while let Some(t) = a.proximo() {
            a.passo(t);
        }
        desenhar(&mut a, 80, 24, Instant::now());
        let fim = a.lugar.topo;
        mouse(&mut a, MouseEventKind::ScrollUp, 5, 5);
        desenhar(&mut a, 80, 24, Instant::now());
        assert_eq!(a.lugar.topo, fim - 3);
        // pega o puxador, leva ao começo e depois além do fim
        let (x, _, y) = a.lugar.barra.unwrap();
        mouse(&mut a, DESCE, x, y);
        mouse(&mut a, ARRASTA, x, 0);
        desenhar(&mut a, 80, 24, Instant::now());
        assert_eq!((a.lugar.topo, a.lugar.barra.unwrap().2), (0, 0));
        mouse(&mut a, ARRASTA, x, 23);
        assert_eq!(a.topo, None);
        mouse(&mut a, SOLTA, x, 23);
        // arrastar para cima da borda faz a conversa andar
        desenhar(&mut a, 80, 24, Instant::now());
        mouse(&mut a, DESCE, 10, 10);
        mouse(&mut a, ARRASTA, 10, 0);
        for _ in 0..30 {
            let t = a.proximo().unwrap();
            a.passo(t);
            desenhar(&mut a, 80, 24, Instant::now());
        }
        assert_eq!(a.lugar.topo, fim - 30);
        assert!(a.texto_selecionado().lines().count() > 10);
        mouse(&mut a, SOLTA, 10, 0);
        assert!(a.proximo().is_some_and(|t| t > Instant::now())); // só o aviso
    }

    #[test]
    fn mudar_a_largura_fica_na_mesma_parte_da_conversa() {
        let mut a = App::default();
        a.mandar("/longa".into(), Instant::now());
        while let Some(t) = a.proximo() {
            a.passo(t);
        }
        desenhar(&mut a, 120, 30, Instant::now());
        a.topo = Some(a.lugar.total / 2);
        let parte = |a: &mut App, w| {
            let b = desenhar(a, w, 30, Instant::now());
            let t: String = b.content.iter().map(|c| c.symbol()).collect();
            t.split("Parte ").nth(1).unwrap().split(' ').next().unwrap().parse::<i32>().unwrap()
        };
        let antes = parte(&mut a, 120);
        for w in [50, 200, 33, 120] {
            assert!((parte(&mut a, w) - antes).abs() <= 2, "largura {w}");
        }
    }

    #[test]
    fn o_menu_aparece_em_qualquer_tamanho() {
        let mut a = App::default();
        a.colar("/");
        for w in 1..90 {
            for h in 1..40 {
                desenhar(&mut a, w, h, Instant::now());
            }
        }
        let b = desenhar(&mut a, 80, 24, Instant::now());
        let t: String = b.content.iter().map(|c| c.symbol()).collect();
        assert!(t.contains("› /ajuda") && t.contains(" 1 de 5 "));
    }

    #[test]
    fn a_lista_do_raciocinio_em_qualquer_tamanho() {
        let mut a = App::default();
        let niveis = ["off", "low", "med", "high", "max", "ultra"].map(|n| format!(r#"{{"value":"{n}","label":"{n}"}}"#)).join(",");
        let e = format!(
            r#"{{"type":"state","ready":true,"model":"m","reasoning":"high","level":"high","choices":{{"reasoning":[{niveis}],"model":[],"mode":[]}},"mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":null}}"#
        );
        a.do_motor(serde_json::from_str(&e).unwrap(), Instant::now());
        a.mandar("/reasoning".into(), Instant::now());
        for w in 1..90 {
            for h in 1..40 {
                desenhar(&mut a, w, h, Instant::now());
            }
        }
        let t: String = desenhar(&mut a, 80, 24, Instant::now()).content.iter().map(|c| c.symbol()).collect();
        for s in ["Raciocínio: setas escolhem", "  off ", "› high   atual", "  ultra ", " 4 de 6 "] {
            assert!(t.contains(s), "{s}: {t}");
        }
    }

    #[test]
    fn titulo_comprido_nao_esconde_a_data() {
        let mut a = App::default();
        for j in [
            r#"{"type":"state","ready":true,"model":"m","reasoning":"","mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":null}"#.to_string(),
            format!(r#"{{"type":"conversations","items":[{{"value":"a","label":"começo {}","hint":"18/12/2026, 22:10"}},{{"value":"b","label":"curta"}}]}}"#, "🌸 ".repeat(60)),
        ] {
            a.mandar("/resume".into(), Instant::now());
            a.do_motor(serde_json::from_str(&j).unwrap(), Instant::now());
        }
        for w in 1..90 {
            for h in 1..40 {
                desenhar(&mut a, w, h, Instant::now());
            }
        }
        let t: String = desenhar(&mut a, 80, 24, Instant::now()).content.iter().map(|c| c.symbol()).collect();
        for s in ["Conversas: setas", "› começo 🌸", "…", "18/12/2026, 22:10", "  curta "] {
            assert!(t.contains(s), "{s}: {t}");
        }
    }

    #[test]
    fn o_painel_em_qualquer_tamanho() {
        let mut a = App::default();
        for j in [
            r#"{"type":"panel","todos":[{"content":"ler 🌸 o código com calma","status":"completed"},{"content":"mudar","status":"in_progress"}],
                "tasks":[{"id":"t1","type":"command","description":"npm run dev"}],"tools":40,"skills":3,"mcp":[
                {"server":"brave","tools":9},{"server":"ghidra","tools":0,"error":"não achei o java"},{"server":"anvil","tools":0,"disabled":true}]}"#,
            r#"{"type":"commands","items":[{"name":"/undo","hint":"desfaz o último turno"}]}"#,
            r#"{"type":"text","text":"🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸🌸"}"#,
        ] {
            a.do_motor(serde_json::from_str(j).unwrap(), Instant::now());
        }
        a.mandar("/painel".into(), Instant::now());
        for w in 1..130 {
            for h in 1..45 {
                desenhar(&mut a, w, h, Instant::now());
            }
        }
        let ver = |a: &mut App, h| desenhar(a, 80, h, Instant::now()).content.iter().map(|c| c.symbol()).collect::<String>();
        let t = ver(&mut a, 60);
        for s in [
            "✓ ler 🌸",
            "▸ mudar",
            "▸ t1 (command) npm run dev",
            "40 ferramentas ao todo",
            "✓ brave: 9 ferramentas",
            "✗ ghidra: não achei o java",
            "○ anvil: desligado",
            "/undo",
            "Esc fecha",
        ] {
            assert!(t.contains(s), "{s}: {t}");
        }
        assert_eq!(a.painel.resumo_mcp().as_deref(), Some("1 de 3"));
        // não cabe: rola até o fim e para nele
        assert!(ver(&mut a, 20).contains("mais "));
        for _ in 0..30 {
            mouse(&mut a, MouseEventKind::ScrollDown, 5, 5);
            ver(&mut a, 20);
        }
        let t = ver(&mut a, 20);
        assert!(t.contains("/sair") && !t.contains("mais ") && a.topo.is_none());
    }

    #[test]
    fn o_tab_do_codigo_fica_alinhado_e_sai_como_tab() {
        let codigo = "all:\n\tcc -o a a.c\n\t\tfim";
        let mut a = com_resposta(&format!("```make\n{codigo}\n```"), 60);
        assert_eq!(copiar_tudo(&mut a), codigo);
        assert_eq!(copiar_tudo(&mut com_resposta(&format!("```make\n{codigo}\n```"), 14)), codigo);
        let y = (a.lugar.inicios[0] - a.lugar.topo) as u16;
        let b = desenhar(&mut a, 60, 60, Instant::now());
        let linha = |y: u16| (0..60).map(|x| b[(x, y)].symbol()).collect::<String>();
        let col = |y: u16, o: &str| linha(y).split(o).next().unwrap().chars().count();
        let ini = (y..y + 5).find(|y| linha(*y).contains("all:")).unwrap();
        assert_eq!((col(ini + 1, "cc"), col(ini + 2, "fim")), (col(ini, "all") + 4, col(ini, "all") + 8));
    }

    #[test]
    fn ferramentas_seguidas_ficam_juntas_e_o_raciocinio_escondido_nao_ocupa_lugar() {
        let mut a = App::default();
        for j in [
            r#"{"type":"text","text":"antes"}"#,
            r#"{"type":"tool_call","id":"1","name":"um","args":"{}"}"#,
            r#"{"type":"thinking","text":"segredo"}"#,
            r#"{"type":"tool_call","id":"2","name":"dois","args":"{}"}"#,
            r#"{"type":"text","text":"depois"}"#,
        ] {
            a.do_motor(serde_json::from_str(j).unwrap(), Instant::now());
        }
        let ver = |a: &mut App| {
            let b = desenhar(a, 40, 40, Instant::now());
            let l: Vec<String> = (0..40).map(|y| (0..40).map(|x| b[(x, y)].symbol()).collect::<String>().trim_end().to_string()).collect();
            let i = l.iter().position(|l| l.contains("● antes")).unwrap();
            l[i..].iter().take_while(|l| !l.contains('╭')).cloned().collect::<Vec<_>>().join("\n").trim_end().to_string()
        };
        assert_eq!(ver(&mut a), "● antes\n\n▸ um\n▸ dois\n\n● depois");
        a.mandar("/detalhes".into(), Instant::now());
        assert!(ver(&mut a).contains("· segredo"));
    }

    #[test]
    fn pergunta_que_nao_cabe_avisa_para_rolar() {
        let mut a = App::default();
        let comando = "rm -rf algo && ".repeat(60);
        let q = format!(r#"{{"type":"question","id":1,"question":"Permitir?\ncomando: {comando}","options":["Sim","Não"]}}"#);
        a.do_motor(serde_json::from_str(&q).unwrap(), Instant::now());
        let t = Instant::now();
        desenhar(&mut a, 60, 20, t);
        a.desenhou(t);
        a.passo(t + Duration::from_secs(1));
        let ver = |a: &mut App| desenhar(a, 60, 20, Instant::now()).content.iter().map(|c| c.symbol()).collect::<String>();
        assert!(ver(&mut a).contains("Role para ler a pergunta inteira"));
        a.topo = Some(a.lugar.inicios[0]);
        assert!(ver(&mut a).contains("Permitir?") && ver(&mut a).contains("Responda de 1 a 2"));
    }

    /// `TELA_REAIS=pasta cargo test`: todo código das respostas reais tem de sair
    /// idêntico da cópia, em janela estreita e larga.
    #[test]
    fn copia_das_respostas_reais() {
        let Ok(pasta) = std::env::var("TELA_REAIS") else { return };
        let (mut codigos, mut textos) = (0, 0);
        for f in std::fs::read_dir(pasta).unwrap() {
            let md = crate::texto::limpar(&std::fs::read_to_string(f.unwrap().path()).unwrap());
            let tabela = md.lines().any(|l| l.trim_start().starts_with('|'));
            let larga = copiar_tudo(&mut com_resposta(&md, 2000));
            for w in [34, 80] {
                let copia = copiar_tudo(&mut com_resposta(&md, w));
                if !tabela {
                    assert!(copia == larga, "quebra de linha vazou para a cópia");
                    textos += 1;
                }
                if let Some(c) = crate::markdown::ultimo_codigo(&md) {
                    assert!(copia.contains(c.trim_matches('\n')), "código diferente");
                    codigos += 1;
                }
            }
        }
        println!("{codigos} códigos e {textos} textos copiados iguais");
    }
}
