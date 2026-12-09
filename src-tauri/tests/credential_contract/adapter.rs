// Production credential and rating implementations with an isolated fake OS store.
use super::Platform;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, Barrier, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

#[path = "../../src/credentials/bundle.rs"]
mod bundle;
#[path = "../../src/credentials/purpose.rs"]
mod purpose;
#[allow(dead_code)]
#[path = "../../src/rating.rs"]
mod rating;
#[path = "../../src/credentials/resolve.rs"]
mod resolve;

fn purpose_account(field: &str) -> &'static str {
    match field {
        "provider-a" => "brave-image-search",
        "provider-b" => "ollama-web-search",
        _ => panic!("unknown purpose"),
    }
}
fn old_account(platform: Platform, field: &str) -> String {
    if platform == Platform::Windows {
        // A synthetic, unrelated old aggregate: the real Windows per-purpose
        // IDs are current and are tested through purpose_account above.
        format!("unused-old-aggregate-{field}")
    } else {
        purpose_account(field).to_owned()
    }
}

#[derive(Default)]
struct State {
    records: BTreeMap<(String, String), String>,
    legacy: BTreeSet<(String, String)>,
    legacy_accesses: usize,
    unavailable: bool,
}
#[derive(Clone)]
struct FakeStore {
    state: Arc<Mutex<State>>,
    gate: Arc<tempfile::TempDir>,
    race: Arc<AtomicBool>,
    exclusive: Arc<AtomicBool>,
    read_barrier: Arc<Barrier>,
    scope: String,
    platform: Platform,
}
impl FakeStore {
    fn new(platform: Platform) -> Self {
        Self {
            state: Arc::new(Mutex::new(State::default())),
            gate: Arc::new(tempfile::tempdir().unwrap()),
            race: Arc::new(AtomicBool::new(false)),
            exclusive: Arc::new(AtomicBool::new(false)),
            read_barrier: Arc::new(Barrier::new(2)),
            scope: "production".into(),
            platform,
        }
    }
    fn read(&self, account: &str) -> Result<Option<String>, String> {
        let mut state = self.state.lock().unwrap();
        let key = (self.scope.clone(), account.to_owned());
        if state.legacy.contains(&key) {
            state.legacy_accesses += 1;
        }
        if state.unavailable {
            return Err("unavailable".into());
        }
        let snapshot = state.records.get(&key).cloned();
        drop(state);
        // Without an exclusive lock both readers observe their old snapshots
        // before either write; an acquired lock must never wait here.
        if self.platform != Platform::Windows
            && self.race.load(Ordering::SeqCst)
            && !self.exclusive.load(Ordering::SeqCst)
        {
            self.read_barrier.wait();
        }
        Ok(snapshot)
    }
    fn lock(&self) -> FakeGuard {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.gate.path().join("credentials.lock"))
            .unwrap();
        file.lock().unwrap();
        self.exclusive.store(true, Ordering::SeqCst);
        FakeGuard {
            file,
            exclusive: self.exclusive.clone(),
        }
    }
    fn write(&self, account: &str, value: &str) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        let key = (self.scope.clone(), account.to_owned());
        if state.legacy.contains(&key) {
            state.legacy_accesses += 1;
        }
        if state.unavailable || (self.platform == Platform::Windows && value.len() > 2560) {
            return Err("unavailable or too large".into());
        }
        state.records.insert(key, value.to_owned());
        Ok(())
    }
    fn remove(&self, account: &str) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        let key = (self.scope.clone(), account.to_owned());
        if state.legacy.contains(&key) {
            state.legacy_accesses += 1;
        }
        if state.unavailable {
            return Err("unavailable".into());
        }
        state.records.remove(&key);
        Ok(())
    }
}
struct FakeGuard {
    file: std::fs::File,
    exclusive: Arc<AtomicBool>,
}
impl Drop for FakeGuard {
    fn drop(&mut self) {
        self.exclusive.store(false, Ordering::SeqCst);
        self.file.unlock().unwrap();
    }
}

impl bundle::Store for FakeStore {
    fn read(&self, account: &str) -> Result<Option<String>, String> {
        self.read(account)
    }
    fn write(&self, account: &str, value: &str) -> Result<(), String> {
        self.write(account, value)
    }
    fn remove(&self, account: &str) -> Result<(), String> {
        self.remove(account)
    }
}
impl purpose::Store for FakeStore {
    fn read(&self, account: &str) -> Result<Option<String>, String> {
        self.read(account)
    }
    fn write(&self, account: &str, value: &str) -> Result<(), String> {
        self.write(account, value)
    }
    fn remove(&self, account: &str) -> Result<(), String> {
        self.remove(account)
    }
}

pub struct Harness {
    store: FakeStore,
    engine: bundle::Engine<FakeStore>,
    // Pairrank's provider selection and busy/view flags live only in the UI;
    // they never invoke a credential write (src/main.ts:250-265, view.ts:137).
    selected: &'static str,
    settings_visible: bool,
    busy: bool,
}
impl Harness {
    fn from_seeded(store: FakeStore) -> Self {
        // This is the same constructor used by SystemCredentials before any
        // credential read. The fake is seeded before constructing the engine.
        let engine = bundle::Engine::new(store.clone());
        Self {
            store,
            engine,
            selected: "provider-a",
            settings_visible: true,
            busy: false,
        }
    }
    pub fn new(platform: Platform) -> Self {
        Self::from_seeded(FakeStore::new(platform))
    }
    pub fn new_with_legacy_only(platform: Platform, field: &str, value: &str) -> Self {
        let store = FakeStore::new(platform);
        let key = (store.scope.clone(), old_account(platform, field));
        {
            let mut state = store.state.lock().unwrap();
            state.legacy.insert(key.clone());
            state.records.insert(key, value.to_owned());
        }
        Self::from_seeded(store)
    }
    pub fn set(&mut self, field: &str, value: Option<&str>) -> Result<(), ()> {
        let _guard = self.store.lock();
        if self.store.platform == Platform::Windows {
            purpose::set(&self.store, purpose_account(field), value.unwrap_or("")).map_err(|_| ())
        } else {
            self.engine
                .set(purpose_account(field), value.unwrap_or(""))
                .map_err(|_| ())
        }
    }
    pub fn get(&self, field: &str) -> Result<Option<String>, ()> {
        let _guard = self.store.lock();
        if self.store.platform == Platform::Windows {
            purpose::get(&self.store, purpose_account(field)).map_err(|_| ())
        } else {
            self.engine.get(purpose_account(field)).map_err(|_| ())
        }
    }
    pub fn race_new_version_updates(&mut self) -> Result<(), ()> {
        self.store.race.store(true, Ordering::SeqCst);
        let a = self.store.clone();
        let b = self.store.clone();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let first = Arc::clone(&barrier);
        let second = Arc::clone(&barrier);
        let one = std::thread::spawn(move || {
            let engine = bundle::Engine::new(a.clone());
            first.wait();
            let _guard = a.lock();
            if a.platform == Platform::Windows {
                purpose::set(&a, purpose_account("provider-a"), "new-a")
            } else {
                engine.set(purpose_account("provider-a"), "new-a")
            }
        });
        let two = std::thread::spawn(move || {
            let engine = bundle::Engine::new(b.clone());
            second.wait();
            let _guard = b.lock();
            if b.platform == Platform::Windows {
                purpose::set(&b, purpose_account("provider-b"), "new-b")
            } else {
                engine.set(purpose_account("provider-b"), "new-b")
            }
        });
        one.join().map_err(|_| ())?.map_err(|_| ())?;
        let result = two.join().map_err(|_| ())?.map_err(|_| ());
        self.store.race.store(false, Ordering::SeqCst);
        result
    }
    pub fn select_scope(&mut self, scope: &str) {
        self.store.scope = scope.to_owned();
        self.engine = bundle::Engine::new(self.store.clone());
    }
    pub fn restart(&mut self) {
        self.engine = bundle::Engine::new(self.store.clone());
    }
    pub fn item_count(&self) -> usize {
        self.store.state.lock().unwrap().records.len()
    }
    pub fn legacy_only_value(&self, field: &str) -> Option<String> {
        self.store
            .state
            .lock()
            .unwrap()
            .records
            .get(&(
                self.store.scope.clone(),
                old_account(self.store.platform, field),
            ))
            .cloned()
    }
    pub fn legacy_accesses(&self) -> usize {
        self.store.state.lock().unwrap().legacy_accesses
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
    pub fn resolve_for_operation(&mut self, field: &str, _fallback: &str) -> Result<String, ()> {
        // Production Brave/Ollama search uses this same resolver; it has no
        // environment or fallback input and propagates store failures.
        resolve::require_api_key(self.get(field).map_err(|_| "unavailable".to_owned()))
            .map_err(|_| ())
    }
    pub fn fallback_uses(&self) -> usize {
        0
    }
    pub fn run_local_operation(&self) -> Result<(), ()> {
        rating::update_pair(
            rating::Rating::default(),
            rating::Rating::default(),
            rating::Preference::AWeak,
        )
        .map(|_| ())
        .map_err(|_| ())
    }
    pub fn set_unavailable(&mut self, unavailable: bool) {
        self.store.state.lock().unwrap().unavailable = unavailable;
    }
}
