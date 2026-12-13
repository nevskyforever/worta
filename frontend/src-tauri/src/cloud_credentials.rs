//! The remembered session belongs to the local application and SQLite profile.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, WebviewWindow};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

const UNAVAILABLE: &str = "cloud_credentials_unavailable";
const MAX_SESSION_BYTES: usize = 4096;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Session {
    account: String,
    refresh_token: String,
    username: String,
    provisioned: bool,
    key: Option<RememberedKey>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RememberedKey {
    context_id: String,
    master_key: String,
}

fn profile_key(identifier: &str, path: &Path) -> String {
    let mut digest = Sha256::new();
    digest.update(identifier.as_bytes());
    digest.update([0]);
    digest.update(path.as_os_str().as_encoded_bytes());
    format!("{:x}", digest.finalize())
}

async fn with_store<T: Send + 'static>(
    app: AppHandle,
    window: WebviewWindow,
    action: impl FnOnce(&Path) -> io::Result<T> + Send + 'static,
) -> Result<T, &'static str> {
    if window.label() != "main" {
        return Err(UNAVAILABLE);
    }
    let profile = crate::sqlite_data_root().map_err(|_| UNAVAILABLE)?;
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| UNAVAILABLE)?
        .join("cloud-sessions");
    let identifier = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let profile = profile.canonicalize()?;
        let file = directory
            .join(profile_key(&identifier, &profile))
            .with_extension("json");
        action(&file)
    })
    .await
    .map_err(|_| UNAVAILABLE)?
    .map_err(|_| UNAVAILABLE)
}

fn read_session(path: &Path) -> io::Result<Option<Session>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() =>
        {
            #[cfg(unix)]
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "Session file is shared",
                ));
            }
        }
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid session file",
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    }
    let mut bytes = Vec::new();
    File::open(path)?
        .take((MAX_SESSION_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_SESSION_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Oversized session",
        ));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(io::Error::other)
}

fn write_session(path: &Path, session: &Session) -> io::Result<()> {
    let bytes = serde_json::to_vec(session).map_err(io::Error::other)?;
    if session.account.is_empty()
        || session.refresh_token.is_empty()
        || session.username.is_empty()
        || bytes.len() > MAX_SESSION_BYTES
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid session",
        ));
    }
    let directory = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(directory)?;

    let metadata = fs::symlink_metadata(directory)?;
    if !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid session directory",
        ));
    }
    #[cfg(unix)]
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Session directory is shared",
        ));
    }

    let mut nonce = [0u8; 8];
    getrandom::fill(&mut nonce)
        .map_err(|_| io::Error::other("Session file randomness unavailable"))?;
    let temporary: PathBuf = path.with_extension(format!("{:016x}.tmp", u64::from_ne_bytes(nonce)));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary)?;
    let result = file.write_all(&bytes).and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn clear_session(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[tauri::command]
pub(crate) async fn read_cloud_credential(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<Session>, &'static str> {
    with_store(app, window, read_session).await
}

#[tauri::command]
pub(crate) async fn write_cloud_credential(
    app: AppHandle,
    window: WebviewWindow,
    session: Session,
) -> Result<(), &'static str> {
    with_store(app, window, move |path| write_session(path, &session)).await
}

#[tauri::command]
pub(crate) async fn clear_cloud_credential(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<(), &'static str> {
    with_store(app, window, clear_session).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_session_survives_reopen_rotates_and_clears() {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce).unwrap();
        let directory = std::env::temp_dir().join(format!(
            "worta-session-test-{:016x}",
            u64::from_ne_bytes(nonce)
        ));
        let file = directory.join("session.json");
        assert!(read_session(&file).unwrap().is_none());
        let mut session = Session {
            account: "test-account".into(),
            refresh_token: "first".into(),
            username: "writer".into(),
            provisioned: true,
            key: None,
        };
        write_session(&file, &session).unwrap();
        assert_eq!(read_session(&file).unwrap().unwrap().refresh_token, "first");
        session.refresh_token = "second".into();
        write_session(&file, &session).unwrap();
        assert_eq!(
            read_session(&file).unwrap().unwrap().refresh_token,
            "second"
        );
        clear_session(&file).unwrap();
        assert!(read_session(&file).unwrap().is_none());
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn account_file_keys_separate_profiles_and_environments() {
        let profile = Path::new("profile");
        let key = profile_key("worta", profile);
        assert_ne!(key, profile_key("worta", Path::new("other")));
        assert_ne!(key, profile_key("worta.staging", profile));
    }
}
