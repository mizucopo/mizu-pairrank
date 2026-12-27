//! Exercise the app's store and file locks, replacing only the OS keyring.
use super::{
    CredentialKind, CredentialStore, SystemCredentials, SystemVault, bundle, require_api_key,
};
use crate::{images::SearchProvider, rating, storage::PreparedAppData};
#[cfg(not(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd")))]
use keyring::credential::CredentialApi;
use keyring::{Entry, Error};
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
use keyring_core::{self as keyring, api::CredentialApi};
use std::{
    any::Any,
    collections::HashMap,
    sync::{Arc, Barrier, Condvar, Mutex},
    time::Duration,
};

const PRODUCTION: &str = "dev.mizu.mizu-pairrank";
// Windows' per-purpose IDs are current. Use an unrelated synthetic legacy item.
const UNUSED_WINDOWS_ACCOUNT: &str = "unused-old-aggregate";
type ItemId = (String, String);

fn provider(field: &str) -> CredentialKind {
    CredentialKind::ApiKey(match field {
        "provider-a" => SearchProvider::Brave,
        "provider-b" => SearchProvider::Openai,
        _ => panic!("unknown provider"),
    })
}

#[derive(Default)]
struct ReadRace {
    snapshots: Mutex<usize>,
    ready: Condvar,
}

impl ReadRace {
    fn rendezvous(&self) {
        let mut snapshots = self.snapshots.lock().unwrap();
        *snapshots += 1;
        self.ready.notify_all();
        // Without the production lock both writers now have stale snapshots.
        // With it, the first must be able to proceed before the second can read.
        let _wait = self
            .ready
            .wait_timeout_while(snapshots, Duration::from_millis(500), |count| *count < 2)
            .unwrap();
    }
}

#[derive(Default)]
struct Keyring {
    items: HashMap<ItemId, Vec<u8>>,
    legacy_accesses: usize,
    unavailable: bool,
    race: Option<Arc<ReadRace>>,
}

struct FakeEntry {
    state: Arc<Mutex<Keyring>>,
    id: ItemId,
    windows: bool,
}

impl CredentialApi for FakeEntry {
    fn set_password(&self, password: &str) -> keyring::Result<()> {
        if self.windows {
            // The native Windows backend encodes passwords, but not raw session parts.
            self.set_secret(
                &password
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>(),
            )
        } else {
            self.set_secret(password.as_bytes())
        }
    }

    fn get_password(&self) -> keyring::Result<String> {
        let bytes = self.get_secret()?;
        if self.windows {
            let (pairs, remainder) = bytes.as_chunks::<2>();
            assert!(remainder.is_empty());
            let words: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
            Ok(String::from_utf16(&words).unwrap())
        } else {
            Ok(String::from_utf8(bytes).unwrap())
        }
    }

    fn get_secret(&self) -> keyring::Result<Vec<u8>> {
        let (snapshot, race) = {
            let state = self.state.lock().unwrap();
            (state.items.get(&self.id).cloned(), state.race.clone())
        };
        if let Some(race) = race {
            race.rendezvous();
        }
        snapshot.ok_or(Error::NoEntry)
    }

    fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
        if self.windows && secret.len() > 2560 {
            return Err(Error::TooLong("secret".into(), 2560));
        }
        self.state
            .lock()
            .unwrap()
            .items
            .insert(self.id.clone(), secret.to_vec());
        Ok(())
    }

    fn delete_credential(&self) -> keyring::Result<()> {
        self.state
            .lock()
            .unwrap()
            .items
            .remove(&self.id)
            .ok_or(Error::NoEntry)?;
        Ok(())
    }

    #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
    fn get_credential(&self) -> keyring::Result<Option<Arc<keyring::Credential>>> {
        self.get_secret().map(|_| None)
    }

    #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
    fn get_specifiers(&self) -> Option<ItemId> {
        Some(self.id.clone())
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

pub struct CredentialHarness {
    credentials: SystemCredentials,
    state: Arc<Mutex<Keyring>>,
    service: &'static str,
    windows: bool,
    directory: tempfile::TempDir,
}

impl CredentialHarness {
    pub fn new(windows: bool) -> Self {
        Self::start(windows, Keyring::default())
    }

    pub fn new_with_legacy_only(windows: bool, field: &str, value: &str) -> Self {
        let mut state = Keyring::default();
        state.items.insert(
            (
                PRODUCTION.into(),
                Self::legacy_account(windows, field).into(),
            ),
            value.as_bytes().to_vec(),
        );
        Self::start(windows, state)
    }

    fn start(windows: bool, state: Keyring) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let state = Arc::new(Mutex::new(state));
        Self {
            credentials: Self::instance(&directory, PRODUCTION, windows, state.clone()),
            directory,
            state,
            service: PRODUCTION,
            windows,
        }
    }

    fn instance(
        directory: &tempfile::TempDir,
        service: &'static str,
        windows: bool,
        state: Arc<Mutex<Keyring>>,
    ) -> SystemCredentials {
        let app_data = Arc::new(PreparedAppData::open(directory.path().to_owned()).unwrap());
        let mut vault = SystemVault::new(service);
        vault.windows = windows;
        vault.can_confirm_absence = || true;
        vault.open = Arc::new(move |requested_service, account| {
            assert_eq!(requested_service, service);
            let mut keyring = state.lock().unwrap();
            let legacy = if windows {
                account == UNUSED_WINDOWS_ACCOUNT
            } else {
                account != bundle::BUNDLE_ACCOUNT
            };
            if legacy {
                keyring.legacy_accesses += 1;
            } else if keyring.unavailable {
                return Err(Error::NoStorageAccess(Box::new(std::io::Error::other(
                    "store unavailable",
                ))));
            }
            let entry = FakeEntry {
                state: state.clone(),
                id: (service.into(), account.into()),
                windows,
            };
            #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
            let credential = Arc::new(entry);
            #[cfg(not(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd")))]
            let credential = Box::new(entry);
            Ok(Entry::new_with_credential(credential))
        });
        let credentials = SystemCredentials::new(app_data.clone(), vault);
        #[cfg(unix)]
        assert!(credentials.shared_lock_data.set(app_data).is_ok());
        credentials
    }

    pub(crate) fn reopen(&self) -> SystemCredentials {
        Self::instance(
            &self.directory,
            self.service,
            self.windows,
            self.state.clone(),
        )
    }

    pub fn restart(&mut self) {
        self.credentials = self.reopen();
    }

    pub fn select_scope(&mut self, scope: &str) {
        self.service = match scope {
            "production" => PRODUCTION,
            "development" => "dev.mizu.mizu-pairrank.dev",
            "other-app" => "dev.mizu.other-app",
            _ => panic!("unknown scope"),
        };
        self.restart();
    }

    pub fn set(&self, field: &str, value: Option<&str>) -> Result<(), String> {
        self.credentials
            .set(provider(field), value.unwrap_or_default())
    }

    pub fn get(&self, field: &str) -> Result<Option<String>, String> {
        self.credentials.get(provider(field))
    }

    pub fn race_new_version_updates(&mut self) -> Result<(), String> {
        if !self.windows {
            self.state.lock().unwrap().race = Some(Arc::new(ReadRace::default()));
        }
        let first = self.reopen();
        let second = self.reopen();
        let start = Barrier::new(2);
        let (a, b) = std::thread::scope(|threads| {
            let a = threads.spawn(|| {
                start.wait();
                first.set(provider("provider-a"), "new-a")
            });
            let b = threads.spawn(|| {
                start.wait();
                second.set(provider("provider-b"), "new-b")
            });
            (a.join().unwrap(), b.join().unwrap())
        });
        self.state.lock().unwrap().race = None;
        a.and(b)
    }

    pub fn item_count(&self) -> usize {
        self.state.lock().unwrap().items.len()
    }

    fn legacy_account(windows: bool, field: &str) -> &'static str {
        if windows {
            UNUSED_WINDOWS_ACCOUNT
        } else {
            match field {
                "provider-a" => "brave-image-search",
                "provider-b" => "openai-image-search",
                "session" => "chatgpt-image-search-session",
                _ => panic!("unknown legacy field"),
            }
        }
    }

    fn legacy_id(&self, field: &str) -> ItemId {
        (
            self.service.into(),
            Self::legacy_account(self.windows, field).into(),
        )
    }

    pub fn legacy_only_value(&self, field: &str) -> Option<String> {
        let state = self.state.lock().unwrap();
        String::from_utf8(state.items.get(&self.legacy_id(field))?.clone()).ok()
    }

    pub fn legacy_accesses(&self) -> usize {
        self.state.lock().unwrap().legacy_accesses
    }

    pub fn resolve_for_operation(&self, field: &str, fallback: &str) -> Result<String, String> {
        self.state
            .lock()
            .unwrap()
            .items
            .insert(self.legacy_id(field), fallback.as_bytes().to_vec());
        require_api_key(self.get(field))
    }

    pub fn fallback_uses(&self) -> usize {
        self.legacy_accesses()
    }

    pub fn run_local_operation(&self) -> Result<(), String> {
        rating::update_pair(
            rating::Rating::default(),
            rating::Rating::default(),
            rating::Preference::AWeak,
        )
        .map(|_| ())
    }

    pub fn set_unavailable(&self, unavailable: bool) {
        self.state.lock().unwrap().unavailable = unavailable;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use CredentialKind::{ApiKey, ChatGptHost, ChatGptSession, OpenAiSettings, SearchVerification};

    fn credentials(session: &str) -> [(CredentialKind, &str); 8] {
        [
            (ApiKey(SearchProvider::Brave), "brave"),
            (ApiKey(SearchProvider::Openai), "openai"),
            (OpenAiSettings, "model-settings"),
            (CredentialKind::OpenAiCatalogs, "catalogs"),
            (ChatGptHost, "host"),
            (ChatGptSession, session),
            (SearchVerification(SearchProvider::Brave), "brave-check"),
            (SearchVerification(SearchProvider::Openai), "openai-check"),
        ]
    }

    #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
    #[test]
    fn secret_service_updates_the_existing_keyring_3_bundle_in_place() {
        use super::super::system_vault::secret_service_entry;

        struct SecretService(Arc<Mutex<Keyring>>);
        impl keyring::api::CredentialStoreApi for SecretService {
            fn build(
                &self,
                service: &str,
                user: &str,
                modifiers: Option<&HashMap<&str, &str>>,
            ) -> keyring::Result<Entry> {
                assert_eq!(modifiers, Some(&HashMap::from([("target", "default")])));
                Ok(Entry::new_with_credential(Arc::new(FakeEntry {
                    state: self.0.clone(),
                    id: (service.into(), user.into()),
                    windows: false,
                })))
            }

            fn vendor(&self) -> String {
                "test".into()
            }
            fn id(&self) -> String {
                "test".into()
            }
            fn as_any(&self) -> &dyn Any {
                self
            }
        }

        let state = Arc::new(Mutex::new(Keyring::default()));
        let id = (PRODUCTION.into(), "credentials-v1".into());
        state.lock().unwrap().items.insert(
            id.clone(),
            br#"{"version":1,"values":{"brave-image-search":"dummy-a","openai-image-search":"dummy-b"}}"#.to_vec(),
        );
        let open = || {
            let store = SecretService(state.clone());
            let mut vault = SystemVault::new(PRODUCTION);
            vault.open = Arc::new(move |service, user| secret_service_entry(&store, service, user));
            vault.can_confirm_absence = || true;
            vault
        };
        let vault = open();
        assert_eq!(
            bundle::get(&vault, "brave-image-search")
                .unwrap()
                .as_deref(),
            Some("dummy-a")
        );
        bundle::set(&vault, "brave-image-search", "updated").unwrap();
        let reopened = open();
        assert_eq!(
            bundle::get(&reopened, "brave-image-search")
                .unwrap()
                .as_deref(),
            Some("updated")
        );
        assert_eq!(
            bundle::get(&reopened, "openai-image-search")
                .unwrap()
                .as_deref(),
            Some("dummy-b")
        );
        assert_eq!(state.lock().unwrap().items.len(), 1);
        bundle::set(&reopened, "brave-image-search", "").unwrap();
        assert!(state.lock().unwrap().items.contains_key(&id));
        bundle::set(&reopened, "openai-image-search", "").unwrap();
        assert!(state.lock().unwrap().items.is_empty());
    }

    #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
    #[test]
    fn empty_search_without_a_usable_default_collection_is_an_error() {
        use bundle::Store;
        let mut vault = SystemVault::new(PRODUCTION);
        vault.open = Arc::new(|service, user| {
            Ok(Entry::new_with_credential(Arc::new(FakeEntry {
                state: Arc::default(),
                id: (service.into(), user.into()),
                windows: false,
            })))
        });
        vault.can_confirm_absence = || false;
        assert!(vault.read(bundle::BUNDLE_ACCOUNT).is_err());
        assert!(vault.remove(bundle::BUNDLE_ACCOUNT).is_err());
        vault.can_confirm_absence = || true;
        assert_eq!(vault.read(bundle::BUNDLE_ACCOUNT).unwrap(), None);
        vault.remove(bundle::BUNDLE_ACCOUNT).unwrap();
    }

    #[test]
    fn changing_identifier_keeps_previous_credentials_and_checks_separate() {
        assert_eq!(crate::configured_identifier(), PRODUCTION);
        for windows in [false, true] {
            let mut store = CredentialHarness::new(windows);
            let previous = CredentialHarness::instance(
                &store.directory,
                crate::PREVIOUS_IDENTIFIER,
                windows,
                store.state.clone(),
            );
            let session = "s".repeat(128 * 1024);
            for (kind, value) in credentials(&session) {
                previous.set(kind, value).unwrap();
            }
            let before = store.state.lock().unwrap().items.clone();
            for (kind, _) in credentials(&session) {
                assert!(store.credentials.get(kind).unwrap().is_none());
                store.credentials.set(kind, "new").unwrap();
            }
            store.restart();
            for (kind, _) in credentials(&session) {
                assert_eq!(store.credentials.get(kind).unwrap().as_deref(), Some("new"));
                store.credentials.set(kind, "").unwrap();
            }
            assert!(store.state.lock().unwrap().items == before);
        }
    }

    #[test]
    fn all_purposes_restore_in_one_scope_and_only_current_items_disappear() {
        let session = "s".repeat(128 * 1024);
        let values = credentials(&session);
        for windows in [false, true] {
            let mut store =
                CredentialHarness::new_with_legacy_only(windows, "provider-a", "old-key");
            for (kind, value) in values {
                assert!(store.credentials.get(kind).unwrap().is_none());
                store.credentials.set(kind, value).unwrap();
            }
            // Six normal passwords, two manifests and 53 raw parts on Windows.
            let current = if windows { 6 + 2 + 53 } else { 1 };
            assert_eq!(store.item_count(), current + 1);
            {
                let state = store.state.lock().unwrap();
                assert!(state.items.keys().all(|(service, _)| service == PRODUCTION));
                if windows {
                    for account in bundle::ACCOUNTS {
                        assert!(
                            state
                                .items
                                .contains_key(&(PRODUCTION.into(), account.into()))
                        );
                    }
                } else {
                    assert!(
                        state
                            .items
                            .contains_key(&(PRODUCTION.into(), "credentials-v1".into()))
                    );
                }
            }
            store.select_scope("development");
            for (kind, _) in values {
                assert!(store.credentials.get(kind).unwrap().is_none());
            }
            store
                .credentials
                .set(ChatGptSession, "dev-session")
                .unwrap();
            store.select_scope("production");
            assert!(store.credentials.get(ChatGptSession).unwrap().as_ref() == Some(&session));
            store.credentials.set(ChatGptSession, &session).unwrap();
            store.restart();
            for (kind, value) in values {
                assert!(store.credentials.get(kind).unwrap().as_deref() == Some(value));
                store.credentials.set(kind, "").unwrap();
                assert!(store.credentials.get(kind).unwrap().is_none());
            }
            store.restart();
            for (kind, _) in values {
                assert!(store.credentials.get(kind).unwrap().is_none());
            }
            assert_eq!(store.legacy_accesses(), 0);
            assert_eq!(
                store.legacy_only_value("provider-a").as_deref(),
                Some("old-key")
            );
            store.select_scope("development");
            assert_eq!(
                store.credentials.get(ChatGptSession).unwrap().as_deref(),
                Some("dev-session")
            );
            store.credentials.set(ChatGptSession, "").unwrap();
            assert_eq!(store.item_count(), 1);
        }
    }
}
