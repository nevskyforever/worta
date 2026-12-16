use super::*;

#[test]
fn only_a_single_matching_version_field_is_accepted() {
    assert!(check_version("timestamp:1\tfile:test.exe\tversion:5.4.0", "5.4.0").is_ok());
    for comment in [
        "timestamp:1\tfile:test.exe",
        "file:version:5.4.0",
        "version:5.4.0\tversion:5.4.0",
        "version:5.4.0\tversion:5.4.1",
        "version:5.4.0-beta.1",
        "version:5.4.1",
    ] {
        assert!(check_version(comment, "5.4.0").is_err());
    }
}

// Tauri CLI 2.11.4 and 2.13.1 signed the same inert text with a disposable key.
// Only the public key and detached signatures are retained.
const SAMPLE: &[u8] = b"worta signature compatibility, inert sample for verification only\n";
const PUBLIC_KEY: &str = concat!(
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEZGRjE4MTVERjg4REY0MjIKUldR",
    "aTlJMzRYWUh4LzI1bktWYy9seXBkR3Jma0svenVNaFZPaWxNL0xibjhLL0V1TWFQU09FdUIK",
);
const OLD_SIGNATURE: &str = concat!(
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRaTlJMzRY",
    "WUh4LzRudlhCdjdGUkVyRW0wODVORkE4NXlWVVlnQzg4cGxnK0dTaTVJSjJTdU15UGIwU2JuR2pJZStC",
    "c1hFYm5mNTc1a1JvNVJuSnd2SWhKMitoTEZ3K1FNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDox",
    "Nzk3NDQ3Mzk1CWZpbGU6cHJpb3IuZXhlCmRJSktUNnBsb20xZzFaSUNVUEM0bjFjKy9hUnplTlljZENF",
    "UmdYdk12bTRWTEx6RCtuUUgzaEE1Wmp2dHRua0RJbDZMeUVkVEFhT1NGbkZDbVBtUERRPT0K",
);
const NEW_SIGNATURE: &str = concat!(
    "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRaTlJMzRY",
    "WUh4L3pvMFFaclVFeVJuallOWWFyZEV5UDd5QnBDY1dIWDZKQWpKbjNGcWJwYUpVWHhVcU9nRGJ3cnJG",
    "UXRpMG5QSjRTU09RQTdUdTJtNm9DcjNWVUg2dUFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDox",
    "Nzk3NDQ3Mzk1CWZpbGU6bmV4dC5leGUJdmVyc2lvbjo1LjQuMAowbmJXMEFoOWVybjNXZUI0Z1R2TUFx",
    "N1pEbVdtcFo1WFUrSXJna0xiTVFIdWxNb3FCSnVJMmZpWHIrdG1oK1A0U0VMNHVyT0xFSFM5d2JuZUky",
    "QVZBdz09Cg==",
);

#[test]
fn both_verifiers_accept_the_new_format_and_only_history_can_omit_the_version() {
    let key = decode(PUBLIC_KEY).unwrap();
    let old = decode(OLD_SIGNATURE).unwrap();
    let new = decode(NEW_SIGNATURE).unwrap();
    let version = Some("5.4.0");

    verify_payload(SAMPLE.to_vec(), &key, &new, version).unwrap();
    verify_payload(SAMPLE.to_vec(), &key, &old, None).unwrap();
    assert!(verify_payload(SAMPLE.to_vec(), &key, &old, version).is_err());
    assert!(verify_payload(SAMPLE.to_vec(), &key, &new, Some("5.4.1")).is_err());
    let forged = new.replace("version:5.4.0", "version:5.4.1");
    assert!(verify_payload(SAMPLE.to_vec(), &key, &forged, Some("5.4.1")).is_err());
    assert!(verify_payload(b"changed".to_vec(), &key, &new, version).is_err());
}
