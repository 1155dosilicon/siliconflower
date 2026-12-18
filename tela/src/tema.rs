//! Cores da tela (vieram do `cores.md` do Eli).
use ratatui::style::Color;

pub const MARCA: Color = Color::Rgb(215, 119, 87);
pub const MARCA_CLARA: Color = Color::Rgb(235, 159, 127);
/// O texto usa a cor do próprio terminal: branco fixo sumiria num terminal de
/// fundo claro, e o xterm abre com fundo branco.
pub const TEXTO: Color = Color::Reset;
pub const TEXTO_FRACO: Color = Color::Rgb(153, 153, 153);
pub const BORDA: Color = Color::Rgb(136, 136, 136);
pub const AVISO: Color = Color::Rgb(255, 193, 7);
