//! Manda a tela para o terminal. Só escreve o que mudou, tudo numa escrita só,
//! e nunca apaga a tela antes de desenhar: é o apagar que pisca.
use ratatui::buffer::{Buffer, Cell};
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier};
use std::fmt::Write;
use unicode_width::UnicodeWidthStr;

#[derive(Default)]
pub struct Pintor {
    anterior: Option<Buffer>,
    /// Desenha só a primeira parte de um emoji composto (👨‍👩‍👧 vira 👨). O tmux conta
    /// duas colunas e repassa inteiro; se o terminal de fora gasta seis (xterm), a
    /// linha toda sai do lugar e daqui não há como consertar.
    pub emoji_simples: bool,
}

impl Pintor {
    /// O que está na tela deixou de ser confiável (redimensionou, voltou de uma
    /// pausa): o próximo quadro reescreve todas as células.
    pub fn repintar_tudo(&mut self) {
        self.anterior = None;
    }

    /// Bytes que levam a tela do quadro anterior a este. Vazio se nada mudou.
    pub fn quadro(&mut self, novo: Buffer) -> String {
        let area = novo.area;
        let velho = self.anterior.take().filter(|b| b.area == area);
        let mut s = Saida { emoji_simples: self.emoji_simples, ..Default::default() };
        for y in 0..area.height {
            linha(&mut s, velho.as_ref(), &novo, y, area);
        }
        self.anterior = Some(novo);
        if s.out.is_empty() {
            return s.out;
        }
        // ?2026: o terminal que conhece mostra o quadro de uma vez; os outros ignoram
        format!("\x1b[?2026h{}\x1b[0m\x1b[?2026l", s.out)
    }
}

/// Símbolo de vários códigos (👩‍💻, ❤️): cada terminal dá uma largura.
fn incerto(c: &Cell) -> bool {
    c.symbol().chars().nth(1).is_some()
}

fn linha(s: &mut Saida, velho: Option<&Buffer>, novo: &Buffer, y: u16, area: Rect) {
    let mudou = |x: u16| velho.is_none_or(|v| v[(x, y)] != novo[(x, y)]);
    if !(0..area.width).any(mudou) {
        return;
    }
    // com símbolo incerto a sobra dele pode ter pisado nos vizinhos: refaz a linha
    let toda = (0..area.width).any(|x| incerto(&novo[(x, y)]) || velho.is_some_and(|v| incerto(&v[(x, y)])));
    let mut x = 0;
    while x < area.width {
        let c = &novo[(x, y)];
        let w = (c.symbol().width() as u16).clamp(1, area.width - x);
        if toda || (x..x + w).any(mudou) {
            s.celula(x, y, c, w);
        }
        x += w;
    }
}

#[derive(Default)]
struct Saida {
    out: String,
    /// Onde o cursor do terminal está, quando dá para ter certeza.
    cursor: Option<(u16, u16)>,
    estilo: Option<(Color, Color, Modifier)>,
    emoji_simples: bool,
}

/// Corta antes do que junta emoji (ZWJ), do tom de pele e do seletor de emoji
/// (U+FE0F), que muda a largura em uns terminais e em outros não.
fn simplificar(s: &str) -> &str {
    let junta = |c: char| matches!(c, '\u{200d}' | '\u{fe0f}') || ('\u{1f3fb}'..='\u{1f3ff}').contains(&c);
    s.char_indices().skip(1).find(|(_, c)| junta(*c)).map_or(s, |(i, _)| &s[..i])
}

impl Saida {
    fn ir(&mut self, x: u16, y: u16) {
        if self.cursor != Some((x, y)) {
            let _ = write!(self.out, "\x1b[{};{}H", y + 1, x + 1);
        }
    }

    fn celula(&mut self, x: u16, y: u16, c: &Cell, w: u16) {
        self.ir(x, y);
        let estilo = (c.fg, c.bg, c.modifier);
        if self.estilo != Some(estilo) {
            self.out.push_str("\x1b[0");
            for (m, n) in [
                (Modifier::BOLD, 1),
                (Modifier::DIM, 2),
                (Modifier::ITALIC, 3),
                (Modifier::UNDERLINED, 4),
                (Modifier::REVERSED, 7),
                (Modifier::CROSSED_OUT, 9),
            ] {
                if c.modifier.contains(m) {
                    let _ = write!(self.out, ";{n}");
                }
            }
            cor(&mut self.out, c.fg, 30);
            cor(&mut self.out, c.bg, 40);
            self.out.push('m');
            self.estilo = Some(estilo);
        }
        if w > 1 {
            // limpa as duas colunas antes: há terminal que desenha só uma
            self.out.push_str("  ");
            self.cursor = None;
            self.ir(x, y);
        }
        self.out.push_str(if self.emoji_simples { simplificar(c.symbol()) } else { c.symbol() });
        // depois de algo que não é de uma coluna garantida, diz a posição de novo
        self.cursor = (w == 1 && !incerto(c)).then_some((x + 1, y));
    }
}

/// `base` é 30 para o texto e 40 para o fundo.
fn cor(out: &mut String, c: Color, base: u8) {
    let _ = match c {
        Color::Reset => Ok(()),
        Color::Rgb(r, g, b) => write!(out, ";{};2;{r};{g};{b}", base + 8),
        Color::Indexed(i) => write!(out, ";{};5;{i}", base + 8),
        c => {
            let n = match c {
                Color::Black => 0,
                Color::Red => 1,
                Color::Green => 2,
                Color::Yellow => 3,
                Color::Blue => 4,
                Color::Magenta => 5,
                Color::Cyan => 6,
                Color::Gray => 7,
                Color::DarkGray => 60,
                Color::LightRed => 61,
                Color::LightGreen => 62,
                Color::LightYellow => 63,
                Color::LightBlue => 64,
                Color::LightMagenta => 65,
                Color::LightCyan => 66,
                _ => 67,
            };
            write!(out, ";{}", base + n)
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emoji_composto_vira_o_principal() {
        for (a, b) in [("👨‍👩‍👧", "👨"), ("👍🏽", "👍"), ("🇧🇷", "🇧🇷"), ("⚠️", "⚠"), ("ã", "ã"), ("a", "a"), ("", ""), ("🏽", "🏽")]
        {
            assert_eq!(simplificar(a), b);
        }
    }
}
