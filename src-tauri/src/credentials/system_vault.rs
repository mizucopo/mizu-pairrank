//! Every OS entry, including Windows session parts, uses the app's Tauri identifier.
use super::{
    bundle::{self, Store},
    session_chunks::ChunkStore,
};
use keyring::Entry;
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
use keyring_core as keyring;
use std::sync::Arc;

type OpenEntry = dyn Fn(&str, &str) -> keyring::Result<Entry> + Send + Sync;

pub(crate) struct SystemVault {
    service: String,
    pub(super) windows: bool,
    pub(super) open: Arc<OpenEntry>,
    pub(super) can_confirm_absence: fn() -> bool,
}

// An empty service-wide search alone doesn't prove there's a usable default collection.
#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
fn default_collection_available() -> bool {
    use secret_service::{EncryptionType, blocking::SecretService};

    matches!(
        SecretService::connect(EncryptionType::Dh)
            .and_then(|service| service.get_default_collection()?.is_locked()),
        Ok(false)
    )
}

#[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
pub(super) fn secret_service_entry(
    store: &dyn keyring::api::CredentialStoreApi,
    service: &str,
    account: &str,
) -> keyring::Result<Entry> {
    // keyring 3 included this attribute in searches. Omitting it matches other targets too.
    let modifiers = std::collections::HashMap::from([("target", "default")]);
    store.build(service, account, Some(&modifiers))
}

impl SystemVault {
    pub(crate) fn new(service: &str) -> Self {
        #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
        let open: Arc<OpenEntry> = Arc::new(|service, account| {
            // Connect on demand so the service can recover between operations.
            let store = zbus_secret_service_keyring_store::Store::new()?;
            secret_service_entry(store.as_ref(), service, account)
        });
        #[cfg(not(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd")))]
        let open = Arc::new(Entry::new);
        Self {
            service: service.to_owned(),
            windows: cfg!(windows),
            open,
            #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd"))]
            can_confirm_absence: default_collection_available,
            #[cfg(not(any(target_os = "linux", target_os = "freebsd", target_os = "openbsd")))]
            can_confirm_absence: || true,
        }
    }

    fn entry(&self, account: &str) -> Result<Entry, String> {
        if self.service.is_empty() || (!self.windows && account != bundle::BUNDLE_ACCOUNT) {
            return Err("資格情報の保存先が不正です。".into());
        }
        (self.open)(&self.service, account)
            .map_err(|_| "OSの資格情報ストアを開けませんでした。".to_owned())
    }
}

impl Store for SystemVault {
    fn read(&self, account: &str) -> Result<Option<String>, String> {
        match self.entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) if (self.can_confirm_absence)() => Ok(None),
            Err(_) => Err("OSの資格情報ストアから資格情報を取得できませんでした。".to_owned()),
        }
    }

    fn write(&self, account: &str, value: &str) -> Result<(), String> {
        self.entry(account)?
            .set_password(value)
            .map_err(|_| "資格情報をOSの資格情報ストアに保存できませんでした。".to_owned())
    }

    fn remove(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) if (self.can_confirm_absence)() => Ok(()),
            Err(_) => Err("資格情報を削除できませんでした。".to_owned()),
        }
    }
}

impl ChunkStore for SystemVault {
    fn get(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
        match self.entry(account)?.get_secret() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => {
                Err("OSの資格情報ストアからChatGPT資格情報を取得できませんでした。".to_owned())
            }
        }
    }
    fn set(&self, account: &str, secret: &[u8]) -> Result<(), String> {
        self.entry(account)?
            .set_secret(secret)
            .map_err(|_| "ChatGPT資格情報をOSの資格情報ストアに保存できませんでした。".to_owned())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => {
                Err("OSの資格情報ストアからChatGPT資格情報を削除できませんでした。".to_owned())
            }
        }
    }
}
