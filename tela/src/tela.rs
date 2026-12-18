//! Desenha o estado inteiro num quadro novo. Nunca olha o quadro anterior: o
//! resultado depende só do estado e do tamanho.
use crate::app::{App, Autor};
use crate::logo::logo;
use crate::tema::*;
use crate::texto::quebrar;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::widgets::{Block, BorderType, Widget};
use std::time::Instant;
use unicode_width::UnicodeWidthStr;

/// Recuo do texto da conversa, onde fica o símbolo de quem falou.
const RECUO: u16 = 2;

pub fn desenhar(app: &mut App, largura: u16, altura: u16, agora: Instant) -> Buffer {
    let mut b = Buffer::empty(Rect::new(0, 0, largura, altura));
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
        if let Some(t) = app.respondendo(agora) {
            let cor = if t.as_millis() / 500 % 2 == 0 { MARCA } else { MARCA_CLARA };
            x = por(&mut b, 0, y_conversa, "● Respondendo… ", Style::new().fg(cor));
            x = por(&mut b, x, y_conversa, &format!("{}s · Esc cancela", t.as_secs()), fraco);
        }
        if let Some(topo) = app.topo {
            let abaixo = app.medida.0.saturating_sub(topo + app.medida.1);
            let sep = if x > 0 { " · " } else { "" };
            por(&mut b, x, y_conversa, &format!("{sep}mais {abaixo} linhas abaixo (PgDn)"), fraco);
        }
    }
    entrada(&mut b, app, &linhas, Rect::new(0, y_caixa, largura, caixa));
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
    let saudacao = "Tela nova em teste: a conversa é de mentira. Escreva /exemplo para começar.";
    let saudacao: Vec<&str> = quebrar(saudacao, area.width).into_iter().map(|r| &saudacao[r]).collect();

    let cabeca = arte.len() + 1 + saudacao.len();
    let total = cabeca + app.conversa.iter_mut().map(|m| 1 + m.linhas(largura).len()).sum::<usize>();
    // a conversa encosta embaixo: mostra as últimas linhas que cabem, ou onde o `PgUp` parou
    let fim = total.saturating_sub(area.height as usize);
    app.topo = app.topo.filter(|t| *t < fim);
    app.medida = (total, area.height as usize);
    let pular = app.topo.unwrap_or(fim);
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
    let mut n = cabeca;
    for m in &mut app.conversa {
        n += 1; // linha em branco entre as mensagens
        let (sinal, st) = match m.autor {
            Autor::Voce => ("›", fraco),
            Autor::Ia => ("●", Style::new().fg(MARCA)),
            Autor::Nota => ("·", fraco),
        };
        let linhas = m.linhas(largura);
        for (i, l) in linhas.iter().enumerate() {
            if let Some(y) = linha_y(n + i) {
                if i == 0 {
                    por(b, 0, y, sinal, st);
                }
                b.set_line(RECUO, y, l, largura);
            }
        }
        n += linhas.len();
    }
}

fn entrada(b: &mut Buffer, app: &App, linhas: &[std::ops::Range<usize>], area: Rect) {
    if area.height < 3 || area.width < 5 {
        return;
    }
    Block::bordered().border_type(BorderType::Rounded).border_style(Style::new().fg(BORDA)).render(area, b);
    let (x0, y0, w, h) = (area.x + 2, area.y + 1, area.width - 4, (area.height - 2) as usize);
    let atual = linhas.iter().rposition(|r| r.start <= app.cursor).unwrap_or(0);
    let topo = (atual + 1).saturating_sub(h);
    for (i, r) in linhas.iter().skip(topo).take(h).enumerate() {
        b.set_stringn(x0, y0 + i as u16, &app.entrada[r.clone()], w as usize, Style::new().fg(TEXTO));
    }
    // cursor desenhado na tela: o do terminal pisca a cada quadro
    let col = app.entrada[linhas[atual].start..app.cursor].width() as u16;
    b[(x0 + col.min(w), y0 + (atual - topo) as u16)].modifier.insert(Modifier::REVERSED);
}

fn rodape(b: &mut Buffer, app: &App, y: u16) {
    if let Some(a) = app.aviso() {
        por(b, 0, y, a, Style::new().fg(AVISO));
        return;
    }
    // campo que não cabe inteiro some; nunca fica uma palavra pela metade
    let mut x = 0;
    for (nome, valor) in [("Modelo", "exemplo"), ("Raciocínio", "alto"), ("Modo", "programação"), ("Tokens", "0")] {
        let w = (nome.width() + valor.width() + 2) as u16;
        let ini = if x == 0 { 0 } else { x + 2 };
        if ini + w > b.area.width {
            break;
        }
        let f = por(b, ini, y, &format!("{nome}: "), Style::new().fg(TEXTO_FRACO));
        x = por(b, f, y, valor, Style::new().fg(TEXTO));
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
        app.mandar("oi".into(), agora);
        for _ in 0..40 {
            app.passo(agora + Duration::from_secs(1));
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
}
