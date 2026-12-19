//! A single OS-store item for current macOS/Linux credentials. No legacy IDs are accessed.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) const BUNDLE_ACCOUNT: &str = "credentials-v1";

pub(super) const ACCOUNTS: [&str; 8] = [
    "brave-image-search",
    "openai-image-search",
    "openai-image-search-settings",
    "openai-image-search-catalogs",
    "chatgpt-image-search-host",
    "chatgpt-image-search-session",
    "brave-search-verification",
    "openai-search-verification",
];

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    version: u8,
    values: BTreeMap<String, String>,
}

pub(super) trait Store {
    fn read(&self, account: &str) -> Result<Option<String>, String>;
    fn write(&self, account: &str, value: &str) -> Result<(), String>;
    fn remove(&self, account: &str) -> Result<(), String>;
}

fn invalid() -> String {
    "保存された資格情報の形式が不正です。既存の値は保持されています。".into()
}

fn decode(value: Option<String>) -> Result<Bundle, String> {
    let Some(value) = value else {
        return Ok(Bundle {
            version: 1,
            values: BTreeMap::new(),
        });
    };
    let bundle: Bundle = serde_json::from_str(&value).map_err(|_| invalid())?;
    if bundle.version != 1
        || bundle
            .values
            .iter()
            // Retain retired records in-place without allowing any direct access.
            .any(|(key, value)| {
                value.is_empty()
                    || (!ACCOUNTS.contains(&key.as_str())
                        && !matches!(
                            key.as_str(),
                            "ollama-web-search" | "ollama-search-verification"
                        ))
            })
    {
        return Err(invalid());
    }
    Ok(bundle)
}

/// Call under the shared OS-user credential lock.
pub(super) fn get(store: &impl Store, account: &str) -> Result<Option<String>, String> {
    if !ACCOUNTS.contains(&account) {
        return Err(invalid());
    }
    Ok(decode(store.read(BUNDLE_ACCOUNT)?)?.values.remove(account))
}

/// Updating one purpose keeps all other values; empty bundles are removed.
pub(super) fn set(store: &impl Store, account: &str, value: &str) -> Result<(), String> {
    if !ACCOUNTS.contains(&account) {
        return Err(invalid());
    }
    let mut bundle = decode(store.read(BUNDLE_ACCOUNT)?)?;
    if value.is_empty() {
        bundle.values.remove(account);
    } else {
        bundle.values.insert(account.to_owned(), value.to_owned());
    }
    if bundle.values.is_empty() {
        store.remove(BUNDLE_ACCOUNT)?;
        if store.read(BUNDLE_ACCOUNT)?.is_some() {
            return Err("資格情報の削除を確認できませんでした。再試行してください。".into());
        }
    } else {
        let record = serde_json::to_string(&bundle).map_err(|_| invalid())?;
        store.write(BUNDLE_ACCOUNT, &record)?;
        if decode(store.read(BUNDLE_ACCOUNT)?)?.values != bundle.values {
            return Err("資格情報の保存を確認できませんでした。再試行してください。".into());
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct State {
        records: BTreeMap<String, String>,
        legacy_accesses: usize,
        unavailable: bool,
        fail_write: bool,
    }
    #[derive(Default)]
    pub(crate) struct Fake {
        state: Mutex<State>,
        lock: Mutex<()>,
    }
    impl Store for &Fake {
        fn read(&self, account: &str) -> Result<Option<String>, String> {
            let mut state = self.state.lock().unwrap();
            if account != BUNDLE_ACCOUNT {
                state.legacy_accesses += 1;
            }
            if state.unavailable {
                return Err("unavailable".into());
            }
            Ok(state.records.get(account).cloned())
        }
        fn write(&self, account: &str, value: &str) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if account != BUNDLE_ACCOUNT {
                state.legacy_accesses += 1;
            }
            if state.unavailable || state.fail_write {
                return Err("write failure".into());
            }
            state.records.insert(account.to_owned(), value.to_owned());
            Ok(())
        }
        fn remove(&self, account: &str) -> Result<(), String> {
            let mut state = self.state.lock().unwrap();
            if account != BUNDLE_ACCOUNT {
                state.legacy_accesses += 1;
            }
            if state.unavailable {
                return Err("unavailable".into());
            }
            state.records.remove(account);
            Ok(())
        }
    }
    impl Fake {
        pub(crate) fn seed(&self, account: &str, value: &str) {
            self.state
                .lock()
                .unwrap()
                .records
                .insert(account.into(), value.into());
        }
        pub(crate) fn legacy_accesses(&self) -> usize {
            self.state.lock().unwrap().legacy_accesses
        }
        pub(crate) fn legacy_value(&self, account: &str) -> Option<String> {
            self.state.lock().unwrap().records.get(account).cloned()
        }
        pub(crate) fn item_count(&self) -> usize {
            self.state.lock().unwrap().records.len()
        }
        pub(crate) fn locked_get(&self, account: &str) -> Result<Option<String>, String> {
            let _guard = self.lock.lock().unwrap();
            get(&self, account)
        }
        pub(crate) fn locked_set(&self, account: &str, value: &str) -> Result<(), String> {
            let _guard = self.lock.lock().unwrap();
            set(&self, account, value)
        }
    }
    #[test]
    fn legacy_only_values_are_never_read_or_changed() {
        let fake = Fake::default();
        fake.seed(ACCOUNTS[0], "old-value");
        assert_eq!(fake.locked_get(ACCOUNTS[0]).unwrap(), None);
        fake.locked_set(ACCOUNTS[0], "new-value").unwrap();
        fake.locked_set(ACCOUNTS[0], "").unwrap();
        assert_eq!(fake.locked_get(ACCOUNTS[0]).unwrap(), None);
        assert_eq!(fake.item_count(), 1);
        assert_eq!(fake.legacy_value(ACCOUNTS[0]).as_deref(), Some("old-value"));
        assert_eq!(fake.legacy_accesses(), 0);
    }
    #[test]
    fn large_session_and_individual_purposes_round_trip() {
        let fake = Fake::default();
        let session = "x".repeat(128 * 1024);
        fake.locked_set(ACCOUNTS[0], "dummy-a").unwrap();
        fake.locked_set(ACCOUNTS[5], &session).unwrap();
        fake.locked_set(ACCOUNTS[0], "dummy-b").unwrap();
        assert_eq!(
            fake.locked_get(ACCOUNTS[5]).unwrap().as_deref(),
            Some(session.as_str())
        );
        fake.locked_set(ACCOUNTS[0], "").unwrap();
        assert_eq!(
            fake.locked_get(ACCOUNTS[5]).unwrap().as_deref(),
            Some(session.as_str())
        );
    }
    #[test]
    fn failed_write_and_unavailable_store_preserve_existing_values() {
        let fake = Fake::default();
        fake.locked_set(ACCOUNTS[0], "old").unwrap();
        fake.state.lock().unwrap().fail_write = true;
        assert!(fake.locked_set(ACCOUNTS[0], "new").is_err());
        fake.state.lock().unwrap().fail_write = false;
        fake.state.lock().unwrap().unavailable = true;
        assert!(fake.locked_get(ACCOUNTS[0]).is_err());
        assert!(fake.locked_set(ACCOUNTS[0], "").is_err());
        fake.state.lock().unwrap().unavailable = false;
        assert_eq!(
            fake.locked_get(ACCOUNTS[0]).unwrap().as_deref(),
            Some("old")
        );
    }
    #[test]
    fn retired_values_survive_updates_but_are_not_accessible() {
        let fake = Fake::default();
        fake.seed(BUNDLE_ACCOUNT, r#"{"version":1,"values":{"ollama-web-search":"unused","ollama-search-verification":"old","brave-image-search":"active"}}"#);
        assert_eq!(
            fake.locked_get("brave-image-search").unwrap().as_deref(),
            Some("active")
        );
        assert!(fake.locked_get("ollama-web-search").is_err());
        assert!(fake.locked_set("ollama-web-search", "").is_err());
        fake.locked_set("brave-image-search", "").unwrap();
        let remaining = decode(fake.legacy_value(BUNDLE_ACCOUNT)).unwrap().values;
        assert_eq!(remaining["ollama-web-search"], "unused");
        assert_eq!(remaining["ollama-search-verification"], "old");
    }
    #[test]
    fn invalid_bundle_never_gets_overwritten() {
        let fake = Fake::default();
        fake.state
            .lock()
            .unwrap()
            .records
            .insert(BUNDLE_ACCOUNT.into(), "invalid".into());
        assert!(fake.locked_set(ACCOUNTS[0], "new").is_err());
        assert_eq!(
            fake.state
                .lock()
                .unwrap()
                .records
                .get(BUNDLE_ACCOUNT)
                .map(String::as_str),
            Some("invalid")
        );
    }
    #[test]
    fn independent_updates_under_shared_lock_preserve_both_values() {
        let fake = Arc::new(Fake::default());
        let a = fake.clone();
        let b = fake.clone();
        let one = std::thread::spawn(move || a.locked_set(ACCOUNTS[0], "new-a"));
        let two = std::thread::spawn(move || b.locked_set(ACCOUNTS[1], "new-b"));
        one.join().unwrap().unwrap();
        two.join().unwrap().unwrap();
        assert_eq!(
            fake.locked_get(ACCOUNTS[0]).unwrap().as_deref(),
            Some("new-a")
        );
        assert_eq!(
            fake.locked_get(ACCOUNTS[1]).unwrap().as_deref(),
            Some("new-b")
        );
    }
}
