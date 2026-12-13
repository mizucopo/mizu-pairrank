//! Every OS entry, including Windows session parts, uses the app's Tauri identifier.
use super::{
    bundle::{self, Store},
    session_chunks::ChunkStore,
};
use keyring::Entry;
use std::sync::Arc;

type OpenEntry = dyn Fn(&str, &str) -> keyring::Result<Entry> + Send + Sync;

pub(crate) struct SystemVault {
    service: String,
    pub(super) windows: bool,
    pub(super) open: Arc<OpenEntry>,
}

impl SystemVault {
    pub(crate) fn new(service: &str) -> Self {
        Self {
            service: service.to_owned(),
            windows: cfg!(windows),
            open: Arc::new(Entry::new),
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
            Err(keyring::Error::NoEntry) => Ok(None),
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
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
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
