//! Área de transferência.
pub use crate::so::transferencia::{colar, copiar};

/// Maior coisa que se cola. Uma foto de tela tem poucos MB.
pub const LIMITE: u64 = 20 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Area {
    /// A do Ctrl+C / Ctrl+V.
    Copia,
    /// A do texto selecionado, colada com o botão do meio.
    Selecao,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Colado {
    Texto(String),
    /// Bytes e extensão.
    Imagem(Vec<u8>, &'static str),
    Nada,
    Erro(String),
}
