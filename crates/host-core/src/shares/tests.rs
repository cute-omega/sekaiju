use super::*;
use crate::sessions;

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-shares-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

fn session(db: &Database) -> String {
    sessions::create_session(
        db,
        Some("Shared session".to_string()),
        None,
        None,
        None,
        None,
    )
    .unwrap()
    .id
}

#[test]
fn create_stores_only_hash_and_returns_usable_link_once() {
    let db = test_db();
    let session_id = session(&db);
    let now = 1_800_000_000_000i64;
    let (share, url) = create(&db, &session_id, "transcript", Some(3600), now).unwrap();
    assert!(share.active);
    assert_eq!(share.scope, "transcript");
    assert_eq!(share.view_count, 0);
    assert!(url.starts_with("http://127.0.0.1:8378/share/"));
    let token = url.rsplit('/').next().unwrap();
    assert_eq!(token.len(), 43);
    assert!(token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    assert_eq!(
        share.expires_at.as_deref(),
        Some(ms_to_ts(now + 3_600_000).as_str())
    );

    let (stored_hash, stored_session): (String, String) = db
        .conn()
        .query_row(
            "SELECT token_hash, session_id FROM shares WHERE id = ?1",
            params![share.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored_session, session_id);
    assert_eq!(stored_hash, token_hash_for_test(token));
    assert_eq!(stored_hash.len(), 64);
    assert!(!stored_hash.contains(token));
    let raw_db = std::fs::read(db.data_dir().join("test.sqlite")).unwrap();
    assert!(!raw_db
        .windows(token.len())
        .any(|window| window == token.as_bytes()));

    let listed = list(&db, &session_id, now).unwrap();
    assert_eq!(listed, vec![share.clone()]);
    assert_eq!(resolve(&db, token, now).unwrap().unwrap().id, share.id);
    assert!(resolve(&db, "wrong-token", now).unwrap().is_none());
    assert!(resolve(&db, "../etc/passwd", now).unwrap().is_none());
}

#[test]
fn expiry_revoke_and_view_count_are_enforced() {
    let db = test_db();
    let session_id = session(&db);
    let now = 1_800_000_000_000i64;
    let (share, url) = create(&db, &session_id, "stateTree", Some(60), now).unwrap();
    let token = url.rsplit('/').next().unwrap();

    let first = visit(&db, token, now).unwrap().unwrap();
    assert_eq!(first.view_count, 1);
    let second = visit(&db, token, now + 30_000).unwrap().unwrap();
    assert_eq!(second.view_count, 2);
    assert!(resolve(&db, token, now + 60_000).unwrap().is_none());
    assert!(visit(&db, token, now + 60_000).unwrap().is_none());

    let refreshed = list(&db, &session_id, now + 60_000).unwrap();
    assert!(!refreshed[0].active);
    assert_eq!(refreshed[0].view_count, 2);

    let (permanent, perm_url) = create(&db, &session_id, "artifact", None, now).unwrap();
    let perm_token = perm_url.rsplit('/').next().unwrap();
    assert!(permanent.expires_at.is_none());
    assert!(resolve(&db, perm_token, now + 999_999_999)
        .unwrap()
        .is_some());

    let revoked = revoke(&db, &permanent.id, now + 10_000).unwrap().unwrap();
    assert!(!revoked.active);
    assert!(revoked.revoked_at.is_some());
    assert!(resolve(&db, perm_token, now + 10_000).unwrap().is_none());
    assert!(visit(&db, perm_token, now + 10_000).unwrap().is_none());
    let again = revoke(&db, &permanent.id, now + 20_000).unwrap().unwrap();
    assert_eq!(again.revoked_at, revoked.revoked_at);
    assert!(revoke(&db, "missing", now).unwrap().is_none());

    let listed = list(&db, &session_id, now + 20_000).unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().any(|entry| entry.id == share.id));
    assert!(listed.iter().any(|entry| entry.id == permanent.id));
    let at_creation = list(&db, &session_id, now).unwrap();
    assert!(at_creation.iter().any(|entry| entry.id == share.id));
}

#[test]
fn validation_and_session_cascade_apply() {
    let db = test_db();
    let session_id = session(&db);
    assert!(create(&db, &session_id, "secret", None, 1).is_err());
    assert!(create(&db, &session_id, "transcript", Some(0), 1).is_err());
    assert!(create(&db, &session_id, "transcript", Some(MAX_TTL_SECONDS + 1), 1).is_err());
    assert!(create(&db, "missing", "transcript", None, 1).is_err());
    assert!(list(&db, "missing", 1).is_err());

    let (_share, url) = create(&db, &session_id, "transcript", None, 1).unwrap();
    let token = url.rsplit('/').next().unwrap().to_string();
    sessions::delete_session(&db, &session_id).unwrap();
    assert!(resolve(&db, &token, 1).unwrap().is_none());
    let count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM shares", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}
