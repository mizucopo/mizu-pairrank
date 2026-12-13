use super::Platform;
use mizu_pairrank_lib::CredentialHarness;
use std::ops::{Deref, DerefMut};

pub struct Harness {
    store: CredentialHarness,
    selected: &'static str,
    settings_visible: bool,
    busy: bool,
}

impl Harness {
    fn from_store(store: CredentialHarness) -> Self {
        Self {
            store,
            selected: "provider-a",
            settings_visible: true,
            busy: false,
        }
    }

    pub fn new(platform: Platform) -> Self {
        Self::from_store(CredentialHarness::new(platform == Platform::Windows))
    }

    pub fn new_with_legacy_only(platform: Platform, field: &str, value: &str) -> Self {
        Self::from_store(CredentialHarness::new_with_legacy_only(
            platform == Platform::Windows,
            field,
            value,
        ))
    }

    // There are no per-provider hide/disable operations in the native app.
    // Navigating away hides settings; global busy disables controls; both are
    // presentation state only. Selecting another provider is likewise UI-only.
    pub fn set_visible(&mut self, _field: &str, visible: bool) {
        self.settings_visible = visible;
    }
    pub fn set_enabled(&mut self, _field: &str, enabled: bool) {
        self.busy = !enabled;
    }
    pub fn set_selected(&mut self, field: &str, selected: bool) {
        self.selected = if selected {
            if field == "provider-a" {
                "provider-a"
            } else {
                "provider-b"
            }
        } else if field == "provider-a" {
            "provider-b"
        } else {
            "provider-a"
        };
    }
}

impl Deref for Harness {
    type Target = CredentialHarness;
    fn deref(&self) -> &Self::Target {
        &self.store
    }
}

impl DerefMut for Harness {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.store
    }
}

#[test]
fn windows_password_limit_counts_utf16_bytes_and_preserves_the_prior_key() {
    let mut store = Harness::new(Platform::Windows);
    let key = "あ".repeat(1280);
    store.set("provider-a", Some(&key)).unwrap();
    assert!(store.set("provider-a", Some(&"a".repeat(1281))).is_err());
    store.restart();
    assert_eq!(store.get("provider-a").unwrap(), Some(key));
    assert_eq!(store.item_count(), 1);
}
