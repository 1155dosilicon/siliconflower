//! O que só existe no Linux. `src/windows/` tem as mesmas funções.
pub mod motor;
pub mod sinais;
pub mod terminal;
pub mod transferencia;

use std::fs::{DirBuilder, File, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;

/// Só o dono entra.
pub fn criar_pasta(p: &Path) -> std::io::Result<()> {
    DirBuilder::new().mode(0o700).create(p)
}

/// Um arquivo que ainda não existe e que só o dono lê.
pub fn criar_arquivo(p: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(p)
}
