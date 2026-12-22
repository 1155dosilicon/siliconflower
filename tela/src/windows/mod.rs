//! O que só existe no Windows. `src/unix/` tem as mesmas funções.
pub mod motor;
pub mod sinais;
pub mod terminal;
pub mod transferencia;

use std::fs::{DirBuilder, File, OpenOptions};
use std::path::Path;

/// Na pasta temporária do usuário, de onde herda quem pode entrar.
pub fn criar_pasta(p: &Path) -> std::io::Result<()> {
    DirBuilder::new().create(p)
}

/// Um arquivo que ainda não existe.
pub fn criar_arquivo(p: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(p)
}
