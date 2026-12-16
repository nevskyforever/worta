//! Verify a Windows updater artifact before publication, without installing it.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, error::Error, fs};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn decode(encoded: &str) -> Result<String> {
    Ok(String::from_utf8(STANDARD.decode(encoded.trim())?)?)
}

fn check_version(comment: &str, expected: &str) -> Result<()> {
    let mut versions = comment
        .split('\t')
        .filter_map(|field| field.strip_prefix("version:"));
    if expected.is_empty() || versions.next() != Some(expected) || versions.next().is_some() {
        return Err("Missing, ambiguous or incorrect signed updater version".into());
    }
    Ok(())
}

fn verify(artifact: &str, public_key: &str, expected: Option<&str>) -> Result<()> {
    let encoded = fs::read_to_string(format!("{artifact}.sig"))?;
    verify_payload(
        fs::read(artifact)?,
        public_key,
        &decode(&encoded)?,
        expected,
    )
}

fn verify_payload(
    mut payload: Vec<u8>,
    public_key: &str,
    signature: &str,
    expected: Option<&str>,
) -> Result<()> {
    let key = PublicKey::decode(public_key)?;
    let signed = Signature::decode(signature)?;
    if payload.is_empty() {
        return Err("Empty updater artifact".into());
    }

    // Only trust the comment after authenticating the payload and global signature.
    key.verify(&payload, &signed, false)?;
    if let Some(version) = expected {
        check_version(signed.trusted_comment(), version)?;
    }

    let old_key = legacy_minisign::PublicKey::decode(public_key)?;
    let old_signature = legacy_minisign::Signature::decode(signature)?;
    old_key.verify(&payload, &old_signature, false)?;

    payload[0] ^= 1;
    if key.verify(&payload, &signed, false).is_ok()
        || old_key.verify(&payload, &old_signature, false).is_ok()
    {
        return Err("Tampered updater artifact was accepted".into());
    }
    Ok(())
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let installer = args.next().ok_or("Missing installer")?;
    let version = args.next().ok_or("Missing release version")?;
    let key = decode(&env::var("TAURI_UPDATER_PUBLIC_KEY")?.replace("\\n", "\n"))?;
    verify(&installer, &key, Some(&version))?;
    println!("Verified signed version {version} and compatibility with earlier clients.");

    // Optional additional checks of older releases signed before version binding.
    for previous in args {
        verify(&previous, &key, None)?;
        println!("Current updater key also verifies the previous release.");
    }
    Ok(())
}

#[cfg(test)]
mod tests;
