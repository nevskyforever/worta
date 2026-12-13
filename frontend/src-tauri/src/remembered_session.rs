use sha2::{Digest, Sha256};

// Separate private builds, local profiles and servers. Never persist the password or AMK.
fn service(app: &tauri::AppHandle) -> Result<String, String> {
    let path = super::sqlite_data_root()?;
    Ok(format!(
        "{}.session.{:x}",
        app.config().identifier,
        Sha256::digest(path.as_os_str().as_encoded_bytes())
    ))
}

#[cfg(target_os = "macos")]
fn access(service: &str, action: &str, data: &str) -> Result<Option<String>, ()> {
    use security_framework::passwords::*;
    const NOT_FOUND: i32 = -25300;
    let key = "refresh";
    match action {
        "save" => set_generic_password(service, key, data.as_bytes())
            .map(|_| None)
            .map_err(|_| ()),
        "load" => match get_generic_password(service, key) {
            Ok(raw) => String::from_utf8(raw).map(Some).map_err(|_| ()),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(_) => Err(()),
        },
        "clear" => match delete_generic_password(service, key) {
            Ok(()) => Ok(None),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(_) => Err(()),
        },
        _ => Err(()),
    }
}

#[cfg(windows)]
fn access(service: &str, action: &str, data: &str) -> Result<Option<String>, ()> {
    use windows_sys::Win32::Security::Credentials::*;
    let mut target: Vec<u16> = service.encode_utf16().chain([0]).collect();
    // The target and blob stay alive through the synchronous Win32 call.
    unsafe {
        match action {
            "save" => {
                let item = CREDENTIALW {
                    Type: CRED_TYPE_GENERIC,
                    TargetName: target.as_mut_ptr(),
                    CredentialBlobSize: data.len() as u32,
                    CredentialBlob: data.as_ptr().cast_mut(),
                    Persist: CRED_PERSIST_LOCAL_MACHINE,
                    ..Default::default()
                };
                if CredWriteW(&item, 0) != 0 {
                    return Ok(None);
                }
                return Err(());
            }
            "clear" => {
                if CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) != 0 {
                    return Ok(None);
                }
            }
            "load" => {
                let mut ptr = std::ptr::null_mut();
                if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) != 0 {
                    let result = if (*ptr).CredentialBlob.is_null() {
                        Err(())
                    } else {
                        let bytes = std::slice::from_raw_parts(
                            (*ptr).CredentialBlob,
                            (*ptr).CredentialBlobSize as usize,
                        );
                        String::from_utf8(bytes.to_vec()).map(Some).map_err(|_| ())
                    };
                    CredFree(ptr.cast());
                    return result;
                }
            }
            _ => return Err(()),
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(1168) {
            Ok(None)
        } else {
            Err(())
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn access(_: &str, _: &str, _: &str) -> Result<Option<String>, ()> {
    Err(())
}

#[tauri::command]
pub async fn desktop_session(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    action: String,
    data: Option<String>,
) -> Result<Option<String>, String> {
    let denied = "session_storage_unavailable";
    if window.label() != "main" || option_env!("VITE_API_BASE_URL") != Some("https://app.worta.ru")
    {
        return Err(denied.into());
    }
    let service = service(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        access(&service, &action, data.as_deref().unwrap_or_default())
    })
    .await
    .map_err(|_| denied)?
    .map_err(|_| denied.into())
}
