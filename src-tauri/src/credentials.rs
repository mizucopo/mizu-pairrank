use crate::images::SearchProvider;
#[cfg(unix)]
use std::sync::OnceLock;
use std::{fs::File, sync::Arc};

mod bundle;
#[cfg(feature = "credential-contract-test")]
pub(crate) mod contract;
use bundle::Store;
mod resolve;
pub(crate) use resolve::require_api_key;
mod session_chunks;
mod system_vault;
pub(crate) use system_vault::SystemVault;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum CredentialKind {
    ApiKey(SearchProvider),
    SearchVerification(SearchProvider),
    OpenAiSettings,
    OpenAiCatalogs,
    ChatGptHost,
    ChatGptSession,
}

/// Keys never leave the native layer or get persisted in the application database.
pub(crate) trait CredentialStore: Send + Sync {
    fn get(&self, kind: CredentialKind) -> Result<Option<String>, String>;
    fn set(&self, kind: CredentialKind, key: &str) -> Result<(), String>;
    // In-memory test stores need no process lock. The production store always supplies one.
    fn lock_session(&self) -> Result<CredentialSessionLock, String> {
        Ok(CredentialSessionLock { files: Vec::new() })
    }
    fn lock_search(&self, _provider: SearchProvider) -> Result<CredentialSessionLock, String> {
        Ok(CredentialSessionLock { files: Vec::new() })
    }
}

pub(crate) struct CredentialSessionLock {
    files: Vec<File>,
}

impl CredentialSessionLock {
    pub(crate) fn acquire(file: File) -> Result<Self, String> {
        file.lock()
            .map_err(|_| "ChatGPT接続を他のアプリプロセスと同期できませんでした。".to_owned())?;
        Ok(Self { files: vec![file] })
    }
}

impl Drop for CredentialSessionLock {
    fn drop(&mut self) {
        for file in self.files.iter().rev() {
            let _ = file.unlock();
        }
    }
}

pub(crate) struct SystemCredentials {
    app_data: Arc<crate::storage::PreparedAppData>,
    #[cfg(unix)]
    shared_lock_data: Arc<OnceLock<Arc<crate::storage::PreparedAppData>>>,
    vault: SystemVault,
}

impl SystemCredentials {
    pub(crate) fn new(app_data: Arc<crate::storage::PreparedAppData>, vault: SystemVault) -> Self {
        Self {
            app_data,
            #[cfg(unix)]
            shared_lock_data: Arc::new(OnceLock::new()),
            vault,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(app_data: Arc<crate::storage::PreparedAppData>) -> Self {
        #[cfg(unix)]
        {
            Self::with_test_lock_data(app_data.clone(), app_data)
        }
        #[cfg(not(unix))]
        {
            Self::new(app_data, SystemVault::new(crate::TEST_IDENTIFIER))
        }
    }

    #[cfg(all(unix, test))]
    pub(crate) fn with_test_lock_data(
        app_data: Arc<crate::storage::PreparedAppData>,
        lock_data: Arc<crate::storage::PreparedAppData>,
    ) -> Self {
        let shared_lock_data = OnceLock::new();
        assert!(shared_lock_data.set(lock_data).is_ok());
        Self {
            app_data,
            shared_lock_data: Arc::new(shared_lock_data),
            vault: SystemVault::new(crate::TEST_IDENTIFIER),
        }
    }

    #[cfg(unix)]
    fn lock_data(&self) -> Result<Arc<crate::storage::PreparedAppData>, String> {
        if let Some(data) = self.shared_lock_data.get() {
            return Ok(data.clone());
        }
        let user = nix::unistd::User::from_uid(nix::unistd::Uid::effective())
            .map_err(|_| "資格情報の共有ロックの利用者を確認できませんでした。".to_owned())?
            .ok_or_else(|| "資格情報の共有ロックの利用者が見つかりません。".to_owned())?;
        if !user.dir.is_absolute() {
            return Err("資格情報の共有ロックの保存先が不正です。".to_owned());
        }
        let data = Arc::new(
            crate::storage::PreparedAppData::open(user.dir.join(".mizu-pairrank-credential-locks"))
                .map_err(|_| "資格情報の共有ロックを準備できませんでした。".to_owned())?,
        );
        // Cache successes only so a transient lookup or permissions failure can
        // be retried within the same application process.
        let _ = self.shared_lock_data.set(data);
        self.shared_lock_data
            .get()
            .cloned()
            .ok_or_else(|| "資格情報の共有ロックを準備できませんでした。".to_owned())
    }

    fn session_file(&self) -> std::io::Result<File> {
        self.app_data.verify()?;
        #[cfg(unix)]
        {
            use rustix::fs::{Mode, OFlags, openat};
            // Reopen rather than dup: independent open-file descriptions must contend.
            Ok(File::from(openat(
                self.app_data.directory(),
                ".",
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
                Mode::empty(),
            )?))
        }
        #[cfg(windows)]
        self.lock_file(".chatgpt-session.lock")
    }

    #[cfg(windows)]
    fn lock_file(&self, name: &str) -> std::io::Result<File> {
        use windows_sys::Wdk::Storage::FileSystem::{
            FILE_NON_DIRECTORY_FILE, FILE_OPEN_IF, FILE_SYNCHRONOUS_IO_NONALERT,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ,
            FILE_SHARE_WRITE, SYNCHRONIZE,
        };
        self.app_data.verify()?;
        let file = crate::storage::windows::open_relative(
            self.app_data.directory(),
            std::ffi::OsStr::new(name),
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | SYNCHRONIZE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN_IF,
            FILE_ATTRIBUTE_NORMAL,
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
        )?;
        if !file.metadata()?.is_file() || file.metadata()?.len() != 0 {
            return Err(std::io::Error::other(
                "ChatGPT lock is not an empty regular file",
            ));
        }
        Ok(file)
    }

    pub(crate) fn account(kind: CredentialKind) -> &'static str {
        match kind {
            CredentialKind::ApiKey(SearchProvider::Brave) => "brave-image-search",
            CredentialKind::ApiKey(SearchProvider::Openai) => "openai-image-search",
            CredentialKind::SearchVerification(SearchProvider::Brave) => {
                "brave-search-verification"
            }
            CredentialKind::SearchVerification(SearchProvider::Openai) => {
                "openai-search-verification"
            }
            CredentialKind::OpenAiCatalogs => "openai-image-search-catalogs",
            CredentialKind::OpenAiSettings => "openai-image-search-settings",
            CredentialKind::ChatGptHost => "chatgpt-image-search-host",
            CredentialKind::ChatGptSession => "chatgpt-image-search-session",
        }
    }
}

impl CredentialStore for SystemCredentials {
    fn lock_search(&self, provider: SearchProvider) -> Result<CredentialSessionLock, String> {
        // OpenAI account changes already hold the session lock. Keep unrelated
        // services independent, including during interactive ChatGPT sign-in.
        match provider {
            SearchProvider::Brave => self.shared_file_lock(".brave-search.lock"),
            SearchProvider::Openai => self.lock_session(),
        }
    }

    fn lock_session(&self) -> Result<CredentialSessionLock, String> {
        let file = self
            .session_file()
            .map_err(|_| "ChatGPT接続のプロセス間ロックを開けませんでした。".to_owned())?;
        #[cfg(unix)]
        let guard = {
            // New versions use an OS-user-wide lock first. The original document
            // directory lock remains held for compatibility with older versions.
            let mut guard = self.shared_file_lock(".chatgpt-session.lock")?;
            file.lock().map_err(|_| {
                "ChatGPT接続を他のアプリプロセスと同期できませんでした。".to_owned()
            })?;
            guard.files.push(file);
            guard
        };
        #[cfg(windows)]
        let guard = CredentialSessionLock::acquire(file)?;
        self.app_data
            .verify()
            .map_err(|_| "ChatGPT接続の保存先が差し替えられました。".to_owned())?;
        Ok(guard)
    }

    fn get(&self, kind: CredentialKind) -> Result<Option<String>, String> {
        if !self.vault.windows {
            let _guard = self.bundle_lock()?;
            return bundle::get(&self.vault, Self::account(kind));
        }
        if matches!(
            kind,
            CredentialKind::ChatGptSession | CredentialKind::OpenAiCatalogs
        ) {
            let _guard = self.shared_file_lock(".chatgpt-chunks.lock")?;
            return session_chunks::get(&self.vault, Self::account(kind)).map_err(|error| {
                if kind == CredentialKind::OpenAiCatalogs {
                    "保存されたOpenAIのモデル一覧を読み取れませんでした。".into()
                } else {
                    error
                }
            });
        }
        self.vault.read(Self::account(kind))
    }

    fn set(&self, kind: CredentialKind, key: &str) -> Result<(), String> {
        if !self.vault.windows {
            let _guard = self.bundle_lock()?;
            return bundle::set(&self.vault, Self::account(kind), key);
        }
        if matches!(
            kind,
            CredentialKind::ChatGptSession | CredentialKind::OpenAiCatalogs
        ) {
            let _guard = self.shared_file_lock(".chatgpt-chunks.lock")?;
            return session_chunks::set(&self.vault, Self::account(kind), key).map_err(|error| {
                if kind == CredentialKind::OpenAiCatalogs {
                    "OpenAIのモデル一覧を保存できませんでした。".into()
                } else {
                    error
                }
            });
        }
        let account = Self::account(kind);
        if key.is_empty() {
            self.vault.remove(account)
        } else {
            self.vault.write(account, key)
        }
    }
}

impl SystemCredentials {
    #[cfg(windows)]
    fn shared_file_lock(&self, name: &str) -> Result<CredentialSessionLock, String> {
        let guard =
            CredentialSessionLock::acquire(self.lock_file(name).map_err(|_| {
                "ChatGPT資格情報のプロセス間ロックを開けませんでした。".to_owned()
            })?)?;
        self.app_data
            .verify()
            .map_err(|_| "ChatGPT接続の保存先が差し替えられました。".to_owned())?;
        Ok(guard)
    }

    #[cfg(unix)]
    fn shared_file_lock(&self, name: &str) -> Result<CredentialSessionLock, String> {
        use rustix::fs::{Mode, OFlags, openat};
        let lock_data = self.lock_data()?;
        lock_data
            .verify()
            .map_err(|_| "資格情報のロック保存先を確認できませんでした。".to_owned())?;
        let file = File::from(
            openat(
                lock_data.directory(),
                name,
                OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::from_raw_mode(0o600),
            )
            .map_err(|_| "資格情報のロックを開けませんでした。".to_owned())?,
        );
        let metadata = file
            .metadata()
            .map_err(|_| "資格情報のロックを確認できませんでした。".to_owned())?;
        if !metadata.is_file() || metadata.len() != 0 {
            return Err("資格情報のロックが不正です。".to_owned());
        }
        let guard = CredentialSessionLock::acquire(file)
            .map_err(|_| "資格情報を他のアプリプロセスと同期できませんでした。".to_owned())?;
        lock_data
            .verify()
            .map_err(|_| "資格情報のロック保存先が差し替えられました。".to_owned())?;
        Ok(guard)
    }

    fn bundle_lock(&self) -> Result<CredentialSessionLock, String> {
        self.shared_file_lock(".credentials-v1.lock")
    }
}

#[cfg(all(unix, test))]
mod bundle_os_tests {
    use super::*;

    #[test]
    fn separate_credential_lock_does_not_reenter_chatgpt_lock() {
        let root = tempfile::tempdir().unwrap();
        let app_data =
            Arc::new(crate::storage::PreparedAppData::open(root.path().to_owned()).unwrap());
        let credentials = SystemCredentials::with_test_lock_data(app_data.clone(), app_data);
        let _session = credentials.lock_session().unwrap();
        let _bundle = credentials.bundle_lock().unwrap();
    }

    #[test]
    fn independent_instances_share_the_credential_lock() {
        let root = tempfile::tempdir().unwrap();
        let app_data =
            Arc::new(crate::storage::PreparedAppData::open(root.path().to_owned()).unwrap());
        let first = SystemCredentials::with_test_lock_data(app_data.clone(), app_data.clone());
        let second = SystemCredentials::with_test_lock_data(app_data.clone(), app_data);
        let guard = first.bundle_lock().unwrap();
        let (acquired, received) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _guard = second.bundle_lock().unwrap();
            acquired.send(()).unwrap();
        });
        assert!(
            received
                .recv_timeout(std::time::Duration::from_millis(100))
                .is_err()
        );
        drop(guard);
        received
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn different_document_directories_share_session_and_bundle_locks() {
        let root = tempfile::tempdir().unwrap();
        let a =
            Arc::new(crate::storage::PreparedAppData::open(root.path().join("docs-a")).unwrap());
        let b =
            Arc::new(crate::storage::PreparedAppData::open(root.path().join("docs-b")).unwrap());
        let shared = Arc::new(
            crate::storage::PreparedAppData::open(root.path().join("shared-locks")).unwrap(),
        );
        let first = Arc::new(SystemCredentials::with_test_lock_data(a, shared.clone()));
        let second = Arc::new(SystemCredentials::with_test_lock_data(b, shared));
        for session in [true, false] {
            let guard = if session {
                first.lock_session().unwrap()
            } else {
                first.bundle_lock().unwrap()
            };
            let (acquired, received) = std::sync::mpsc::channel();
            let second = Arc::clone(&second);
            let thread = std::thread::spawn(move || {
                let _guard = if session {
                    second.lock_session().unwrap()
                } else {
                    second.bundle_lock().unwrap()
                };
                acquired.send(()).unwrap();
            });
            assert!(
                received
                    .recv_timeout(std::time::Duration::from_millis(100))
                    .is_err()
            );
            drop(guard);
            received
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap();
            thread.join().unwrap();
        }
    }
}
