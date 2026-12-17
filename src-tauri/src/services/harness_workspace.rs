//! The SDK owns the effective directory. The desktop project remains the outer limit
//! for local previews, including after a worker changes its workspace.
use std::path::{Path, PathBuf};

pub(super) fn authorized_directory(root: &Path, requested: &Path) -> Option<PathBuf> {
    if !requested.is_absolute() {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let directory = requested.canonicalize().ok()?;
    (directory.is_dir() && directory.starts_with(root)).then_some(directory)
}
