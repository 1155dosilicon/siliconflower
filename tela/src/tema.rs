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
pub const SUCESSO: Color = Color::Rgb(78, 186, 101);
pub const ERRO: Color = Color::Rgb(255, 107, 128);
/// Código no meio do texto.
pub const CODIGO: Color = Color::Rgb(177, 185, 249);
/// Perguntas e permissões (a mesma cor, no `cores.md`).
pub const PERGUNTA: Color = CODIGO;
/// Borda da caixa no modo plano, e com as permissões desligadas.
pub const PLANO: Color = Color::Rgb(72, 150, 140);
pub const LIBERADO: Color = Color::Rgb(175, 135, 255);
/// Texto sobre os fundos do diff, que são escuros em qualquer tema.
pub const BRANCO: Color = Color::Rgb(255, 255, 255);
pub const DIFF_MAIS: Color = Color::Rgb(34, 92, 43);
pub const DIFF_MENOS: Color = Color::Rgb(122, 41, 54);
pub const DIFF_MAIS_PALAVRA: Color = Color::Rgb(56, 166, 96);
pub const DIFF_MENOS_PALAVRA: Color = Color::Rgb(179, 89, 107);
