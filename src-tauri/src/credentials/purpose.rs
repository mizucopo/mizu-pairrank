//! Purpose-specific storage shared by the Windows backend and fake-store tests.

pub(super) trait Store {
    fn read(&self, account: &str) -> Result<Option<String>, String>;
    fn write(&self, account: &str, value: &str) -> Result<(), String>;
    fn remove(&self, account: &str) -> Result<(), String>;
}

pub(super) fn get(store: &impl Store, account: &str) -> Result<Option<String>, String> {
    store.read(account)
}

pub(super) fn set(store: &impl Store, account: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        store.remove(account)
    } else {
        store.write(account, value)
    }
}
