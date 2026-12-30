use std::fs;
use std::path::{Component, Path, PathBuf};

pub struct VaultGuard {
    root: PathBuf,
}

impl VaultGuard {
    pub fn new(root: impl AsRef<Path>) -> std::io::Result<Self> {
        let root = fs::canonicalize(root)?;
        if !root.is_dir() {
            return Err(std::io::Error::other("vault is not a directory"));
        }
        Ok(Self { root })
    }

    pub fn resolve(&self, relative: impl AsRef<Path>) -> std::io::Result<PathBuf> {
        let relative = relative.as_ref();
        if relative.as_os_str().is_empty()
            || relative.components().any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(std::io::Error::other("invalid relative path"));
        }
        let mut target = self.root.clone();
        for part in relative.components() {
            target.push(part);
            match fs::symlink_metadata(&target) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(std::io::Error::other("symlink prohibited"));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denies_parent_traversal() {
        let guard = VaultGuard::new(std::env::temp_dir()).unwrap();
        assert!(guard.resolve("../outside").is_err());
        assert!(guard.resolve("notes/inside.md").is_ok());
    }
}
