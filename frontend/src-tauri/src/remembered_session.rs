use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use zeroize::Zeroizing;

const SERVER: &str = "https://app.worta.ru";
const MAX_RECORD: usize = 16384;
static ACCESS: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Session<'a> {
    user_id: &'a str,
    token: &'a str,
}

fn validate(raw: &str) -> Result<(), ()> {
    let saved: Session = serde_json::from_str(raw).map_err(|_| ())?;
    if !crate::project_metadata_sync::uuid(saved.user_id)
        || saved.token.is_empty()
        || !saved.token.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(());
    }
    Ok(())
}

// Keep secrets outside the user document tree, database, exports and WebView.
// Automatic sign-in requires local access to both files. This is not a defence
// against a process with full access to the same user's application data.
struct Vault {
    root: PathBuf,
    scope: String,
}

fn private_dir(path: &Path) -> Result<(), ()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(path).map_err(|_| ())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o077 != 0 {
                    return Err(());
                }
            }
            meta.is_dir().then_some(()).ok_or(())
        }
        Err(_) => Err(()),
    }
}

fn read(path: &Path, max: usize) -> Result<Option<Zeroizing<Vec<u8>>>, ()> {
    let meta = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        other => other.map_err(|_| ())?,
    };
    if !meta.is_file() || meta.len() > max as u64 {
        return Err(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(());
        }
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(meta.len() as usize));
    fs::File::open(path)
        .map_err(|_| ())?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() > max {
        return Err(());
    }
    Ok(Some(bytes))
}

fn write(path: &Path, bytes: &[u8], replace: bool) -> Result<(), ()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or(())?).map_err(|_| ())?;
    file.write_all(bytes).map_err(|_| ())?;
    file.as_file().sync_all().map_err(|_| ())?;
    if replace {
        file.persist(path)
    } else {
        file.persist_noclobber(path)
    }
    .map_err(|_| ())?;
    Ok(())
}

fn remove(path: &Path) -> Result<(), ()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(()),
    }
}

impl Vault {
    fn new(root: PathBuf, app: &str, profile: &Path) -> Self {
        let hash = Sha256::digest(profile.as_os_str().as_encoded_bytes());
        let scope = format!("worta/session/v1/{app}/{SERVER}/{hash:x}");
        Self {
            root: root.join("sessions-v1").join(format!("{hash:x}")),
            scope,
        }
    }

    fn access(&self, action: &str, data: &str) -> Result<Option<String>, ()> {
        let _guard = ACCESS.lock().map_err(|_| ())?;
        let parent = self.root.parent().ok_or(())?;
        if action != "save" && !self.root.try_exists().map_err(|_| ())? {
            return match action {
                "load" | "clear" | "load_key" | "forget_key" => Ok(None),
                _ => Err(()),
            };
        }
        fs::create_dir_all(parent.parent().ok_or(())?).map_err(|_| ())?;
        private_dir(parent)?;
        private_dir(&self.root)?;
        let key_path = self.root.join("device.key");
        let unlock = self.root.join("unlock.enc");
        if action == "forget_key" {
            return remove(&unlock).map(|_| None);
        }
        let session = self.root.join("session.enc");
        let (action, record, scope, data) = match action {
            "save_key" | "load_key" => {
                let (context, secret) = data.split_at_checked(64).ok_or(())?;
                if !context.bytes().all(|b| b.is_ascii_hexdigit()) || !session.is_file() {
                    return Err(());
                }
                let op = if action == "save_key" { "save" } else { "load" };
                (
                    op,
                    &unlock,
                    format!("{}/unlock/{context}", self.scope),
                    secret,
                )
            }
            _ => (action, &session, self.scope.clone(), data),
        };
        let check = |value: &str| {
            if record == &session {
                validate(value)
            } else if value.len() == 43
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                Ok(())
            } else {
                Err(())
            }
        };
        if action == "clear" {
            let erased = remove(record);
            let forgotten = remove(&unlock);
            remove(&key_path)?;
            return erased.and(forgotten).map(|_| None);
        }
        let mut bytes = match action {
            "load" => match read(record, MAX_RECORD)? {
                Some(v) if v.len() > 28 => v,
                None => return Ok(None),
                _ => return Err(()),
            },
            "save" if data.len() <= MAX_RECORD - 28 => {
                check(data)?;
                Zeroizing::new(data.as_bytes().to_vec())
            }
            _ => return Err(()),
        };
        let key = match read(&key_path, 32)? {
            Some(key) => key,
            None if action == "save" => {
                let mut key = Zeroizing::new(vec![0; 32]);
                getrandom::fill(&mut key).map_err(|_| ())?;
                write(&key_path, &key, false)?;
                key
            }
            None => return Err(()),
        };
        let cipher = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).map_err(|_| ())?);
        let aad = Aad::from(scope.as_bytes());
        if action == "save" {
            let mut iv = [0; 12];
            getrandom::fill(&mut iv).map_err(|_| ())?;
            let tag = cipher
                .seal_in_place_separate_tag(Nonce::assume_unique_for_key(iv), aad, &mut bytes)
                .map_err(|_| ())?;
            let sealed = [&iv[..], &bytes[..], tag.as_ref()].concat();
            write(record, &sealed, true)?;
            Ok(None)
        } else {
            let (iv, body) = bytes.split_at_mut(12);
            let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| ())?;
            let plain = cipher.open_in_place(nonce, aad, body).map_err(|_| ())?;
            let raw = std::str::from_utf8(plain).map_err(|_| ())?;
            check(raw)?;
            Ok(Some(raw.to_owned()))
        }
    }
}

#[tauri::command]
pub async fn desktop_session(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
    data: Option<String>,
) -> Result<Option<String>, String> {
    let denied = "session_storage_unavailable";
    if window.label() != "main" || option_env!("VITE_API_BASE_URL") != Some(SERVER) {
        return Err(denied.into());
    }
    let root = app.path().app_local_data_dir().map_err(|_| denied)?;
    let vault = Vault::new(
        root,
        &app.config().identifier,
        &super::original_profile_path().map_err(|_| denied)?,
    );
    let data = Zeroizing::new(data.unwrap_or_default());
    tauri::async_runtime::spawn_blocking(move || vault.access(&action, &data))
        .await
        .map_err(|_| denied)?
        .map_err(|_| denied.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    const RAW: &str =
        r#"{"userId":"123e4567-e89b-42d3-a456-426614174000","token":"test-refresh-only"}"#;

    #[test]
    fn remembered_session_restart_rotate_clear() {
        let tmp = tempfile::tempdir().unwrap();
        let open = || Vault::new(tmp.path().to_owned(), "app", Path::new("one"));
        let v = open();
        assert_eq!(v.access("load", ""), Ok(None));
        assert!(!v.root.exists());
        v.access("save", RAW).unwrap();
        let path = v.root.join("session.enc");
        let orig = fs::read(&path).unwrap();
        assert!(!orig.windows(17).any(|s| s == b"test-refresh-only"));
        assert_eq!(open().access("load", "").unwrap().as_deref(), Some(RAW));
        v.access("save", RAW).unwrap();
        assert_ne!(orig, fs::read(&path).unwrap());
        let next = RAW.replace("only", "rotated");
        v.access("save", &next).unwrap();
        assert_eq!(open().access("load", "").unwrap().unwrap(), next);
        v.access("clear", "").unwrap();
        assert!(!v.root.join("device.key").exists() && !path.exists());
        assert_eq!(v.access("clear", ""), Ok(None));
    }

    #[test]
    fn remembered_session_unlock_survives_rotation_but_not_lock_or_logout() {
        let tmp = tempfile::tempdir().unwrap();
        let open = || Vault::new(tmp.path().to_owned(), "app", Path::new("one"));
        let v = open();
        let context = "a".repeat(64);
        let secret = "B".repeat(43);
        let input = format!("{context}{secret}");
        v.access("save", RAW).unwrap();
        v.access("save_key", &input).unwrap();
        v.access("save", &RAW.replace("only", "rotated")).unwrap();
        assert_eq!(open().access("load_key", &context), Ok(Some(secret)));
        assert!(v.access("load_key", &"c".repeat(64)).is_err());
        v.access("forget_key", "").unwrap();
        assert_eq!(open().access("load_key", &context), Ok(None));
        assert!(open().access("load", "").unwrap().is_some());
        v.access("save_key", &input).unwrap();
        v.access("clear", "").unwrap();
        assert!(!v.root.join("unlock.enc").exists());
    }

    #[test]
    fn remembered_session_rejects_tampering_and_cross_profile_replay() {
        let tmp = tempfile::tempdir().unwrap();
        let v = Vault::new(tmp.path().to_owned(), "app", Path::new("one"));
        let other = Vault::new(tmp.path().to_owned(), "app", Path::new("two"));
        assert!(v.access("save", &RAW.replace("token", "password")).is_err());
        assert!(v.access("save", &RAW.replace("token", "amk")).is_err());
        v.access("save", RAW).unwrap();
        assert_eq!(other.access("load", ""), Ok(None));
        assert!(Vault {
            root: v.root.clone(),
            scope: other.scope
        }
        .access("load", "")
        .is_err());
        let path = v.root.join("session.enc");
        let mut bytes = fs::read(&path).unwrap();
        bytes[13] ^= 1;
        fs::write(&path, bytes).unwrap();
        assert!(v.access("load", "").is_err());
        v.access("save", RAW).unwrap();
        fs::remove_file(v.root.join("device.key")).unwrap();
        assert!(v.access("load", "").is_err());
    }
}
