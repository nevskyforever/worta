//! One-time, copy-only migration. Never open the original SQLite database:
//! even a read connection can create or change shared-memory files.
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Manifest = BTreeMap<PathBuf, Option<[u8; 32]>>;

fn directory(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(format!("Invalid profile directory: {}", path.display()).into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

// Include hidden files, rollback journals and WAL. The beta channel is
// independent, while test_data must remain a child for profile_transfer.
fn scan(root: &Path, skip_beta: bool, copy_to: Option<&Path>) -> Result<Manifest> {
    let mut files = Manifest::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(root.join(&dir))? {
            let entry = entry?;
            let relative = dir.join(entry.file_name());
            if skip_beta && relative == Path::new("beta-6") {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                if let Some(target) = copy_to {
                    fs::create_dir(target.join(&relative))?;
                }
                pending.push(relative.clone());
                files.insert(relative, None);
            } else if kind.is_file() {
                if let Some(target) = copy_to {
                    fs::copy(entry.path(), target.join(&relative))?;
                }
                let mut hash = Sha256::new();
                io::copy(&mut fs::File::open(entry.path())?, &mut hash)?;
                files.insert(relative, Some(hash.finalize().into()));
            } else {
                return Err(format!("Unsupported profile entry: {}", relative.display()).into());
            }
        }
    }
    Ok(files)
}

fn validate(root: &Path) -> Result<()> {
    let db = root.join("nfprogress.db");
    if db.try_exists()? {
        // Rebuild the transient WAL index from the copied journal.
        let shm = root.join("nfprogress.db-shm");
        if shm.try_exists()? {
            fs::remove_file(shm)?;
        }
        let conn = rusqlite::Connection::open_with_flags(
            &db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        conn.query_row("SELECT schema_version FROM schema_info", [], |row| {
            row.get::<_, i64>(0)
        })?;
    } else {
        for suffix in ["-wal", "-shm", "-journal"] {
            if root.join(format!("nfprogress.db{suffix}")).try_exists()? {
                return Err("Missing SQLite database with existing journal".into());
            }
        }
    }
    // Existing legacy-data gate, schema migrations, integrity and FK checks
    // all run on the private staging copy before it becomes authoritative.
    super::prepare_startup_storage(root)?;
    Ok(())
}

pub(super) fn prepare(legacy: &Path, support: &Path, beta: bool) -> Result<PathBuf> {
    if !directory(support)? {
        fs::create_dir_all(support)?;
    }
    let target = support.join(if beta { "beta-6" } else { "stable" });
    if directory(&target)? {
        let db = fs::symlink_metadata(target.join("nfprogress.db"))?;
        if !db.is_file() || db.len() == 0 {
            return Err("Invalid migrated database".into());
        }
        return Ok(target);
    }

    let staging = tempfile::Builder::new()
        .prefix(".profile-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(support)?;
    let source = if beta {
        legacy.join("beta-6")
    } else {
        legacy.to_owned()
    };
    let exists = directory(legacy)? && (!beta || directory(&source)?);
    let original = if exists {
        let manifest = scan(&source, !beta, Some(staging.path()))?;
        if scan(staging.path(), false, None)? != manifest {
            return Err("Profile copy verification failed".into());
        }
        Some(manifest)
    } else {
        None
    };
    validate(staging.path())?;
    if directory(&staging.path().join("test_data"))?
        && staging
            .path()
            .join("test_data/nfprogress.db")
            .try_exists()?
    {
        validate(&staging.path().join("test_data"))?;
    }
    if let Some(before) = original {
        if scan(&source, !beta, None)? != before {
            return Err("Profile changed during migration".into());
        }
    } else if directory(&source)? {
        return Err("Profile appeared during migration".into());
    }
    fs::rename(staging.path(), &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let home = tempfile::tempdir().unwrap();
        let legacy = home.path().join("Documents/nfprogress");
        let support = home.path().join("Library/Application Support/nfprogress");
        (home, legacy, support)
    }

    fn seed(root: &Path) {
        fs::create_dir_all(root).unwrap();
        crate::prepare_startup_storage(root).unwrap();
    }

    #[test]
    fn copies_committed_wal_and_files_once_without_touching_original() {
        let (_home, old, support) = fixture();
        seed(&old);
        fs::create_dir(old.join("nested")).unwrap();
        fs::write(old.join("nested/.data"), b"content").unwrap();
        let writer = rusqlite::Connection::open(old.join("nfprogress.db")).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL;
            CREATE TABLE migration_probe(value TEXT);
            INSERT INTO migration_probe VALUES('committed');",
            )
            .unwrap();
        assert!(old.join("nfprogress.db-wal").metadata().unwrap().len() > 0);
        let before = scan(&old, false, None).unwrap();
        let new = prepare(&old, &support, false).unwrap();
        assert_eq!(before, scan(&old, false, None).unwrap());
        assert_eq!(fs::read(new.join("nested/.data")).unwrap(), b"content");
        let db = rusqlite::Connection::open(new.join("nfprogress.db")).unwrap();
        let value: String = db
            .query_row("SELECT value FROM migration_probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "committed");
        drop(writer);
        fs::write(new.join("nested/.data"), b"edited").unwrap();
        fs::rename(&old, old.with_file_name("backup")).unwrap();
        fs::write(&old, b"cannot be scanned as a directory").unwrap();
        assert_eq!(prepare(&old, &support, false).unwrap(), new);
        assert_eq!(fs::read(new.join("nested/.data")).unwrap(), b"edited");
    }

    #[test]
    fn beta_and_stable_upgrade_independently_in_either_order() {
        for first in [true, false] {
            let (_home, old, support) = fixture();
            for name in ["", "beta-6", "test_data"] {
                seed(&old.join(name));
                fs::write(old.join(name).join("marker"), name).unwrap();
            }
            for beta in [first, !first] {
                let new = prepare(&old, &support, beta).unwrap();
                assert_eq!(
                    fs::read_to_string(new.join("marker")).unwrap(),
                    if beta { "beta-6" } else { "" }
                );
                assert!(!new.join("beta-6").exists());
                assert_eq!(new.join("test_data/nfprogress.db").exists(), !beta);
            }
        }
    }

    #[test]
    fn failed_validation_never_publishes_or_overwrites_a_profile() {
        let (_home, old, support) = fixture();
        fs::create_dir_all(&old).unwrap();
        for (name, bytes) in [
            ("nfprogress.db", "broken"),
            ("nfprogress.db", ""),
            ("nfprogress.db-wal", "orphan"),
            ("data.pkl", "legacy"),
        ] {
            fs::write(old.join(name), bytes).unwrap();
            assert!(prepare(&old, &support, false).is_err());
            assert_eq!(fs::read_to_string(old.join(name)).unwrap(), bytes);
            assert_eq!(fs::read_dir(&support).unwrap().count(), 0);
            fs::remove_file(old.join(name)).unwrap();
        }
        seed(&old);
        let target = support.join("stable");
        fs::create_dir(&target).unwrap();
        assert!(prepare(&old, &support, false).is_err());
        assert!(!target.join("nfprogress.db").exists());
    }

    #[test]
    fn denied_access_and_symlinks_fail_closed_then_retry() {
        let (_home, old, support) = fixture();
        seed(&old);
        fs::set_permissions(&old, fs::Permissions::from_mode(0)).unwrap();
        let result = prepare(&old, &support, false);
        fs::set_permissions(&old, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(result.is_err());
        assert!(!support.join("stable").exists());
        symlink(&support, old.join("link")).unwrap();
        assert!(prepare(&old, &support, false).is_err());
        fs::remove_file(old.join("link")).unwrap();
        assert!(prepare(&old, &support, false).is_ok());
    }

    #[test]
    fn future_schema_is_rejected_without_changing_original() {
        let (_home, old, support) = fixture();
        seed(&old);
        rusqlite::Connection::open(old.join("nfprogress.db"))
            .unwrap()
            .execute("UPDATE schema_info SET schema_version=99999", [])
            .unwrap();
        let original = scan(&old, false, None).unwrap();
        assert!(prepare(&old, &support, false).is_err());
        assert_eq!(original, scan(&old, false, None).unwrap());
        assert!(!support.join("stable").exists());
    }

    #[test]
    fn explicit_profile_preserves_storage_and_session_identity() {
        let (_home, old, _) = fixture();
        crate::with_test_sqlite_root(&old, || {
            assert_eq!(crate::sqlite_data_root().unwrap(), old);
            assert_eq!(crate::original_profile_path().unwrap(), old);
            assert!(!old.exists());
        });
    }

    #[test]
    fn new_install_does_not_create_documents() {
        let (_home, old, support) = fixture();
        let root = prepare(&old, &support, false).unwrap();
        assert!(root.join("nfprogress.db").is_file());
        assert!(!old.parent().unwrap().exists());
    }
}
