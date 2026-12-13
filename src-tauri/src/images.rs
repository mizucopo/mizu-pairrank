use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::{Cursor, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use image::{ImageDecoder, ImageFormat, ImageReader};
use reqwest::{Client, Response, StatusCode, redirect::Policy};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;
use url::{Host, Url};
use uuid::Uuid;

use crate::credentials::{CredentialKind, CredentialStore, SystemCredentials, SystemVault};
use crate::models::ImageAsset;
use crate::openai::{OpenAiAuthMode, OpenAiClient};

mod verification;
pub(crate) use verification::{
    CONNECTION_CHANGED, ExpectedOpenAi, invalidate_chatgpt_verification, is_connection_error,
};
use verification::{Connection, Probe};

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_PAGE_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_PIXELS: u64 = 32_000_000;
const MAX_REDIRECTS: usize = 4;
const SEARCH_PARALLELISM: usize = 4;
const MAX_BUFFERED_IMAGES: usize = 4;
const MAX_ACTIVE_SEARCHES: usize = 2;
const AUTO_IMPORT_TIMEOUT: Duration = Duration::from_secs(90);
const AUTO_DNS_WAIT: Duration = Duration::from_secs(5);

fn valid_search_query(query: &str) -> bool {
    !query.is_empty() && query.chars().count() <= 400 && query.split_whitespace().count() <= 50
}

// The optional catalog may be forbidden even when image search is available.
// Only authentication rejection or missing credentials invalidate both.
pub(crate) fn is_catalog_auth_error(message: &str) -> bool {
    [
        "OpenAIのAPIキーを認証できませんでした。",
        "OpenAIのAPIキーを設定してください。",
        "先にChatGPTに接続してください。",
        "ChatGPTの接続を認証できませんでした。",
        "ChatGPTの接続が失効しました。",
        "ChatGPTのクライアント登録が無効です。",
        "ChatGPTの接続を更新できません。",
        "ChatGPTプランの使用が有効になっていません。",
        "ChatGPTプランの使用許可がなくなりました。",
    ]
    .iter()
    .any(|prefix| message.starts_with(prefix))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchProvider {
    Brave,
    Ollama,
    Openai,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSettings {
    pub verified_providers: Vec<SearchProvider>,
    pub brave_configured: bool,
    pub ollama_configured: bool,
    pub openai_configured: bool,
    pub openai_model: String,
    pub openai_auth_mode: OpenAiAuthMode,
    pub chatgpt_connected: bool,
    pub chatgpt_sharing: bool,
    pub chatgpt_account: Option<String>,
    pub chatgpt_profiles: Vec<crate::chatgpt::ChatGptProfile>,
    pub chatgpt_active_profile: Option<String>,
    pub default_provider: SearchProvider,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub errors: HashMap<SearchProvider, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageCandidate {
    /// Original image URL. Imports validate it again before making a request.
    pub id: String,
    pub title: String,
    /// A decoded, bounded PNG data URL; the webview makes no remote image requests.
    pub preview_url: String,
    pub source_url: String,
}

enum RemoteImportError {
    Candidate(String),
    Storage(String),
    Capacity(String),
    Deadline,
}

impl RemoteImportError {
    fn into_message(self) -> String {
        match self {
            Self::Candidate(message) | Self::Storage(message) | Self::Capacity(message) => message,
            Self::Deadline => "画像の取得がタイムアウトしました。".to_owned(),
        }
    }
}

#[derive(Debug)]
enum FetchError {
    Candidate(String),
    Capacity(String),
}

impl FetchError {
    fn into_message(self) -> String {
        match self {
            Self::Candidate(message) | Self::Capacity(message) => message,
        }
    }
}

impl From<String> for FetchError {
    fn from(message: String) -> Self {
        Self::Candidate(message)
    }
}

#[derive(Clone)]
struct Resource {
    bytes: Vec<u8>,
    final_url: String,
}

type NetworkFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;
type AutoFetchFuture<'a> = Pin<Box<dyn Future<Output = Result<Resource, FetchError>> + Send + 'a>>;

trait ImageTransport: Send + Sync {
    fn search<'a>(
        &'a self,
        provider: SearchProvider,
        key: &'a str,
        query: &'a str,
    ) -> NetworkFuture<'a, Vec<u8>>;
    fn search_openai<'a>(
        &'a self,
        client: OpenAiClient,
        query: &'a str,
        settings: &'a crate::openai::OpenAiSettings,
        secret: &'a str,
    ) -> NetworkFuture<'a, Vec<CandidateSeed>> {
        Box::pin(async move { client.search_authorized(query, settings, secret).await })
    }
    fn fetch<'a>(&'a self, url: &'a str, limit: usize) -> NetworkFuture<'a, Resource>;
    fn fetch_auto<'a>(
        &'a self,
        url: &'a str,
        limit: usize,
        _deadline: tokio::time::Instant,
    ) -> AutoFetchFuture<'a> {
        Box::pin(async move { self.fetch(url, limit).await.map_err(FetchError::Candidate) })
    }
}

struct HttpTransport;

impl ImageTransport for HttpTransport {
    fn search<'a>(
        &'a self,
        provider: SearchProvider,
        key: &'a str,
        query: &'a str,
    ) -> NetworkFuture<'a, Vec<u8>> {
        Box::pin(async move {
            // Dedicated requests with fixed hosts and no redirects: credentials are never
            // attached to image/page requests or forwarded to a different origin.
            let client = client_builder()
                .build()
                .map_err(|_| "検索接続を準備できませんでした。".to_owned())?;
            let request = search_request(&client, provider, key, query)?;
            let response = client.execute(request).await.map_err(|_| {
                "検索サービスに接続できませんでした。通信状態を確認してください。".to_owned()
            })?;
            check_search_status(response.status())?;
            read_response(response, MAX_PAGE_BYTES).await
        })
    }

    fn fetch<'a>(&'a self, url: &'a str, limit: usize) -> NetworkFuture<'a, Resource> {
        Box::pin(async move {
            fetch_http(url, limit, None)
                .await
                .map_err(FetchError::into_message)
        })
    }

    fn fetch_auto<'a>(
        &'a self,
        url: &'a str,
        limit: usize,
        deadline: tokio::time::Instant,
    ) -> AutoFetchFuture<'a> {
        Box::pin(fetch_http(url, limit, Some(deadline)))
    }
}

async fn fetch_http(
    url: &str,
    limit: usize,
    deadline: Option<tokio::time::Instant>,
) -> Result<Resource, FetchError> {
    let mut current = validate_public_url(url)?;
    for redirect_count in 0..=MAX_REDIRECTS {
        let host = current
            .host_str()
            .ok_or_else(|| "画像URLにホスト名がありません。".to_owned())?;
        let port = current.port_or_known_default().unwrap_or(443);
        let addresses = resolve_public_addresses(&current, port, deadline).await?;
        // Pin the already validated resolution, avoiding a second DNS lookup and
        // DNS rebinding. Proxies are disabled because they would resolve separately.
        let client = client_builder()
            .resolve_to_addrs(host, &addresses)
            .build()
            .map_err(|_| "画像接続を準備できませんでした。".to_owned())?;
        let response = client
            .get(current.clone())
            .send()
            .await
            .map_err(|_| "画像または検索元ページを取得できませんでした。".to_owned())?;
        if response.status().is_redirection() {
            if redirect_count == MAX_REDIRECTS {
                return Err("画像URLのリダイレクト回数が上限を超えました。"
                    .to_owned()
                    .into());
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "リダイレクト先のURLを読み取れませんでした。".to_owned())?;
            current = redirected_url(&current, location)?;
            continue;
        }
        if !response.status().is_success() {
            return Err("画像または検索元ページのサーバーが取得を拒否しました。"
                .to_owned()
                .into());
        }
        return Ok(Resource {
            bytes: read_response(response, limit).await?,
            final_url: current.to_string(),
        });
    }
    unreachable!("redirect loop returns after its bounded final iteration")
}

fn client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!(
            env!("CARGO_PKG_NAME"),
            "/",
            env!("CARGO_PKG_VERSION")
        ))
}

fn search_request(
    client: &Client,
    provider: SearchProvider,
    key: &str,
    query: &str,
) -> Result<reqwest::Request, String> {
    let request = match provider {
        SearchProvider::Brave => client
            .get("https://api.search.brave.com/res/v1/images/search")
            .header("X-Subscription-Token", key)
            .query(&[
                ("q", query),
                ("country", "JP"),
                ("search_lang", "ja"),
                ("count", "30"),
                ("safesearch", "strict"),
            ]),
        SearchProvider::Ollama => client
            .post("https://ollama.com/api/web_search")
            .bearer_auth(key)
            .json(&serde_json::json!({"query": query, "max_results": 10})),
        SearchProvider::Openai => {
            return Err("OpenAIの検索要求はResponses APIで作成してください。".to_owned());
        }
    };
    request
        .header("Accept", "application/json")
        .build()
        .map_err(|_| "検索要求を作成できませんでした。APIキーを確認してください。".to_owned())
}

fn check_search_status(status: StatusCode) -> Result<(), String> {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err("検索サービスの認証に失敗しました。APIキーを確認してください。".to_owned())
        }
        StatusCode::TOO_MANY_REQUESTS => {
            Err("検索サービスの利用上限に達しました。時間をおいて再試行してください。".to_owned())
        }
        _ if status.is_success() => Ok(()),
        _ => Err("検索サービスでエラーが発生しました。時間をおいて再試行してください。".to_owned()),
    }
}

async fn read_response(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err("取得データがサイズ上限を超えています。".to_owned());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "取得データを最後まで読み取れませんでした。".to_owned())?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err("取得データがサイズ上限を超えています。".to_owned());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) fn validate_public_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "画像URLが正しくありません。".to_owned())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host().is_none()
        || !matches!(url.port_or_known_default(), Some(80 | 443))
    {
        return Err("画像は公開されたHTTP/HTTPSのURLから取得してください。".to_owned());
    }
    match url.host() {
        Some(Host::Ipv4(ip)) if !is_public_ip(ip.into()) => return Err(private_network_error()),
        Some(Host::Ipv6(ip)) if !is_public_ip(ip.into()) => return Err(private_network_error()),
        Some(Host::Domain(host)) => {
            let host = host.trim_end_matches('.').to_ascii_lowercase();
            if host == "localhost"
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || !host.contains('.')
            {
                return Err(private_network_error());
            }
        }
        _ => {}
    }
    Ok(url)
}

fn redirected_url(base: &Url, location: &str) -> Result<Url, String> {
    let target = base
        .join(location)
        .map_err(|_| "リダイレクト先のURLが正しくありません。".to_owned())?;
    validate_public_url(target.as_str())
}

fn private_network_error() -> String {
    "ローカル・プライベートネットワークのURLは取得できません。".to_owned()
}

async fn resolve_public_addresses(
    url: &Url,
    port: u16,
    deadline: Option<tokio::time::Instant>,
) -> Result<Vec<SocketAddr>, FetchError> {
    use std::net::ToSocketAddrs;
    static SLOTS: std::sync::LazyLock<Arc<Semaphore>> =
        std::sync::LazyLock::new(|| Arc::new(Semaphore::new(SEARCH_PARALLELISM)));
    resolve_public_addresses_with_policy(url, port, SLOTS.clone(), deadline, |host, port| {
        (host.as_str(), port)
            .to_socket_addrs()
            .map(Iterator::collect)
    })
    .await
}

#[cfg(test)]
async fn resolve_public_addresses_with(
    url: &Url,
    port: u16,
    slots: Arc<Semaphore>,
    lookup: impl FnOnce(String, u16) -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
) -> Result<Vec<SocketAddr>, String> {
    resolve_public_addresses_with_policy(url, port, slots, None, lookup)
        .await
        .map_err(FetchError::into_message)
}

async fn resolve_public_addresses_with_policy(
    url: &Url,
    port: u16,
    slots: Arc<Semaphore>,
    deadline: Option<tokio::time::Instant>,
    lookup: impl FnOnce(String, u16) -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
) -> Result<Vec<SocketAddr>, FetchError> {
    let addresses: Vec<_> = match url.host() {
        Some(Host::Ipv4(ip)) => vec![SocketAddr::new(ip.into(), port)],
        Some(Host::Ipv6(ip)) => vec![SocketAddr::new(ip.into(), port)],
        Some(Host::Domain(host)) => {
            let busy = || {
                FetchError::Capacity(
                    "画像URLの名前解決が実行中です。少し待ってから再試行してください。".to_owned(),
                )
            };
            let permit = if let Some(deadline) = deadline {
                let wait_until = deadline.min(tokio::time::Instant::now() + AUTO_DNS_WAIT);
                tokio::time::timeout_at(wait_until, slots.acquire_owned())
                    .await
                    .map_err(|_| busy())?
                    .map_err(|_| busy())?
            } else {
                slots.try_acquire_owned().map_err(|_| busy())?
            };
            let host = host.to_owned();
            tokio::time::timeout(
                Duration::from_secs(5),
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    lookup(host, port)
                }),
            )
            .await
            .map_err(|_| "画像URLの名前解決がタイムアウトしました。".to_owned())?
            .map_err(|_| "画像URLの名前解決に失敗しました。".to_owned())?
            .map_err(|_| "画像URLの名前解決に失敗しました。".to_owned())?
        }
        None => return Err("画像URLにホスト名がありません。".to_owned().into()),
    };
    if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
        return Err(private_network_error().into());
    }
    Ok(addresses)
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_public_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            let segments = ip.segments();
            // Only globally routed unicast; exclude transition/documentation prefixes
            // which can encapsulate an otherwise blocked IPv4 destination.
            (segments[0] & 0xe000) == 0x2000
                && segments[0] != 0x2002
                && !(segments[0] == 0x2001 && (segments[1] < 0x0200 || segments[1] == 0x0db8))
                && !(segments[0] == 0x3fff && (segments[1] & 0xf000) == 0)
        }
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !matches!(a, 0 | 10 | 127 | 224..=255)
        && !(a == 100 && (64..=127).contains(&b))
        && !(a == 169 && b == 254)
        && !(a == 172 && (16..=31).contains(&b))
        && !(a == 192 && (b == 168 || (b == 0 && matches!(c, 0 | 2)) || (b == 88 && c == 99)))
        && !(a == 198 && (matches!(b, 18 | 19) || (b == 51 && c == 100)))
        && !(a == 203 && b == 0 && c == 113)
}

pub struct ImageService {
    app_data: Arc<crate::storage::PreparedAppData>,
    directory: PathBuf,
    // Keep the startup directory alive so replacing its pathname cannot redefine storage.
    directory_identity: Arc<same_file::Handle>,
    storage_lease: Arc<std::fs::File>,
    credentials: Arc<dyn CredentialStore>,
    transport: Arc<dyn ImageTransport>,
    decode_gate: Arc<Mutex<()>>,
    buffer_slots: Arc<Semaphore>,
    search_slots: Arc<Semaphore>,
    settings_slots: Arc<Semaphore>,
    key_write_slots: Arc<Semaphore>,
    local_import_slots: Arc<Semaphore>,
}

impl ImageService {
    pub fn open_for_app(
        database: &crate::database::Database,
        service: &str,
    ) -> Result<Self, String> {
        let app_data = database.app_data()?;
        let credentials = SystemCredentials::new(app_data.clone(), SystemVault::new(service));
        Self::open_with_credentials(app_data, Some(database), Arc::new(credentials), |_| {})
    }

    #[cfg(test)]
    pub fn open(database: &crate::database::Database) -> Result<Self, String> {
        Self::open_storage_with(database.app_data()?, Some(database), |_| {})
    }

    #[cfg(test)]
    pub fn new(app_data: PathBuf) -> Result<Self, String> {
        let app_data = crate::storage::PreparedAppData::open(app_data)
            .map(Arc::new)
            .map_err(|error| format!("画像の保存フォルダーを開けませんでした: {error}"))?;
        Self::open_storage_with(app_data, None, |_| {})
    }

    #[cfg(test)]
    fn open_storage_with(
        app_data: Arc<crate::storage::PreparedAppData>,
        database: Option<&crate::database::Database>,
        checkpoint: impl FnMut(bool),
    ) -> Result<Self, String> {
        let credentials = SystemCredentials::for_test(app_data.clone());
        Self::open_with_credentials(app_data, database, Arc::new(credentials), checkpoint)
    }

    fn open_with_credentials(
        app_data: Arc<crate::storage::PreparedAppData>,
        database: Option<&crate::database::Database>,
        credentials: Arc<dyn CredentialStore>,
        mut checkpoint: impl FnMut(bool),
    ) -> Result<Self, String> {
        verify_app_data(&app_data)?;
        checkpoint(false);
        let pinned = crate::storage::create_private_directory_in(
            app_data.directory(),
            std::ffi::OsStr::new("images"),
        )
        .map_err(|error| format!("画像の保存フォルダーを作成できませんでした: {error}"))?;
        checkpoint(true);
        verify_app_data(&app_data)?;
        let directory_identity = same_file::Handle::from_file(pinned.into_std_file())
            .map(Arc::new)
            .map_err(|_| "画像の保存フォルダーを開けませんでした。".to_owned())?;
        let directory = app_data
            .path()
            .join("images")
            .canonicalize()
            .map_err(|_| "画像の保存フォルダーを開けませんでした。".to_owned())?;
        verified_image_directory(&directory, &directory_identity)
            .map_err(|_| "画像の保存フォルダーを開けませんでした。".to_owned())?;
        #[cfg(unix)]
        restrict_image_permissions(&directory, &directory_identity)
            .map_err(|error| format!("保存済み画像の権限を設定できませんでした: {error}"))?;
        // Lock the image directory itself on Unix: replacing a separate lock file
        // must not let two instances reconcile the same directory independently.
        #[cfg(unix)]
        let storage_lease = directory_identity.as_file().try_clone();
        #[cfg(not(unix))]
        let storage_lease = image_storage_lock(app_data.directory());
        let storage_lease =
            storage_lease.map_err(|_| "画像の保存先ロックを開けませんでした。".to_owned())?;
        match storage_lease.try_lock() {
            Ok(()) => {
                if let Some(database) = database {
                    // Read the complete reference set before deleting anything. No other
                    // ImageService can import or associate files while this lock is exclusive.
                    let references = database.image_paths()?;
                    reconcile_images(&directory, &directory_identity, &references)
                        .map_err(|_| "未使用画像を確認できませんでした。".to_owned())?;
                }
                storage_lease
                    .unlock()
                    .map_err(|_| "画像の保存先ロックを解除できませんでした。".to_owned())?;
            }
            Err(std::fs::TryLockError::WouldBlock) => {}
            Err(_) => return Err("画像の保存先をロックできませんでした。".to_owned()),
        }
        // Keep every live instance protected, including the interval between saving a
        // PNG and committing its reference. Reconcile on the next standalone startup.
        storage_lease
            .lock_shared()
            .map_err(|_| "画像の保存先をロックできませんでした。".to_owned())?;
        verify_app_data(&app_data)?;
        Ok(Self {
            app_data,
            directory,
            directory_identity,
            storage_lease: Arc::new(storage_lease),
            credentials,
            transport: Arc::new(HttpTransport),
            decode_gate: Arc::new(Mutex::new(())),
            buffer_slots: Arc::new(Semaphore::new(MAX_BUFFERED_IMAGES)),
            search_slots: Arc::new(Semaphore::new(MAX_ACTIVE_SEARCHES)),
            settings_slots: Arc::new(Semaphore::new(1)),
            key_write_slots: Arc::new(Semaphore::new(1)),
            local_import_slots: Arc::new(Semaphore::new(1)),
        })
    }

    pub fn remove_unused_files(
        &self,
        paths: impl IntoIterator<Item = String>,
        references: &HashSet<String>,
    ) {
        self.remove_unused_files_with(paths, references, || {});
    }

    pub fn validate_import(&self, image: &ImageAsset) -> Result<(), String> {
        let validate = || -> std::io::Result<()> {
            self.app_data.verify()?;
            let path = self
                .managed_path(&image.path)
                .ok_or_else(|| std::io::Error::other("invalid managed image reference"))?;
            let pinned = verified_image_directory(&self.directory, &self.directory_identity)?;
            crate::storage::open_managed_image_file(&pinned, path.file_name().unwrap())?;
            Ok(())
        };
        validate()
            .map_err(|_| "画像の保存先が変更されています。アプリを再起動してください。".to_owned())
    }

    fn remove_unused_files_with(
        &self,
        paths: impl IntoIterator<Item = String>,
        references: &HashSet<String>,
        mut checkpoint: impl FnMut(),
    ) {
        let remove = || -> std::io::Result<()> {
            self.app_data.verify()?;
            let pinned = verified_image_directory(&self.directory, &self.directory_identity)?;
            // Resolve both complete sets before deleting anything: a retained alias
            // must protect the same file even when the candidate uses another form.
            let referenced_names = managed_image_names(references, &self.directory_identity)?;
            let candidate_names = managed_image_names(paths, &self.directory_identity)?;
            let mut removed = false;
            for filename in candidate_names.difference(&referenced_names) {
                let Ok(metadata) = pinned.symlink_metadata(filename) else {
                    continue;
                };
                if !metadata.is_file() {
                    continue;
                }
                checkpoint();
                if crate::storage::remove_file_in(&pinned, filename).is_ok() {
                    removed = true;
                }
            }
            if removed {
                #[cfg(unix)]
                pinned.into_std_file().sync_all()?;
            }
            Ok(())
        };
        // Cleanup must never turn a committed database operation into a failure.
        let _ = remove();
    }

    fn managed_path(&self, reference: &str) -> Option<PathBuf> {
        // Joining an old absolute reference preserves its original location.
        let path = self.directory.join(reference);
        (path.parent() == Some(self.directory.as_path()) && is_managed_image_name(&path))
            .then_some(path)
    }

    pub fn image_response(
        &self,
        request: &tauri::http::Request<Vec<u8>>,
    ) -> tauri::http::Response<Vec<u8>> {
        self.image_response_with(request, || {})
    }

    fn image_response_with(
        &self,
        request: &tauri::http::Request<Vec<u8>>,
        checkpoint: impl FnOnce(),
    ) -> tauri::http::Response<Vec<u8>> {
        use tauri::http::{Method, Response, StatusCode};
        let read = || -> Result<(Vec<u8>, u64), StatusCode> {
            if request.method() != Method::GET && request.method() != Method::HEAD {
                return Err(StatusCode::METHOD_NOT_ALLOWED);
            }
            let reference = request.uri().path().strip_prefix('/').unwrap_or_default();
            if reference.contains(['/', '\\']) {
                return Err(StatusCode::FORBIDDEN);
            }
            self.managed_path(reference).ok_or(StatusCode::FORBIDDEN)?;
            self.app_data.verify().map_err(|_| StatusCode::FORBIDDEN)?;
            let pinned = verified_image_directory(&self.directory, &self.directory_identity)
                .map_err(|_| StatusCode::FORBIDDEN)?;
            checkpoint();
            let file =
                crate::storage::open_managed_image_file(&pinned, std::ffi::OsStr::new(reference))
                    .map_err(|error| match error.kind() {
                    std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                    _ => StatusCode::FORBIDDEN,
                })?;
            let metadata = file
                .metadata()
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if metadata.len() > MAX_IMAGE_BYTES as u64 {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            if request.method() == Method::HEAD {
                return Ok((Vec::new(), metadata.len()));
            }
            let mut bytes = Vec::new();
            file.take(MAX_IMAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let length = bytes.len() as u64;
            Ok((bytes, length))
        };
        let response = Response::builder()
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff");
        match read() {
            Ok((bytes, length)) => response
                .header("Content-Type", "image/png")
                .header("Content-Length", length)
                .body(bytes)
                .unwrap(),
            Err(status) => response.status(status).body(Vec::new()).unwrap(),
        }
    }

    pub async fn settings(&self) -> Result<SearchSettings, String> {
        let permit = self
            .settings_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                "検索設定の読み込みが実行中です。少し待ってから再試行してください。".to_owned()
            })?;
        let credentials = self.credentials.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut errors = HashMap::new();
            let mut verified_providers = Vec::new();
            let mut configured = |provider, settings: Option<&crate::openai::OpenAiSettings>| {
                let key = match credentials.get(CredentialKind::ApiKey(provider)) {
                    Ok(Some(key)) if !key.trim().is_empty() => key,
                    Ok(_) => return false,
                    Err(error) => {
                        errors.insert(provider, error);
                        return false;
                    }
                };
                match verification::verified_marker(credentials.as_ref(), provider, settings, &key)
                {
                    Ok(Some(_)) => verified_providers.push(provider),
                    Ok(None) => {}
                    Err(error) => {
                        errors.insert(provider, error);
                    }
                }
                true
            };
            let brave_configured = configured(SearchProvider::Brave, None);
            let ollama_configured = configured(SearchProvider::Ollama, None);
            let openai_settings = crate::openai::read_settings(credentials.as_ref());
            let openai_api_configured = openai_settings.as_ref().is_ok_and(|settings| {
                settings.auth_mode == OpenAiAuthMode::Api
                    && configured(SearchProvider::Openai, Some(settings))
            });
            let (openai, openai_readable) = match openai_settings {
                Ok(settings) => (settings, true),
                Err(error) => {
                    errors.insert(SearchProvider::Openai, error);
                    (crate::openai::OpenAiSettings::default(), false)
                }
            };
            let chatgpt = match crate::chatgpt::read_status(credentials.as_ref()) {
                Ok(status) => status,
                Err(error) => {
                    if openai.auth_mode == OpenAiAuthMode::Chatgpt {
                        errors.entry(SearchProvider::Openai).or_insert(error);
                    }
                    crate::chatgpt::ChatGptStatus::default()
                }
            };
            let openai_configured = openai_readable
                && match openai.auth_mode {
                    OpenAiAuthMode::Api => openai_api_configured,
                    OpenAiAuthMode::Chatgpt => chatgpt.connected && chatgpt.sharing,
                };
            if openai_configured
                && openai.auth_mode == OpenAiAuthMode::Chatgpt
                && let Some(profile) = &chatgpt.active_profile
            {
                match verification::verified_marker(
                    credentials.as_ref(),
                    SearchProvider::Openai,
                    Some(&openai),
                    profile,
                ) {
                    Ok(Some(_)) => verified_providers.push(SearchProvider::Openai),
                    Ok(None) => {}
                    Err(error) => {
                        errors.insert(SearchProvider::Openai, error);
                    }
                }
            }
            Ok(SearchSettings {
                verified_providers,
                brave_configured,
                ollama_configured,
                openai_configured,
                openai_model: openai.model,
                openai_auth_mode: openai.auth_mode,
                chatgpt_connected: chatgpt.connected,
                chatgpt_sharing: chatgpt.sharing,
                chatgpt_account: chatgpt.account,
                chatgpt_profiles: chatgpt.profiles,
                chatgpt_active_profile: chatgpt.active_profile,
                default_provider: if ollama_configured && !brave_configured {
                    SearchProvider::Ollama
                } else if openai_configured && !brave_configured && !ollama_configured {
                    SearchProvider::Openai
                } else {
                    SearchProvider::Brave
                },
                errors,
            })
        })
        .await
        .map_err(|_| "検索設定を取得できませんでした。".to_owned())?
    }

    pub async fn pick_local(
        self: &Arc<Self>,
        picker: impl FnOnce() -> Result<Option<PathBuf>, String> + Send + 'static,
    ) -> Result<Option<ImageAsset>, String> {
        let permit = self
            .local_import_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| "画像の登録が実行中です。少し待ってから再試行してください。".to_owned())?;
        let service = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            picker()?.map(|path| service.import_local(path)).transpose()
        })
        .await
        .map_err(|error| error.to_string())?
    }

    pub async fn set_api_key(&self, provider: SearchProvider, key: String) -> Result<(), String> {
        let key = key.trim();
        if key.len() > 4096 || key.chars().any(char::is_control) {
            return Err("APIキーの形式が正しくありません。".to_owned());
        }
        let permit = self
            .key_write_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                "APIキーの保存が実行中です。少し待ってから再試行してください。".to_owned()
            })?;
        let key = key.to_owned();
        let credentials = self.credentials.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _guard = credentials.lock_search(provider)?;
            verification::invalidate(credentials.as_ref(), provider, Some(OpenAiAuthMode::Api))?;
            credentials.set(CredentialKind::ApiKey(provider), &key)
        })
        .await
        .map_err(|_| "資格情報をOSの資格情報ストアに保存できませんでした。".to_owned())?
    }

    pub(crate) async fn openai_models(&self) -> Result<Vec<String>, String> {
        self.openai_models_with(async |client| client.models().await)
            .await
    }

    async fn openai_models_with(
        &self,
        request: impl AsyncFnOnce(OpenAiClient) -> Result<Vec<String>, String>,
    ) -> Result<Vec<String>, String> {
        let permit = self
            .settings_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                "検索設定またはモデル一覧の取得が実行中です。少し待ってから再試行してください。"
                    .to_owned()
            })?;
        let credentials = self.credentials.clone();
        let provider = SearchProvider::Openai;
        // Model discovery is also available before testing. Capture only the
        // current success so a delayed failure cannot revoke a newer check.
        let (permit, marker) = tokio::task::spawn_blocking(move || {
            let marker = Connection::verified(credentials.as_ref(), provider)
                .ok()
                .map(|(_, marker)| marker);
            (Arc::new(permit), marker)
        })
        .await
        .map_err(|_| "検索設定を取得できませんでした。".to_owned())?;
        let client = OpenAiClient::new_with_capacity(self.credentials.clone(), permit.clone());
        let result = request(client).await;
        if let (Err(error), Some(marker)) = (&result, marker)
            && is_catalog_auth_error(error)
        {
            let credentials = self.credentials.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                verification::reject(credentials.as_ref(), provider, &marker)
            })
            .await;
        }
        result
    }

    pub(crate) fn chatgpt(&self) -> crate::chatgpt::ChatGptClient {
        crate::chatgpt::ChatGptClient::new(self.credentials.clone())
    }

    pub(crate) async fn save_openai_settings(
        &self,
        model: Option<String>,
        auth_mode: Option<OpenAiAuthMode>,
    ) -> Result<(String, OpenAiAuthMode), String> {
        let permit = self
            .key_write_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                "検索設定の保存が実行中です。少し待ってから再試行してください。".to_owned()
            })?;
        let credentials = self.credentials.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _guard = credentials.lock_search(SearchProvider::Openai)?;
            let prior = crate::openai::read_settings(credentials.as_ref());
            let (model, auth_mode) = match (model, auth_mode) {
                (Some(model), Some(mode)) => (model, mode),
                (Some(model), None) => (model, prior.as_ref().map_err(Clone::clone)?.auth_mode),
                (None, Some(mode)) => (prior.as_ref().map_err(Clone::clone)?.model.clone(), mode),
                (None, None) => return Err("OpenAIの検索設定を保存できませんでした。".to_owned()),
            };
            if !prior.is_ok_and(|prior| prior.model == model && prior.auth_mode == auth_mode) {
                verification::invalidate(credentials.as_ref(), SearchProvider::Openai, None)?;
            }
            crate::openai::write_settings(credentials.as_ref(), model.clone(), auth_mode)?;
            Ok((model, auth_mode))
        })
        .await
        .map_err(|_| "OpenAIの検索設定を保存できませんでした。".to_owned())?
    }

    pub async fn search(
        &self,
        provider: SearchProvider,
        query: String,
    ) -> Result<Vec<ImageCandidate>, String> {
        let query = query.trim();
        if !valid_search_query(query) {
            return Err("検索語は1〜400文字、50語以内で入力してください。".to_owned());
        }
        let (seeds, _search) = self.search_seeds(provider, query).await?;
        tokio::time::timeout(Duration::from_secs(90), self.prepare_candidates(seeds))
            .await
            .map_err(|_| {
                "画像候補の取得がタイムアウトしました。検索語を変えて再試行してください。"
                    .to_owned()
            })?
    }

    /// Try original images in provider order without requiring the UI preview to load.
    pub async fn auto_import(
        &self,
        provider: SearchProvider,
        query: String,
    ) -> Result<Option<ImageAsset>, String> {
        self.auto_import_until(
            provider,
            query,
            tokio::time::Instant::now() + AUTO_IMPORT_TIMEOUT,
        )
        .await
    }

    async fn auto_import_until(
        &self,
        provider: SearchProvider,
        query: String,
        deadline: tokio::time::Instant,
    ) -> Result<Option<ImageAsset>, String> {
        let query = query.trim();
        if !valid_search_query(query) {
            return Ok(None);
        }
        // Search and candidate downloads share one deadline. Never time out the
        // blocking decode/save worker: a completed save must return its path for
        // DB association or cleanup by the caller.
        let (seeds, _search) =
            tokio::time::timeout_at(deadline, self.search_seeds(provider, query))
                .await
                .map_err(|_| {
                    "画像検索がタイムアウトしました。時間をおいて再試行してください。".to_owned()
                })??;
        let mut seen = HashSet::new();
        for seed in seeds {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            let (image_url, source_url) = if let Some(url) = seed.image_url {
                (url, seed.source_url)
            } else {
                let page = match tokio::time::timeout_at(
                    deadline,
                    self.transport
                        .fetch_auto(&seed.source_url, MAX_PAGE_BYTES, deadline),
                )
                .await
                {
                    Ok(Ok(page)) => page,
                    Ok(Err(FetchError::Candidate(_))) => continue,
                    Ok(Err(FetchError::Capacity(message))) => return Err(message),
                    Err(_) => break,
                };
                let Some(image_url) = representative_image(&page.bytes, &page.final_url) else {
                    continue;
                };
                (image_url, page.final_url)
            };
            if !seen.insert(image_url.clone()) {
                continue;
            }
            let candidate = ImageCandidate {
                id: image_url,
                title: seed.title,
                preview_url: String::new(),
                source_url,
            };
            match self
                .import_remote_classified(candidate, Some(deadline))
                .await
            {
                Ok(image) => return Ok(Some(image)),
                Err(RemoteImportError::Candidate(_)) => continue,
                Err(RemoteImportError::Storage(message) | RemoteImportError::Capacity(message)) => {
                    return Err(message);
                }
                Err(RemoteImportError::Deadline) => break,
            }
        }
        Ok(None)
    }

    async fn search_seeds(
        &self,
        provider: SearchProvider,
        query: &str,
    ) -> Result<(Vec<CandidateSeed>, OwnedSemaphorePermit), String> {
        // Keep completed previews bounded too: a dismissed invoke still runs natively.
        // Reject excess searches instead of retaining an unbounded queue of commands.
        let search =
            self.search_slots.clone().try_acquire_owned().map_err(|_| {
                "画像検索が実行中です。少し待ってから再試行してください。".to_owned()
            })?;
        let credentials = self.credentials.clone();
        let (connection, search) = tokio::task::spawn_blocking(move || {
            (Connection::verified(credentials.as_ref(), provider), search)
        })
        .await
        .map_err(|_| "検索設定を取得できませんでした。".to_owned())?;
        let search = Arc::new(search);
        let (connection, marker) = connection?;
        let seeds = match self
            .request_seeds(connection, query, search.clone(), &marker)
            .await
        {
            Err(error) if is_connection_error(&error) => {
                let credentials = self.credentials.clone();
                // Preserve the original reason if the keyring itself becomes unavailable.
                let _ = tokio::task::spawn_blocking(move || {
                    let _permit = search;
                    verification::reject(credentials.as_ref(), provider, &marker)
                })
                .await;
                return Err(error);
            }
            result => result?,
        };
        let search = Arc::try_unwrap(search)
            .map_err(|_| "OpenAIの認証情報の取得が実行中です。".to_owned())?;
        Ok((seeds, search))
    }

    pub(crate) async fn test_connection(
        &self,
        provider: SearchProvider,
        expected: Option<ExpectedOpenAi>,
    ) -> Result<(), String> {
        let credentials = self.credentials.clone();
        let (probe, connection) = tokio::task::spawn_blocking(move || {
            Probe::begin(credentials.as_ref(), provider, expected)
        })
        .await
        .map_err(|_| "検索設定を取得できませんでした。".to_owned())??;
        let result = match self.search_slots.clone().try_acquire_owned() {
            Ok(search) => self
                .request_seeds(connection, "猫", Arc::new(search), &probe.pending)
                .await
                .map(|_| ())
                .map_err(verification::probe_error),
            Err(_) => Err("画像検索が実行中です。少し待ってから再試行してください。".to_owned()),
        };
        let credentials = self.credentials.clone();
        tokio::task::spawn_blocking(move || probe.finish(credentials.as_ref(), result))
            .await
            .map_err(|_| "疎通テストの結果を保存できませんでした。".to_owned())?
    }

    async fn request_seeds(
        &self,
        connection: Connection,
        query: &str,
        search: Arc<OwnedSemaphorePermit>,
        marker: &str,
    ) -> Result<Vec<CandidateSeed>, String> {
        if let Some(settings) = connection.openai {
            let secret = match settings.auth_mode {
                OpenAiAuthMode::Api => connection.identity,
                OpenAiAuthMode::Chatgpt => {
                    self.chatgpt()
                        .with_capacity(search.clone())
                        .access_token_for(Some(crate::chatgpt::ExpectedSession {
                            profile_id: connection.identity,
                            verification: marker.to_owned(),
                        }))
                        .await?
                }
            };
            return self
                .transport
                .search_openai(
                    OpenAiClient::new_with_capacity(self.credentials.clone(), search),
                    query,
                    &settings,
                    &secret,
                )
                .await;
        }
        let payload = self
            .transport
            .search(connection.provider, &connection.identity, query)
            .await?;
        parse_search_response(connection.provider, &payload)
    }

    async fn prepare_candidates(
        &self,
        seeds: Vec<CandidateSeed>,
    ) -> Result<Vec<ImageCandidate>, String> {
        let had_results = !seeds.is_empty();
        let mut pending = seeds.into_iter().enumerate();
        let mut active = JoinSet::new();
        let mut completed = Vec::new();
        loop {
            while active.len() < SEARCH_PARALLELISM {
                let Some((position, seed)) = pending.next() else {
                    break;
                };
                let transport = self.transport.clone();
                let decode_gate = self.decode_gate.clone();
                let buffer_slots = self.buffer_slots.clone();
                active.spawn(async move {
                    (
                        position,
                        prepare_candidate(transport, decode_gate, buffer_slots, seed).await,
                    )
                });
            }
            let Some(result) = active.join_next().await else {
                break;
            };
            if let Ok((position, Ok(candidate))) = result {
                completed.push((position, candidate));
            }
        }
        if had_results && completed.is_empty() {
            return Err(
                "検索結果は取得できましたが、表示できる画像を読み込めませんでした。通信状態を確認するか、検索語を変えて再試行してください。"
                    .to_owned(),
            );
        }
        completed.sort_by_key(|(position, _)| *position);
        let mut seen = HashSet::new();
        Ok(completed
            .into_iter()
            .map(|(_, candidate)| candidate)
            .filter(|candidate| seen.insert(candidate.id.clone()))
            .collect())
    }

    pub async fn import_remote(&self, candidate: ImageCandidate) -> Result<ImageAsset, String> {
        self.import_remote_classified(candidate, None)
            .await
            .map_err(RemoteImportError::into_message)
    }

    async fn import_remote_classified(
        &self,
        candidate: ImageCandidate,
        deadline: Option<tokio::time::Instant>,
    ) -> Result<ImageAsset, RemoteImportError> {
        if deadline.is_some_and(|at| tokio::time::Instant::now() >= at) {
            return Err(RemoteImportError::Deadline);
        }
        validate_public_url(&candidate.id).map_err(RemoteImportError::Candidate)?;
        validate_public_url(&candidate.source_url).map_err(RemoteImportError::Candidate)?;
        let acquire = self.buffer_slots.clone().acquire_owned();
        let buffer_permit = if let Some(at) = deadline {
            tokio::time::timeout_at(at, acquire)
                .await
                .map_err(|_| RemoteImportError::Deadline)?
        } else {
            acquire.await
        }
        .map_err(|_| {
            RemoteImportError::Storage(
                "画像処理を続けられません。アプリを再起動してください。".to_owned(),
            )
        })?;
        let resource = if let Some(at) = deadline {
            tokio::time::timeout_at(
                at,
                self.transport
                    .fetch_auto(&candidate.id, MAX_IMAGE_BYTES, at),
            )
            .await
            .map_err(|_| RemoteImportError::Deadline)?
        } else {
            self.transport
                .fetch(&candidate.id, MAX_IMAGE_BYTES)
                .await
                .map_err(FetchError::Candidate)
        };
        let resource = match resource {
            Ok(resource) => resource,
            Err(FetchError::Candidate(message)) => {
                return Err(RemoteImportError::Candidate(message));
            }
            Err(FetchError::Capacity(message)) => {
                return Err(RemoteImportError::Capacity(message));
            }
        };
        if deadline.is_some_and(|at| tokio::time::Instant::now() >= at) {
            return Err(RemoteImportError::Deadline);
        }
        let app_data = self.app_data.clone();
        let directory = self.directory.clone();
        let directory_identity = self.directory_identity.clone();
        let decode_gate = self.decode_gate.clone();
        let storage_lease = self.storage_lease.clone();
        tokio::task::spawn_blocking(move || {
            // Keep the encoded buffer charged even if the invoking future is cancelled.
            let _buffer_permit = buffer_permit;
            let _storage_lease = storage_lease;
            let bytes = resource.bytes;
            let _permit = decode_gate.lock().map_err(|_| {
                RemoteImportError::Storage(
                    "画像処理を続けられません。アプリを再起動してください。".to_owned(),
                )
            })?;
            verify_app_data(&app_data).map_err(RemoteImportError::Storage)?;
            let normalized = normalize_image(&bytes, 1600).map_err(RemoteImportError::Candidate)?;
            save_normalized_image_with(
                &directory,
                &directory_identity,
                normalized,
                Some(candidate.source_url),
                |_| {},
            )
            .map_err(RemoteImportError::Storage)
        })
        .await
        .map_err(|_| {
            RemoteImportError::Storage("画像保存処理を完了できませんでした。".to_owned())
        })?
    }

    /// The path comes only from the native file chooser, not a webview capability.
    pub fn import_local(&self, path: PathBuf) -> Result<ImageAsset, String> {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
        }
        let file = options
            .open(path)
            .map_err(|_| "選択した画像ファイルを開けませんでした。".to_owned())?;
        let metadata = file
            .metadata()
            .map_err(|_| "選択した画像ファイルを確認できませんでした。".to_owned())?;
        if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES as u64 {
            return Err("20MiB以下の画像ファイルを選択してください。".to_owned());
        }
        let _permit = self
            .decode_gate
            .lock()
            .map_err(|_| "画像処理を続けられません。アプリを再起動してください。".to_owned())?;
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "選択した画像ファイルを読み取れませんでした。".to_owned())?;
        verify_app_data(&self.app_data)?;
        save_image(&self.directory, &self.directory_identity, &bytes, None)
    }

    pub fn import_bytes(&self, bytes: &[u8]) -> Result<ImageAsset, String> {
        let _permit = self
            .decode_gate
            .lock()
            .map_err(|_| "画像処理を続けられません。アプリを再起動してください。".to_owned())?;
        verify_app_data(&self.app_data)?;
        save_image(&self.directory, &self.directory_identity, bytes, None)
    }

    pub fn export_image(
        &self,
        image: &ImageAsset,
        pixels_left: &mut u64,
    ) -> Result<Vec<u8>, String> {
        let _permit = self
            .decode_gate
            .lock()
            .map_err(|_| "画像処理を続けられません。アプリを再起動してください。".to_owned())?;
        let read = || -> std::io::Result<Vec<u8>> {
            self.app_data.verify()?;
            let names = managed_image_names([&image.path], &self.directory_identity)?;
            let name = names
                .iter()
                .next()
                .ok_or_else(|| std::io::Error::other("invalid managed image reference"))?;
            let pinned = verified_image_directory(&self.directory, &self.directory_identity)?;
            let file =
                crate::storage::open_managed_image_file(&pinned, std::ffi::OsStr::new(name))?;
            if file.metadata()?.len() > MAX_IMAGE_BYTES as u64 {
                return Err(std::io::Error::other("image too large"));
            }
            let mut bytes = Vec::new();
            file.take(MAX_IMAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        let bytes = read().map_err(|_| {
            "登録画像を読み取れませんでした。画像を含めずに再試行できます。".to_owned()
        })?;
        // Re-encoding removes embedded file metadata as well as normalizing legacy images.
        normalize_image_with_budget(&bytes, 1600, pixels_left)
    }
}

#[cfg(not(unix))]
fn image_storage_lock(directory: &cap_std::fs::Dir) -> std::io::Result<std::fs::File> {
    let name = ".images.lock";
    let mut options = crate::storage::managed_open_options();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use cap_std::fs::OpenOptionsExt;
        // A live lease must prevent replacement of the lock file.
        const FILE_SHARE_READ_WRITE: u32 = 0x0000_0001 | 0x0000_0002;
        options.share_mode(FILE_SHARE_READ_WRITE);
    }
    let (file, created) = match directory.open_with(name, &options) {
        Ok(file) => (file, true),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            options.create_new(false);
            (directory.open_with(name, &options)?, false)
        }
        Err(error) => return Err(error),
    };
    let file = file.into_std();
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(std::io::Error::other(
            "image storage lock is not a regular file",
        ));
    }
    if created {
        file.sync_all()?;
    }
    Ok(file)
}

fn reconcile_images(
    directory: &Path,
    expected_identity: &same_file::Handle,
    references: &HashSet<String>,
) -> std::io::Result<()> {
    let pinned = verified_image_directory(directory, expected_identity)?;
    let referenced_names = managed_image_names(references, expected_identity)?;
    let mut removed = false;
    for name in crate::storage::directory_entries(&pinned)? {
        let path = directory.join(&name);
        let metadata = match pinned.symlink_metadata(&name) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if !metadata.is_file() || !is_managed_image_name(&path) {
            continue;
        }
        if referenced_names.contains(&name) {
            continue;
        }
        match crate::storage::remove_file_in(&pinned, &name) {
            Ok(()) => removed = true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    if removed {
        #[cfg(unix)]
        pinned.into_std_file().sync_all()?;
    }
    Ok(())
}

fn managed_image_names<R: AsRef<str>>(
    references: impl IntoIterator<Item = R>,
    expected_identity: &same_file::Handle,
) -> std::io::Result<HashSet<std::ffi::OsString>> {
    let mut names = HashSet::new();
    // Resolve every legacy parent before deleting anything. Path aliases may name
    // the same directory even when their text differs from its canonical path.
    for reference in references {
        let path = Path::new(reference.as_ref());
        if !is_managed_image_name(path) {
            continue;
        }
        let name = path.file_name().unwrap();
        if path.components().count() == 1 {
            names.insert(name.to_owned());
        } else if path.is_absolute() {
            let parent = open_image_directory(path.parent().unwrap())?;
            let identity = same_file::Handle::from_file(parent.into_std_file())?;
            if &identity == expected_identity {
                names.insert(name.to_owned());
            }
        }
    }
    Ok(names)
}

fn verify_app_data(app_data: &crate::storage::PreparedAppData) -> Result<(), String> {
    app_data
        .verify()
        .map_err(|_| "画像の保存先が変更されています。アプリを再起動してください。".to_owned())
}

fn open_image_directory(directory: &Path) -> std::io::Result<cap_std::fs::Dir> {
    // A readable Unix handle supports fsync; Windows denies delete sharing.
    #[cfg(unix)]
    return std::fs::File::open(directory).map(cap_std::fs::Dir::from_std_file);
    #[cfg(not(unix))]
    cap_std::fs::Dir::open_ambient_dir(directory, cap_std::ambient_authority())
}

fn verified_image_directory(
    directory: &Path,
    expected_identity: &same_file::Handle,
) -> std::io::Result<cap_std::fs::Dir> {
    let pinned = open_image_directory(directory)?;
    let identity = same_file::Handle::from_file(pinned.try_clone()?.into_std_file())?;
    if &identity != expected_identity
        || !std::fs::symlink_metadata(directory)?.is_dir()
        || directory.canonicalize()? != directory
        || same_file::Handle::from_path(directory)? != identity
    {
        return Err(std::io::Error::other(
            "image storage directory was replaced",
        ));
    }
    Ok(pinned)
}

fn is_managed_image_name(path: &Path) -> bool {
    path.extension().and_then(|value| value.to_str()) == Some("png")
        && path
            .file_stem()
            .and_then(|value| value.to_str())
            .and_then(|value| Uuid::parse_str(value).ok())
            .is_some()
}

#[cfg(unix)]
fn restrict_image_permissions(
    directory: &Path,
    expected_identity: &same_file::Handle,
) -> std::io::Result<()> {
    restrict_image_permissions_with(directory, expected_identity, || {})
}

#[cfg(unix)]
fn restrict_image_permissions_with(
    directory: &Path,
    expected_identity: &same_file::Handle,
    checkpoint: impl FnOnce(),
) -> std::io::Result<()> {
    let pinned = verified_image_directory(directory, expected_identity)?;
    checkpoint();
    for name in crate::storage::directory_entries(&pinned)? {
        let metadata = match pinned.symlink_metadata(&name) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        if metadata.is_file() && is_managed_image_name(Path::new(&name)) {
            match crate::storage::restrict_existing_file_in(&pinned, &name) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(())
}

pub(crate) struct CandidateSeed {
    pub(crate) title: String,
    pub(crate) source_url: String,
    pub(crate) image_url: Option<String>,
    pub(crate) thumbnail_url: Option<String>,
}

fn parse_search_response(
    provider: SearchProvider,
    bytes: &[u8],
) -> Result<Vec<CandidateSeed>, String> {
    let value: serde_json::Value = serde_json::from_slice(bytes)
        .map_err(|_| "検索サービスの応答を読み取れませんでした。".to_owned())?;
    let results = value
        .get("results")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "検索サービスの応答形式が正しくありません。".to_owned())?;
    let limit = if provider == SearchProvider::Brave {
        30
    } else {
        10
    };
    Ok(results
        .iter()
        .take(limit)
        .filter_map(|item| {
            let source_url = item.get("url")?.as_str()?.to_owned();
            validate_public_url(&source_url).ok()?;
            let image_url = if provider == SearchProvider::Brave {
                let image = item.pointer("/properties/url")?.as_str()?;
                validate_public_url(image).ok()?;
                Some(image.to_owned())
            } else {
                None
            };
            Some(CandidateSeed {
                title: item
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("画像")
                    .to_owned(),
                source_url,
                image_url,
                thumbnail_url: item
                    .pointer("/thumbnail/src")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
            })
        })
        .collect())
}

async fn prepare_candidate(
    transport: Arc<dyn ImageTransport>,
    decode_gate: Arc<Mutex<()>>,
    buffer_slots: Arc<Semaphore>,
    seed: CandidateSeed,
) -> Result<ImageCandidate, String> {
    let buffer_permit = Arc::new(
        buffer_slots
            .acquire_owned()
            .await
            .map_err(|_| "画像処理を続けられません。アプリを再起動してください。".to_owned())?,
    );
    let (image_url, source_url) = if let Some(image_url) = seed.image_url {
        (image_url, seed.source_url)
    } else {
        let page = transport.fetch(&seed.source_url, MAX_PAGE_BYTES).await?;
        let image_url = representative_image(&page.bytes, &page.final_url)
            .ok_or_else(|| "ページに代表画像がありません。".to_owned())?;
        (image_url, page.final_url)
    };
    let thumbnail_url = seed
        .thumbnail_url
        .filter(|url| validate_public_url(url).is_ok() && url != &image_url);
    let thumbnail = if let Some(thumbnail_url) = thumbnail_url {
        match prepare_preview(
            &transport,
            decode_gate.clone(),
            buffer_permit.clone(),
            &thumbnail_url,
        )
        .await
        {
            Ok(thumbnail) => thumbnail,
            // A broken or inaccessible thumbnail does not make the original unusable.
            // Try only this result's original URL, using the same validation and limits.
            Err(_) => prepare_preview(&transport, decode_gate, buffer_permit, &image_url).await?,
        }
    } else {
        prepare_preview(&transport, decode_gate, buffer_permit, &image_url).await?
    };
    Ok(ImageCandidate {
        id: image_url,
        title: seed.title,
        preview_url: format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(thumbnail)
        ),
        source_url,
    })
}

async fn prepare_preview(
    transport: &Arc<dyn ImageTransport>,
    decode_gate: Arc<Mutex<()>>,
    buffer_permit: Arc<OwnedSemaphorePermit>,
    url: &str,
) -> Result<Vec<u8>, String> {
    let resource = transport.fetch(url, MAX_IMAGE_BYTES).await?;
    tokio::task::spawn_blocking(move || {
        // Cancellation must not release capacity while a blocking decoder owns bytes.
        // The caller also retains the permit between thumbnail and original attempts.
        let _buffer_permit = buffer_permit;
        let bytes = resource.bytes;
        let _permit = decode_gate
            .lock()
            .map_err(|_| "画像処理を続けられません。アプリを再起動してください。".to_owned())?;
        normalize_image(&bytes, 320)
    })
    .await
    .map_err(|_| "画像のプレビューを作成できませんでした。".to_owned())?
}

fn representative_image(bytes: &[u8], page_url: &str) -> Option<String> {
    let base = validate_public_url(page_url).ok()?;
    let html = Html::parse_document(&String::from_utf8_lossy(bytes));
    let selector = Selector::parse("meta").ok()?;
    for property in ["og:image", "twitter:image"] {
        for element in html.select(&selector) {
            let attributes = element.value();
            if attributes
                .attr("property")
                .or_else(|| attributes.attr("name"))
                != Some(property)
            {
                continue;
            }
            let Some(content) = attributes.attr("content") else {
                continue;
            };
            let Ok(url) = base.join(content.trim()) else {
                continue;
            };
            if validate_public_url(url.as_str()).is_ok() {
                return Some(url.to_string());
            }
        }
    }
    None
}

fn normalize_image(bytes: &[u8], max_edge: u32) -> Result<Vec<u8>, String> {
    let mut pixels_left = u64::MAX;
    normalize_image_with_budget(bytes, max_edge, &mut pixels_left)
}

fn normalize_image_with_budget(
    bytes: &[u8],
    max_edge: u32,
    pixels_left: &mut u64,
) -> Result<Vec<u8>, String> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("20MiB以下の画像ファイルを選択してください。".to_owned());
    }
    let format = image::guess_format(bytes)
        .map_err(|_| "画像を読み取れませんでした。PNG・JPEG・WebPに対応しています。".to_owned())?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return Err("PNG・JPEG・WebPの画像を選択してください。".to_owned());
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits.clone());
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "画像サイズを読み取れませんでした。".to_owned())?;
    let (width, height) = decoder.dimensions();
    let pixels = u64::from(width) * u64::from(height);
    if width == 0 || height == 0 || pixels > MAX_PIXELS {
        return Err("画像の画素数が上限（3,200万画素）を超えています。".to_owned());
    }
    *pixels_left = pixels_left.checked_sub(pixels).ok_or_else(|| {
        "画像は合計1億画素まで含められます。画像を含めずにエクスポートしてください。".to_owned()
    })?;
    let orientation = decoder.orientation().map_err(|_| {
        "画像を読み取れませんでした。画像が破損していないか確認してください。".to_owned()
    })?;
    drop(decoder);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let mut decoded = reader.decode().map_err(|_| {
        "画像を読み取れませんでした。画像が破損していないか確認してください。".to_owned()
    })?;
    decoded.apply_orientation(orientation);
    let normalized = if decoded.width() > max_edge || decoded.height() > max_edge {
        decoded.thumbnail(max_edge, max_edge)
    } else {
        decoded
    };
    let mut encoded = Cursor::new(Vec::new());
    normalized
        .write_to(&mut encoded, ImageFormat::Png)
        .map_err(|_| "画像を保存形式に変換できませんでした。".to_owned())?;
    Ok(encoded.into_inner())
}

fn save_image(
    directory: &Path,
    expected_identity: &same_file::Handle,
    bytes: &[u8],
    source_url: Option<String>,
) -> Result<ImageAsset, String> {
    save_image_with(directory, expected_identity, bytes, source_url, |_| {})
}

fn save_image_with(
    directory: &Path,
    expected_identity: &same_file::Handle,
    bytes: &[u8],
    source_url: Option<String>,
    checkpoint: impl FnMut(bool),
) -> Result<ImageAsset, String> {
    let normalized = normalize_image(bytes, 1600)?;
    save_normalized_image_with(
        directory,
        expected_identity,
        normalized,
        source_url,
        checkpoint,
    )
}

fn save_normalized_image_with(
    directory: &Path,
    expected_identity: &same_file::Handle,
    normalized: Vec<u8>,
    source_url: Option<String>,
    mut checkpoint: impl FnMut(bool),
) -> Result<ImageAsset, String> {
    // All creation, synchronization and rollback stay relative to this open directory.
    let pinned = verified_image_directory(directory, expected_identity)
        .map_err(|_| "画像の保存先が変更されています。アプリを再起動してください。".to_owned())?;
    #[cfg(unix)]
    let directory_handle = pinned
        .try_clone()
        .map_err(|_| "画像の保存先を開けませんでした。".to_owned())?
        .into_std_file();
    let unchanged = || -> std::io::Result<bool> {
        Ok(std::fs::symlink_metadata(directory)?.is_dir()
            && directory.canonicalize()? == directory
            && &same_file::Handle::from_path(directory)? == expected_identity)
    };
    if !unchanged().unwrap_or(false) {
        return Err("画像の保存先が変更されています。アプリを再起動してください。".to_owned());
    }
    checkpoint(false);
    let filename = format!("{}.png", Uuid::new_v4());
    let path = directory.join(&filename);
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = pinned
        .open_with(&filename, &options)
        .map(|file| file.into_std())
        .map_err(|_| "画像の保存先を作成できませんでした。".to_owned())?;
    checkpoint(true);
    let sync = || -> std::io::Result<()> {
        #[cfg(unix)]
        directory_handle.sync_all()?;
        Ok(())
    };
    let mut write = || -> std::io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(&normalized)?;
        file.sync_all()?;
        sync()?;
        let saved = same_file::Handle::from_file(file.try_clone()?)?;
        if !unchanged()? || same_file::Handle::from_path(&path)? != saved {
            return Err(std::io::Error::other(
                "image destination changed during save",
            ));
        }
        Ok(())
    };
    if write().is_err() {
        drop(file);
        let _ = crate::storage::remove_file_in(&pinned, std::ffi::OsStr::new(&filename));
        let _ = sync();
        return Err("画像ファイルを保存できませんでした。空き容量を確認してください。".to_owned());
    }
    Ok(ImageAsset {
        path: filename,
        source_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;
    mod connection;

    #[tokio::test]
    async fn cancelled_dns_lookups_keep_capacity_until_the_native_worker_finishes() {
        for cancel in [false, true] {
            let slots = Arc::new(Semaphore::new(1));
            let url = Url::parse("https://example.com/image.png").unwrap();
            let public = SocketAddr::from(([8, 8, 8, 8], 443));
            let (started, started_rx) = tokio::sync::oneshot::channel();
            let (release, wait) = std::sync::mpsc::channel::<()>();
            let first = tokio::spawn({
                let slots = slots.clone();
                let url = url.clone();
                async move {
                    tokio::time::timeout(
                        Duration::from_millis(100),
                        resolve_public_addresses_with(&url, 443, slots, move |_, _| {
                            started.send(()).unwrap();
                            let _ = wait.recv();
                            Ok(vec![public])
                        }),
                    )
                    .await
                }
            });
            tokio::time::timeout(Duration::from_secs(2), started_rx)
                .await
                .unwrap()
                .unwrap();
            if cancel {
                first.abort();
                assert!(first.await.unwrap_err().is_cancelled());
            } else {
                assert!(first.await.unwrap().is_err());
            }
            let extra = tokio::time::timeout(
                Duration::from_millis(100),
                resolve_public_addresses_with(&url, 443, slots.clone(), move |_, _| {
                    Ok(vec![public])
                }),
            )
            .await;
            drop(release); // Always unblock the native worker before asserting.
            assert!(extra.is_ok_and(|result| {
                result.is_err_and(|message| message.contains("名前解決が実行中"))
            }));
            let addresses = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(addresses) =
                        resolve_public_addresses_with(&url, 443, slots.clone(), move |_, _| {
                            Ok(vec![public])
                        })
                        .await
                    {
                        break addresses;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(addresses, vec![public]);
        }
    }

    #[tokio::test]
    async fn auto_dns_waits_for_a_busy_slot_and_uses_it_once_released() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let slots = Arc::new(Semaphore::new(1));
        let held = slots.clone().acquire_owned().await.unwrap();
        let url = Url::parse("https://example.com/image.png").unwrap();
        let public = SocketAddr::from(([8, 8, 8, 8], 443));
        let lookups = Arc::new(AtomicUsize::new(0));
        let count = lookups.clone();
        let lookup = resolve_public_addresses_with_policy(
            &url,
            443,
            slots,
            Some(tokio::time::Instant::now() + Duration::from_secs(1)),
            move |_, _| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(vec![public])
            },
        );
        tokio::pin!(lookup);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut lookup)
                .await
                .is_err()
        );
        assert_eq!(lookups.load(Ordering::SeqCst), 0);
        drop(held);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), lookup)
                .await
                .unwrap()
                .unwrap(),
            vec![public]
        );
        assert_eq!(lookups.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn auto_dns_reports_capacity_when_no_slot_becomes_available() {
        let slots = Arc::new(Semaphore::new(1));
        let _held = slots.clone().acquire_owned().await.unwrap();
        let url = Url::parse("https://example.com/image.png").unwrap();
        let result = resolve_public_addresses_with_policy(
            &url,
            443,
            slots,
            Some(tokio::time::Instant::now() + Duration::from_millis(30)),
            |_, _| panic!("lookup must not start without a DNS slot"),
        )
        .await;
        assert!(matches!(result, Err(FetchError::Capacity(_))));
    }

    #[cfg(unix)]
    #[test]
    fn image_protocol_rejects_a_leaf_replaced_by_a_symlink_after_validation() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let reference = format!("{}.png", Uuid::new_v4());
        let path = service.directory.join(&reference);
        let other = service.directory.join("other-file");
        std::fs::write(&other, b"do not serve").unwrap();
        for method in ["GET", "HEAD"] {
            std::fs::write(&path, png(2, 2)).unwrap();
            let request = tauri::http::Request::builder()
                .method(method)
                .uri(format!("pairrank-image://localhost/{reference}"))
                .body(Vec::new())
                .unwrap();
            let response = service.image_response_with(&request, || {
                std::fs::remove_file(&path).unwrap();
                std::os::unix::fs::symlink("other-file", &path).unwrap();
            });
            assert_eq!(response.status(), tauri::http::StatusCode::FORBIDDEN);
            assert!(response.body().is_empty());
            assert_eq!(std::fs::read(&other).unwrap(), b"do not serve");
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn image_protocol_rejects_a_fifo_replacing_the_leaf_before_opening_it() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let reference = format!("{}.png", Uuid::new_v4());
        let path = service.directory.join(&reference);
        std::fs::write(&path, png(2, 2)).unwrap();
        let request = tauri::http::Request::builder()
            .method("HEAD")
            .uri(format!("pairrank-image://localhost/{reference}"))
            .body(Vec::new())
            .unwrap();
        let response = service.image_response_with(&request, || {
            std::fs::remove_file(&path).unwrap();
            assert!(
                std::process::Command::new("mkfifo")
                    .arg(&path)
                    .status()
                    .unwrap()
                    .success()
            );
        });
        assert_eq!(response.status(), tauri::http::StatusCode::FORBIDDEN);
        assert!(response.body().is_empty());
    }

    #[test]
    fn image_protocol_uses_the_opened_file_size_for_head_requests() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let reference = format!("{}.png", Uuid::new_v4());
        let path = service.directory.join(&reference);
        std::fs::write(&path, png(2, 2)).unwrap();
        let request = tauri::http::Request::builder()
            .method("HEAD")
            .uri(format!("pairrank-image://localhost/{reference}"))
            .body(Vec::new())
            .unwrap();
        let response = service.image_response_with(&request, || {
            std::fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(MAX_IMAGE_BYTES as u64 + 1)
                .unwrap();
        });
        assert_eq!(
            response.status(),
            tauri::http::StatusCode::PAYLOAD_TOO_LARGE
        );
        assert!(response.body().is_empty());
    }

    #[cfg(unix)]
    fn with_ordinary_directory_replacement(check: impl FnOnce(&mut ImageService, &Path, &str)) {
        let app_data = tempfile::tempdir().unwrap();
        let mut service = ImageService::new(app_data.path().to_owned()).unwrap();
        let source = app_data.path().join("source.png");
        let original = png(4, 2);
        std::fs::write(&source, &original).unwrap();
        let image = service.import_local(source.clone()).unwrap();
        let previous = app_data.path().join("previous-images");
        std::fs::rename(&service.directory, &previous).unwrap();
        std::fs::create_dir(&service.directory).unwrap();
        let replacement = service.directory.join(&image.path);
        std::fs::write(&replacement, b"replacement image").unwrap();

        check(&mut service, &source, &image.path);

        assert_eq!(std::fs::read(replacement).unwrap(), b"replacement image");
        assert_eq!(std::fs::read_dir(&service.directory).unwrap().count(), 1);
        assert!(previous.join(image.path).is_file());
        assert_eq!(std::fs::read(source).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn import_rejects_an_ordinary_directory_replacement_before_the_operation() {
        with_ordinary_directory_replacement(|service, source, _| {
            assert!(service.import_local(source.to_owned()).is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn image_protocol_rejects_an_ordinary_directory_replacement_before_the_operation() {
        with_ordinary_directory_replacement(|service, _, reference| {
            for method in ["GET", "HEAD"] {
                let request = tauri::http::Request::builder()
                    .method(method)
                    .uri(format!("pairrank-image://localhost/{reference}"))
                    .body(Vec::new())
                    .unwrap();
                let response = service.image_response(&request);
                assert_eq!(response.status(), tauri::http::StatusCode::FORBIDDEN);
                assert!(response.body().is_empty());
            }
        });
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_preserves_an_ordinary_directory_replacement_before_the_operation() {
        with_ordinary_directory_replacement(|service, _, reference| {
            service.remove_unused_files([reference.to_owned()], &HashSet::new());
        });
    }

    #[cfg(unix)]
    #[test]
    fn reconciliation_rejects_an_ordinary_directory_replacement_before_the_operation() {
        with_ordinary_directory_replacement(|service, _, _| {
            assert!(
                reconcile_images(
                    &service.directory,
                    &service.directory_identity,
                    &HashSet::new(),
                )
                .is_err()
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn remote_import_rejects_an_ordinary_directory_replacement_before_the_operation() {
        with_ordinary_directory_replacement(|images, _, _| {
            let (_directory, _service, transport) = service(
                Ok(Vec::new()),
                vec![resource("https://example.com/image.png", png(3, 2))],
            );
            images.transport = transport.clone();
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let result = runtime.block_on(images.import_remote(ImageCandidate {
                id: "https://example.com/image.png".to_owned(),
                title: "Image".to_owned(),
                preview_url: String::new(),
                source_url: "https://example.com/item".to_owned(),
            }));
            assert!(result.is_err());
            assert_eq!(transport.fetches.lock().unwrap().len(), 1);
        });
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_uses_the_validated_directory_when_its_path_is_replaced_before_unlink() {
        let directory = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let image = service.import_local(source.clone()).unwrap();
        let external_image = external.path().join(&image.path);
        std::fs::write(&external_image, b"external image").unwrap();
        let previous = directory.path().join("previous-images");
        service.remove_unused_files_with([image.path.clone()], &HashSet::new(), || {
            std::fs::rename(&service.directory, &previous).unwrap();
            std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();
        });
        assert_eq!(std::fs::read(external_image).unwrap(), b"external image");
        assert!(!previous.join(image.path).exists());
        assert_eq!(std::fs::read(source).unwrap(), png(2, 2));
    }

    #[cfg(unix)]
    #[test]
    fn startup_preserves_a_replacement_app_data_directory_before_creating_images() {
        use std::os::unix::fs::PermissionsExt;

        for replace_with_link in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let app_data = root.path().join("app-data");
            let previous = root.path().join("previous-app-data");
            std::fs::create_dir(&app_data).unwrap();
            let prepared =
                Arc::new(crate::storage::PreparedAppData::open(app_data.clone()).unwrap());
            let database = crate::database::Database::open(&app_data.join("test.sqlite3")).unwrap();
            let replacement = app_data.join("images");
            let image = replacement.join(format!("{}.png", Uuid::new_v4()));
            let result = ImageService::open_storage_with(prepared, Some(&database), |created| {
                if !created {
                    std::fs::rename(&app_data, &previous).unwrap();
                    if replace_with_link {
                        let target = root.path().join("replacement-app-data");
                        std::fs::create_dir(&target).unwrap();
                        std::os::unix::fs::symlink(target, &app_data).unwrap();
                    }
                    std::fs::create_dir_all(&replacement).unwrap();
                    std::fs::write(&image, b"replacement image").unwrap();
                    std::fs::set_permissions(&image, std::fs::Permissions::from_mode(0o644))
                        .unwrap();
                }
            });

            assert_eq!(std::fs::read(&image).unwrap(), b"replacement image");
            assert_eq!(
                std::fs::metadata(&image).unwrap().permissions().mode() & 0o777,
                0o644
            );
            assert_eq!(std::fs::read_dir(&replacement).unwrap().count(), 1);
            assert!(
                result.is_err(),
                "startup must reject a replacement app-data directory"
            );
        }
    }

    #[cfg(any(unix, windows))]
    fn create_parent_alias(alias: &Path, target: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, alias).unwrap();
        #[cfg(windows)]
        assert!(
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(alias)
                .arg(target)
                .output()
                .unwrap()
                .status
                .success()
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn startup_preserves_a_replacement_parent_alias_during_image_initialization() {
        for images_exist in [false, true] {
            for replace_after_creation in [false, true] {
                let root = tempfile::tempdir().unwrap();
                let parent = root.path().join("original-parent");
                let replacement_parent = root.path().join("replacement-parent");
                let replacement = replacement_parent.join("app-data");
                std::fs::create_dir(&parent).unwrap();
                std::fs::create_dir_all(&replacement).unwrap();
                std::fs::write(replacement.join("keep"), b"replacement directory").unwrap();
                let images = replacement.join("images");
                let image = images.join(format!("{}.png", Uuid::new_v4()));
                if images_exist {
                    std::fs::create_dir(&images).unwrap();
                    std::fs::write(&image, b"replacement image").unwrap();
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        std::fs::set_permissions(&images, std::fs::Permissions::from_mode(0o755))
                            .unwrap();
                        std::fs::set_permissions(&image, std::fs::Permissions::from_mode(0o644))
                            .unwrap();
                    }
                }
                let alias = root.path().join("parent-alias");
                create_parent_alias(&alias, &parent);
                let app_data = Arc::new(
                    crate::storage::PreparedAppData::open(alias.join("app-data")).unwrap(),
                );
                let database = crate::database::Database::open_in(
                    app_data.clone(),
                    std::ffi::OsStr::new("test.sqlite3"),
                )
                .unwrap();
                let result =
                    ImageService::open_storage_with(app_data, Some(&database), |created| {
                        if created == replace_after_creation {
                            #[cfg(unix)]
                            std::fs::remove_file(&alias).unwrap();
                            #[cfg(windows)]
                            std::fs::remove_dir(&alias).unwrap();
                            create_parent_alias(&alias, &replacement_parent);
                        }
                    });

                assert!(
                    result.is_err(),
                    "startup must reject a replacement parent alias"
                );
                assert_eq!(
                    std::fs::read(replacement.join("keep")).unwrap(),
                    b"replacement directory"
                );
                assert_eq!(
                    std::fs::read_dir(&replacement).unwrap().count(),
                    1 + usize::from(images_exist)
                );
                if images_exist {
                    assert_eq!(std::fs::read(&image).unwrap(), b"replacement image");
                    assert_eq!(std::fs::read_dir(&images).unwrap().count(), 1);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        assert_eq!(
                            std::fs::metadata(&images).unwrap().permissions().mode() & 0o777,
                            0o755
                        );
                        assert_eq!(
                            std::fs::metadata(&image).unwrap().permissions().mode() & 0o777,
                            0o644
                        );
                    }
                } else {
                    assert!(!images.exists());
                }
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn startup_rejects_an_images_leaf_replaced_before_its_initial_open() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let image = external.path().join(format!("{}.png", Uuid::new_v4()));
        std::fs::write(&image, b"external image").unwrap();
        let directory = app_data.path().join("images");
        let prepared =
            Arc::new(crate::storage::PreparedAppData::open(app_data.path().to_owned()).unwrap());
        let result = ImageService::open_storage_with(prepared, None, |created| {
            if created {
                std::fs::remove_dir(&directory).unwrap();
                std::os::unix::fs::symlink(external.path(), &directory).unwrap();
            }
        });
        assert!(
            result.is_err(),
            "startup must not adopt a replacement symlink target"
        );
        assert_eq!(std::fs::read(image).unwrap(), b"external image");
    }

    #[cfg(windows)]
    #[test]
    fn startup_rejects_a_configured_images_junction_or_symlink() {
        for junction in [true, false] {
            let app_data = tempfile::tempdir().unwrap();
            let external = tempfile::tempdir().unwrap();
            let directory = app_data.path().join("images");
            let image = external.path().join(format!("{}.png", Uuid::new_v4()));
            std::fs::write(&image, b"external image").unwrap();
            if junction {
                assert!(
                    std::process::Command::new("cmd")
                        .args(["/C", "mklink", "/J"])
                        .arg(&directory)
                        .arg(external.path())
                        .status()
                        .unwrap()
                        .success()
                );
            } else if let Err(error) =
                std::os::windows::fs::symlink_dir(external.path(), &directory)
            {
                if error.kind() == std::io::ErrorKind::PermissionDenied
                    || error.raw_os_error() == Some(1314)
                {
                    eprintln!("skipping symlink case: symbolic-link privilege is unavailable");
                    continue;
                }
                panic!("cannot create directory symlink: {error}");
            }
            let result = ImageService::new(app_data.path().to_owned());
            assert!(
                result.is_err(),
                "startup must reject an images directory link"
            );
            assert_eq!(std::fs::read(image).unwrap(), b"external image");
        }
    }

    #[cfg(unix)]
    #[test]
    fn startup_reconciliation_rejects_a_directory_replaced_before_opening_it() {
        let directory = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let canonical = service.directory.clone();
        let external_file = external.path().join(format!("{}.png", Uuid::new_v4()));
        std::fs::write(&external_file, b"external image").unwrap();
        std::fs::rename(&canonical, directory.path().join("previous-images")).unwrap();
        std::os::unix::fs::symlink(external.path(), &canonical).unwrap();
        assert!(
            reconcile_images(&canonical, &service.directory_identity, &HashSet::new()).is_err()
        );
        assert_eq!(std::fs::read(external_file).unwrap(), b"external image");
    }

    #[cfg(windows)]
    #[test]
    fn a_live_storage_lock_cannot_be_replaced() {
        for already_exists in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let prepared =
                crate::storage::PreparedAppData::open(directory.path().to_owned()).unwrap();
            let path = directory.path().join(".images.lock");
            if already_exists {
                std::fs::write(&path, b"existing lock").unwrap();
            }
            let lease = image_storage_lock(prepared.directory()).unwrap();
            lease.lock_shared().unwrap();
            assert!(std::fs::rename(&path, directory.path().join("previous.lock")).is_err());
            assert!(std::fs::remove_file(&path).is_err());
            let second = image_storage_lock(prepared.directory()).unwrap();
            assert!(matches!(
                second.try_lock(),
                Err(std::fs::TryLockError::WouldBlock)
            ));
            drop(lease);
            second.try_lock().unwrap();
        }
    }

    #[test]
    fn startup_reconciles_interrupted_imports_and_preserves_referenced_and_unmanaged_files() {
        let directory = tempfile::tempdir().unwrap();
        let mut database =
            crate::database::Database::open(&directory.path().join("test.sqlite3")).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let service = ImageService::open(&database).unwrap();
        let current = service.import_local(source.clone()).unwrap();
        let mut legacy = service.import_local(source.clone()).unwrap();
        let orphan = service.import_local(source.clone()).unwrap();
        let current_path = service.directory.join(&current.path);
        let legacy_path = service.directory.join(&legacy.path);
        let orphan_path = service.directory.join(&orphan.path);
        legacy.path = legacy_path.to_str().unwrap().to_owned();
        let unrelated = service.directory.join("user-picture.png");
        std::fs::write(&unrelated, b"unmanaged").unwrap();
        let subdirectory = service.directory.join(format!("{}.png", Uuid::new_v4()));
        std::fs::create_dir(&subdirectory).unwrap();
        #[cfg(unix)]
        let link = {
            let link = service.directory.join(format!("{}.png", Uuid::new_v4()));
            std::os::unix::fs::symlink(&source, &link).unwrap();
            link
        };
        let list = database.create_list("Images".into()).unwrap();
        let list = database
            .add_items(list.id, vec!["Current".into(), "Legacy".into()])
            .unwrap();
        database
            .set_image(list.id, list.items[0].id, Some(current))
            .unwrap();
        database
            .set_image(list.id, list.items[1].id, Some(legacy))
            .unwrap();
        drop(service); // The PNG was flushed but its association never committed.

        let _reopened = ImageService::open(&database).unwrap();
        assert!(!orphan_path.exists());
        assert!(current_path.exists());
        assert!(legacy_path.exists());
        assert!(subdirectory.is_dir());
        #[cfg(unix)]
        assert!(std::fs::symlink_metadata(link).unwrap().is_symlink());
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"unmanaged");
        assert_eq!(std::fs::read(source).unwrap(), png(2, 2));
    }

    #[cfg(unix)]
    #[test]
    fn startup_preserves_legacy_references_through_a_parent_alias_and_removes_orphans() {
        let root = tempfile::tempdir().unwrap();
        let app_data = root.path().join("app-data");
        std::fs::create_dir(&app_data).unwrap();
        let alias = root.path().join("app-alias");
        std::os::unix::fs::symlink(&app_data, &alias).unwrap();
        let mut database = crate::database::Database::open(&app_data.join("test.sqlite3")).unwrap();
        let source = root.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let service = ImageService::open(&database).unwrap();
        let mut referenced = service.import_local(source.clone()).unwrap();
        let orphan = service.import_local(source).unwrap();
        let referenced_path = service.directory.join(&referenced.path);
        let orphan_path = service.directory.join(orphan.path);
        referenced.path = alias
            .join("images")
            .join(&referenced.path)
            .to_str()
            .unwrap()
            .to_owned();
        let list = database.create_list("Images".into()).unwrap();
        let list = database.add_items(list.id, vec!["Item".into()]).unwrap();
        database
            .set_image(list.id, list.items[0].id, Some(referenced))
            .unwrap();
        drop(service);

        let _reopened = ImageService::open(&database).unwrap();
        assert!(
            referenced_path.exists(),
            "a parent alias must preserve the referenced image"
        );
        assert!(!orphan_path.exists());
    }

    #[test]
    fn reconciliation_preserves_images_when_a_legacy_reference_parent_cannot_be_resolved() {
        let app_data = tempfile::tempdir().unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let source = app_data.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let image = service.import_local(source).unwrap();
        let missing = app_data.path().join("missing-alias").join(&image.path);
        let references = HashSet::from([missing.to_str().unwrap().to_owned()]);
        assert!(
            reconcile_images(&service.directory, &service.directory_identity, &references).is_err()
        );
        assert!(service.directory.join(image.path).exists());
    }

    #[test]
    fn startup_defers_reconciliation_while_another_instance_can_associate_images() {
        let directory = tempfile::tempdir().unwrap();
        let mut database =
            crate::database::Database::open(&directory.path().join("test.sqlite3")).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let first = ImageService::open(&database).unwrap();
        let pending = first.import_local(source.clone()).unwrap();
        let orphan = first.import_local(source).unwrap();
        let pending_path = first.directory.join(&pending.path);
        let orphan_path = first.directory.join(&orphan.path);
        let second = ImageService::open(&database).unwrap();
        assert!(pending_path.exists());
        assert!(orphan_path.exists());
        let list = database.create_list("Images".into()).unwrap();
        let list = database.add_items(list.id, vec!["Item".into()]).unwrap();
        database
            .set_image(list.id, list.items[0].id, Some(pending))
            .unwrap();
        drop(first);
        drop(second);

        let _reopened = ImageService::open(&database).unwrap();
        assert!(pending_path.exists());
        assert!(!orphan_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn replacing_the_lock_file_does_not_expose_another_instances_pending_image() {
        let directory = tempfile::tempdir().unwrap();
        let mut database =
            crate::database::Database::open(&directory.path().join("test.sqlite3")).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let first = ImageService::open(&database).unwrap();
        let pending = first.import_local(source).unwrap();
        let pending_path = first.directory.join(&pending.path);
        let replacement = directory.path().join("replacement.lock");
        std::fs::write(&replacement, []).unwrap();
        std::fs::rename(replacement, directory.path().join(".images.lock")).unwrap();

        let second = ImageService::open(&database).unwrap();
        assert!(
            pending_path.exists(),
            "another instance deleted an in-flight image"
        );
        let list = database.create_list("Images".into()).unwrap();
        let list = database.add_items(list.id, vec!["Item".into()]).unwrap();
        database
            .set_image(list.id, list.items[0].id, Some(pending))
            .unwrap();
        drop(first);
        drop(second);
        let _reopened = ImageService::open(&database).unwrap();
        assert!(pending_path.exists());
    }

    #[test]
    fn startup_preserves_all_images_when_database_references_cannot_be_read() {
        let directory = tempfile::tempdir().unwrap();
        let database_path = directory.path().join("test.sqlite3");
        let database = crate::database::Database::open(&database_path).unwrap();
        let service = ImageService::open(&database).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(2, 2)).unwrap();
        let orphan = service.import_local(source).unwrap();
        let orphan_path = service.directory.join(orphan.path);
        drop(service);
        crate::database::test_connection(database_path)
            .unwrap()
            .execute_batch("DROP TABLE items")
            .unwrap();
        assert!(ImageService::open(&database).is_err());
        assert!(orphan_path.exists());
    }

    #[test]
    fn saved_image_reference_is_independent_of_the_storage_directory() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let image = service.import_local(source).unwrap();
        assert_eq!(Path::new(&image.path).components().count(), 1);
        assert!(service.directory.join(&image.path).is_file());
        service.remove_unused_files([image.path.clone()], &HashSet::new());
        assert!(!service.directory.join(&image.path).exists());
    }

    #[test]
    fn managed_image_protocol_serves_imported_pngs_and_rejects_other_paths() {
        use tauri::http::{Request, StatusCode};
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let image = service.import_local(source).unwrap();
        for origin in [
            "pairrank-image://localhost",
            "http://pairrank-image.localhost",
        ] {
            let request = Request::builder()
                .uri(format!("{origin}/{}", image.path))
                .body(Vec::new())
                .unwrap();
            let response = service.image_response(&request);
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["content-type"], "image/png");
            assert_eq!(image::load_from_memory(response.body()).unwrap().width(), 4);
        }
        for reference in [
            "source.png",
            "../source.png",
            "%2e%2e%2fsource.png",
            "/source.png",
        ] {
            let request = Request::builder()
                .uri(format!("pairrank-image://localhost/{reference}"))
                .body(Vec::new())
                .unwrap();
            assert_eq!(
                service.image_response(&request).status(),
                StatusCode::FORBIDDEN
            );
        }
        let uri = format!("pairrank-image://localhost/{}", image.path);
        let head = Request::builder()
            .method("HEAD")
            .uri(&uri)
            .body(Vec::new())
            .unwrap();
        let response = service.image_response(&head);
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.body().is_empty());
        assert!(
            response.headers()["content-length"]
                .to_str()
                .unwrap()
                .parse::<usize>()
                .unwrap()
                > 0
        );
        let post = Request::builder()
            .method("POST")
            .uri(&uri)
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            service.image_response(&post).status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
        std::fs::OpenOptions::new()
            .write(true)
            .open(service.directory.join(&image.path))
            .unwrap()
            .set_len(MAX_IMAGE_BYTES as u64 + 1)
            .unwrap();
        let too_large = Request::builder().uri(&uri).body(Vec::new()).unwrap();
        assert_eq!(
            service.image_response(&too_large).status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        service.remove_unused_files([image.path.clone()], &HashSet::new());
        let missing = Request::builder().uri(uri).body(Vec::new()).unwrap();
        assert_eq!(
            service.image_response(&missing).status(),
            StatusCode::NOT_FOUND
        );
    }

    #[cfg(unix)]
    #[test]
    fn managed_image_protocol_rejects_runtime_hardlink_replacements() {
        use tauri::http::{Request, StatusCode};
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let external = directory.path().join("external.png");
        let original = png(4, 2);
        std::fs::write(&external, &original).unwrap();
        let image = service.import_local(external.clone()).unwrap();
        let managed = service.directory.join(&image.path);
        std::fs::remove_file(&managed).unwrap();
        std::fs::hard_link(&external, &managed).unwrap();

        for method in ["GET", "HEAD"] {
            let request = Request::builder()
                .method(method)
                .uri(format!("pairrank-image://localhost/{}", image.path))
                .body(Vec::new())
                .unwrap();
            let response = service.image_response(&request);
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert!(response.body().is_empty());
        }
        assert_eq!(std::fs::read(&external).unwrap(), original);
        assert_eq!(std::fs::read(&managed).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn import_validation_rejects_runtime_hardlink_replacements() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let external = directory.path().join("external.png");
        let original = png(4, 2);
        std::fs::write(&external, &original).unwrap();
        let image = service.import_local(external.clone()).unwrap();
        assert!(service.validate_import(&image).is_ok());
        let managed = service.directory.join(&image.path);
        std::fs::remove_file(&managed).unwrap();
        std::fs::hard_link(&external, &managed).unwrap();

        assert!(service.validate_import(&image).is_err());
        assert_eq!(std::fs::read(&external).unwrap(), original);
        assert_eq!(std::fs::read(&managed).unwrap(), original);
    }

    #[test]
    fn cleanup_still_accepts_legacy_absolute_managed_references() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let image = service.import_local(source.clone()).unwrap();
        let legacy = service.directory.join(&image.path);
        service.remove_unused_files([legacy.to_str().unwrap().to_owned()], &HashSet::new());
        assert!(!legacy.exists());
        assert!(source.exists());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_accepts_legacy_references_through_a_parent_alias() {
        let directory = tempfile::tempdir().unwrap();
        let app_data = directory.path().join("app-data");
        let service = ImageService::new(app_data.clone()).unwrap();
        let alias = directory.path().join("app-alias");
        std::os::unix::fs::symlink(&app_data, &alias).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let image = service.import_local(source).unwrap();
        let legacy = alias.join("images").join(&image.path);

        assert!(
            service
                .validate_import(&ImageAsset {
                    path: legacy.to_str().unwrap().to_owned(),
                    source_url: None,
                })
                .is_err(),
            "cleanup aliases must not expand import validation"
        );
        for method in ["GET", "HEAD"] {
            let request = tauri::http::Request::builder()
                .method(method)
                .uri(format!(
                    "pairrank-image://localhost/{}",
                    legacy.to_str().unwrap()
                ))
                .body(Vec::new())
                .unwrap();
            assert_eq!(
                service.image_response(&request).status(),
                tauri::http::StatusCode::FORBIDDEN
            );
        }
        service.remove_unused_files([legacy.to_str().unwrap().to_owned()], &HashSet::new());

        assert!(
            !service.directory.join(image.path).exists(),
            "an unused legacy alias must be cleaned"
        );
    }

    #[test]
    fn cleanup_preserves_the_whole_batch_when_a_legacy_parent_cannot_be_resolved() {
        for unresolved_reference in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let service = ImageService::new(directory.path().to_owned()).unwrap();
            let source = directory.path().join("source.png");
            std::fs::write(&source, png(4, 2)).unwrap();
            let first = service.import_local(source.clone()).unwrap();
            let second = service.import_local(source).unwrap();
            let unresolved = directory
                .path()
                .join("missing-parent")
                .join(&second.path)
                .to_str()
                .unwrap()
                .to_owned();
            let mut candidates = vec![first.path.clone(), second.path.clone()];
            let references = if unresolved_reference {
                HashSet::from([unresolved])
            } else {
                // Even valid candidates earlier in the batch must remain untouched.
                candidates.push(unresolved);
                HashSet::new()
            };

            service.remove_unused_files(candidates, &references);

            assert!(service.directory.join(first.path).exists());
            assert!(service.directory.join(second.path).exists());
        }
    }

    #[test]
    fn cleanup_removes_only_regular_managed_candidates() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let unused = service.import_local(source.clone()).unwrap();
        let pending = service.import_local(source).unwrap();
        let unmanaged = service.directory.join("notes.png");
        std::fs::write(&unmanaged, b"unmanaged").unwrap();
        let child_directory = format!("{}.png", Uuid::new_v4());
        std::fs::create_dir(service.directory.join(&child_directory)).unwrap();
        let external = directory.path().join(&unused.path);
        std::fs::write(&external, b"external").unwrap();

        service.remove_unused_files(
            [
                unused.path.clone(),
                unused.path.clone(),
                "notes.png".to_owned(),
                child_directory.clone(),
                external.to_str().unwrap().to_owned(),
            ],
            &HashSet::new(),
        );

        assert!(!service.directory.join(unused.path).exists());
        assert!(service.directory.join(pending.path).exists());
        assert!(service.directory.join(child_directory).is_dir());
        assert_eq!(std::fs::read(unmanaged).unwrap(), b"unmanaged");
        assert_eq!(std::fs::read(external).unwrap(), b"external");
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_preserves_symlink_candidates_and_their_targets() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let target = directory.path().join("external.png");
        std::fs::write(&target, b"external").unwrap();
        let name = format!("{}.png", Uuid::new_v4());
        let link = service.directory.join(&name);
        std::os::unix::fs::symlink(&target, &link).unwrap();

        service.remove_unused_files([name], &HashSet::new());

        assert!(std::fs::symlink_metadata(link).unwrap().is_symlink());
        assert_eq!(std::fs::read(target).unwrap(), b"external");
    }

    #[cfg(unix)]
    #[test]
    fn imports_reject_directory_replacement_between_validation_creation_and_write() {
        for replace_after_creation in [false, true] {
            let app_data = tempfile::tempdir().unwrap();
            let external = tempfile::tempdir().unwrap();
            let service = ImageService::new(app_data.path().to_owned()).unwrap();
            let source = app_data.path().join("source.png");
            let original = png(4, 2);
            std::fs::write(&source, &original).unwrap();
            let previous = service.import_local(source.clone()).unwrap();
            let previous_directory = app_data.path().join("old-images");
            let result = save_image_with(
                &service.directory,
                &service.directory_identity,
                &original,
                None,
                |created| {
                    if created == replace_after_creation {
                        std::fs::rename(&service.directory, &previous_directory).unwrap();
                        std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();
                    }
                },
            );
            assert!(
                result.is_err(),
                "a changed save directory must not produce a committed reference"
            );
            assert_eq!(std::fs::read_dir(external.path()).unwrap().count(), 0);
            assert_eq!(std::fs::read_dir(&previous_directory).unwrap().count(), 1);
            assert!(previous_directory.join(previous.path).is_file());
            assert_eq!(std::fs::read(source).unwrap(), original);
        }
    }

    #[cfg(unix)]
    #[test]
    fn import_rejects_a_replaced_storage_directory_without_writing_outside_it() {
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let source = app_data.path().join("source.png");
        let original = png(4, 2);
        std::fs::write(&source, &original).unwrap();
        let previous = service.import_local(source.clone()).unwrap();
        let previous_directory = app_data.path().join("old-images");
        std::fs::rename(&service.directory, &previous_directory).unwrap();
        std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();

        assert!(service.import_local(source.clone()).is_err());
        assert_eq!(std::fs::read_dir(external.path()).unwrap().count(), 0);
        assert!(previous_directory.join(previous.path).is_file());
        assert_eq!(std::fs::read(source).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn managed_image_protocol_does_not_serve_symlinks_or_a_replaced_storage_directory() {
        use tauri::http::{Request, StatusCode};
        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let filename = format!("{}.png", Uuid::new_v4());
        let source = external.path().join(&filename);
        std::fs::write(&source, png(4, 2)).unwrap();
        let request = Request::builder()
            .uri(format!("pairrank-image://localhost/{filename}"))
            .body(Vec::new())
            .unwrap();
        std::os::unix::fs::symlink(&source, service.directory.join(&filename)).unwrap();
        assert_eq!(
            service.image_response(&request).status(),
            StatusCode::FORBIDDEN
        );
        std::fs::rename(&service.directory, app_data.path().join("old-images")).unwrap();
        std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();
        assert_eq!(
            service.image_response(&request).status(),
            StatusCode::FORBIDDEN
        );
        assert!(source.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn image_references_round_trip_and_delete_inside_non_utf8_storage() {
        use std::os::unix::ffi::OsStringExt;

        let root = tempfile::tempdir().unwrap();
        let app_data = root
            .path()
            .join(std::ffi::OsString::from_vec(b"app-\xff".to_vec()));
        let source = root.path().join("source.png");
        let original = png(4, 2);
        std::fs::write(&source, &original).unwrap();
        let service = ImageService::new(app_data).unwrap();
        let imported = service.import_local(source.clone()).unwrap();
        let saved: ImageAsset =
            serde_json::from_str(&serde_json::to_string(&imported).unwrap()).unwrap();
        assert!(
            saved.path.is_ascii(),
            "the stored reference must not encode the native directory"
        );
        assert!(service.directory.join(&saved.path).is_file());
        let request = tauri::http::Request::builder()
            .uri(format!("pairrank-image://localhost/{}", saved.path))
            .body(Vec::new())
            .unwrap();
        let response = service.image_response(&request);
        assert_eq!(response.status(), tauri::http::StatusCode::OK);
        assert_eq!(image::load_from_memory(response.body()).unwrap().width(), 4);
        service.remove_unused_files([saved.path.clone()], &HashSet::new());
        assert_eq!(std::fs::read_dir(&service.directory).unwrap().count(), 0);
        assert_eq!(std::fs::read(source).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn permission_repair_stays_in_the_pinned_image_directory_after_path_replacement() {
        use std::os::unix::fs::PermissionsExt;

        let app_data = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let name = format!("{}.png", Uuid::new_v4());
        let managed = service.directory.join(&name);
        let unrelated = external.path().join(&name);
        for path in [&managed, &unrelated] {
            std::fs::write(path, b"unchanged image").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let previous = app_data.path().join("previous-images");
        restrict_image_permissions_with(&service.directory, &service.directory_identity, || {
            std::fs::rename(&service.directory, &previous).unwrap();
            std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();
        })
        .unwrap();
        assert_eq!(
            std::fs::metadata(&unrelated).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert_eq!(
            std::fs::metadata(previous.join(&name))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(std::fs::read(unrelated).unwrap(), b"unchanged image");
    }

    #[cfg(unix)]
    #[test]
    fn startup_rejects_hardlinked_images_without_changing_external_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let app_data = tempfile::tempdir().unwrap();
        let directory = app_data.path().join("images");
        std::fs::create_dir(&directory).unwrap();
        let external = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(external.path(), b"external image").unwrap();
        std::fs::set_permissions(external.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
        let linked = directory.join(format!("{}.png", Uuid::new_v4()));
        std::fs::hard_link(external.path(), &linked).unwrap();
        let normal = directory.join(format!("{}.png", Uuid::new_v4()));
        std::fs::write(&normal, png(2, 2)).unwrap();
        std::fs::set_permissions(&normal, std::fs::Permissions::from_mode(0o644)).unwrap();

        let result = ImageService::new(app_data.path().to_owned());
        assert_eq!(
            std::fs::metadata(external.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
        assert!(
            result.is_err(),
            "hardlinked images must not be permission-repaired"
        );
        std::fs::remove_file(linked).unwrap();
        let _service = ImageService::new(app_data.path().to_owned()).unwrap();
        assert_eq!(
            std::fs::metadata(normal).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(std::fs::read(external.path()).unwrap(), b"external image");
    }

    #[cfg(unix)]
    #[test]
    fn newly_imported_images_are_private_and_source_permissions_are_unchanged() {
        use std::os::unix::fs::PermissionsExt;

        let app_data = tempfile::tempdir().unwrap();
        let source = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(source.path(), png(4, 2)).unwrap();
        std::fs::set_permissions(source.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let image = service.import_local(source.path().to_owned()).unwrap();
        assert_eq!(
            std::fs::metadata(&service.directory)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(service.directory.join(&image.path))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(source.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
    }

    #[cfg(unix)]
    #[test]
    fn reopening_image_storage_restricts_only_existing_managed_files() {
        use std::os::unix::fs::PermissionsExt;

        let app_data = tempfile::tempdir().unwrap();
        let images = app_data.path().join("images");
        std::fs::create_dir(&images).unwrap();
        std::fs::set_permissions(&images, std::fs::Permissions::from_mode(0o755)).unwrap();
        let managed = images.join(format!("{}.png", Uuid::new_v4()));
        let source = app_data.path().join("source.png");
        let unrelated = images.join("unmanaged.png");
        for path in [&managed, &source, &unrelated] {
            std::fs::write(path, b"unchanged image").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        std::os::unix::fs::symlink(&source, images.join(format!("{}.png", Uuid::new_v4())))
            .unwrap();
        ImageService::new(app_data.path().to_owned()).unwrap();
        assert_eq!(
            std::fs::metadata(&managed).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(&images).unwrap().permissions().mode() & 0o777,
            0o700
        );
        for path in [&source, &unrelated] {
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o644
            );
        }
        assert_eq!(std::fs::read(managed).unwrap(), b"unchanged image");
    }

    #[derive(Default)]
    struct MemoryCredentials(Mutex<HashMap<CredentialKind, String>>);

    impl CredentialStore for MemoryCredentials {
        fn get(&self, provider: CredentialKind) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(&provider).cloned())
        }

        fn set(&self, provider: CredentialKind, key: &str) -> Result<(), String> {
            let mut keys = self.0.lock().unwrap();
            if key.is_empty() {
                keys.remove(&provider);
            } else {
                keys.insert(provider, key.to_owned());
            }
            Ok(())
        }
    }

    struct MockTransport {
        response: Result<Vec<u8>, String>,
        resources: HashMap<String, Resource>,
        searches: Mutex<Vec<(SearchProvider, String)>>,
        fetches: Mutex<Vec<String>>,
        fetch_delay: Mutex<Duration>,
        blocking_fetch_delay: Mutex<Duration>,
    }

    impl ImageTransport for MockTransport {
        fn search<'a>(
            &'a self,
            provider: SearchProvider,
            _key: &'a str,
            query: &'a str,
        ) -> NetworkFuture<'a, Vec<u8>> {
            self.searches
                .lock()
                .unwrap()
                .push((provider, query.to_owned()));
            Box::pin(async { self.response.clone() })
        }

        fn fetch<'a>(&'a self, url: &'a str, limit: usize) -> NetworkFuture<'a, Resource> {
            Box::pin(async move {
                self.fetches.lock().unwrap().push(url.to_owned());
                let delay = *self.fetch_delay.lock().unwrap();
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                let blocking_delay = *self.blocking_fetch_delay.lock().unwrap();
                if !blocking_delay.is_zero() {
                    std::thread::sleep(blocking_delay);
                }
                validate_public_url(url)?;
                match self.resources.get(url) {
                    Some(resource) if resource.bytes.len() <= limit => Ok(resource.clone()),
                    _ => Err("mock image unavailable".to_owned()),
                }
            })
        }
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let image = image::DynamicImage::new_rgb8(width, height);
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, ImageFormat::Png).unwrap();
        bytes.into_inner()
    }

    fn resource(url: &str, bytes: Vec<u8>) -> (String, Resource) {
        (
            url.to_owned(),
            Resource {
                bytes,
                final_url: url.to_owned(),
            },
        )
    }

    fn service(
        response: Result<Vec<u8>, String>,
        resources: Vec<(String, Resource)>,
    ) -> (tempfile::TempDir, ImageService, Arc<MockTransport>) {
        let directory = tempfile::tempdir().unwrap();
        let transport = Arc::new(MockTransport {
            response,
            resources: resources.into_iter().collect(),
            searches: Mutex::default(),
            fetches: Mutex::default(),
            fetch_delay: Mutex::default(),
            blocking_fetch_delay: Mutex::default(),
        });
        let service = ImageService {
            app_data: Arc::new(
                crate::storage::PreparedAppData::open(directory.path().to_owned()).unwrap(),
            ),
            directory: directory.path().canonicalize().unwrap(),
            directory_identity: Arc::new(
                same_file::Handle::from_file(
                    open_image_directory(directory.path())
                        .unwrap()
                        .into_std_file(),
                )
                .unwrap(),
            ),
            storage_lease: Arc::new(tempfile::tempfile().unwrap()),
            credentials: Arc::new(MemoryCredentials::default()),
            transport: transport.clone(),
            decode_gate: Arc::new(Mutex::new(())),
            buffer_slots: Arc::new(Semaphore::new(MAX_BUFFERED_IMAGES)),
            search_slots: Arc::new(Semaphore::new(MAX_ACTIVE_SEARCHES)),
            settings_slots: Arc::new(Semaphore::new(1)),
            key_write_slots: Arc::new(Semaphore::new(1)),
            local_import_slots: Arc::new(Semaphore::new(1)),
        };
        (directory, service, transport)
    }

    // Establish an already verified credential without using the transport
    // whose ordering, failure or capacity is under test.
    async fn verified_test_key(service: &ImageService, provider: SearchProvider) {
        service
            .set_api_key(provider, "test-key".into())
            .await
            .unwrap();
        let store = service.credentials.as_ref();
        let (probe, _) = Probe::begin(store, provider, None).unwrap();
        probe.finish(store, Ok(())).unwrap();
    }

    #[tokio::test]
    async fn auto_import_uses_search_order_and_falls_back_after_full_image_failure() {
        let response = br#"{"results":[
            {"url":"https://example.com/first","properties":{"url":"https://example.com/first.png"}},
            {"url":"https://example.com/second","properties":{"url":"https://example.com/second.png"}}
        ]}"#;
        let (directory, service, transport) = service(
            Ok(response.to_vec()),
            vec![
                resource("https://example.com/first.png", b"invalid image".to_vec()),
                resource("https://example.com/second.png", png(4, 3)),
            ],
        );
        verified_test_key(&service, SearchProvider::Brave).await;
        let image = service
            .auto_import(SearchProvider::Brave, "sample item".into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            image.source_url.as_deref(),
            Some("https://example.com/second")
        );
        assert!(directory.path().join(&image.path).is_file());
        assert_eq!(
            *transport.fetches.lock().unwrap(),
            [
                "https://example.com/first.png",
                "https://example.com/second.png"
            ]
        );
        assert_eq!(
            *transport.searches.lock().unwrap(),
            [(SearchProvider::Brave, "sample item".to_owned())]
        );
    }

    #[tokio::test]
    async fn auto_import_deadline_stops_slow_ranked_fetches_before_saving() {
        let response = br#"{"results":[
            {"url":"https://example.com/first","properties":{"url":"https://example.com/first.png"}},
            {"url":"https://example.com/second","properties":{"url":"https://example.com/second.png"}}
        ]}"#;
        let (directory, service, transport) = service(
            Ok(response.to_vec()),
            vec![
                resource("https://example.com/first.png", png(2, 2)),
                resource("https://example.com/second.png", png(2, 2)),
            ],
        );
        verified_test_key(&service, SearchProvider::Brave).await;
        *transport.fetch_delay.lock().unwrap() = Duration::from_millis(200);
        let outcome = tokio::time::timeout(
            Duration::from_millis(500),
            service.auto_import_until(
                SearchProvider::Brave,
                "item".into(),
                tokio::time::Instant::now() + Duration::from_millis(30),
            ),
        )
        .await
        .expect("the item deadline must end the slow fetch")
        .unwrap();
        assert!(outcome.is_none());
        assert_eq!(
            *transport.fetches.lock().unwrap(),
            ["https://example.com/first.png"]
        );
        assert!(std::fs::read_dir(directory.path()).unwrap().all(|entry| {
            !entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext == std::ffi::OsStr::new("png"))
        }));
    }

    #[tokio::test]
    async fn auto_import_does_not_start_save_when_fetch_finishes_after_deadline() {
        let (directory, service, transport) = service(
            Ok(br#"{"results":[]}"#.to_vec()),
            vec![resource("https://example.com/image.png", png(2, 2))],
        );
        // An uncooperative fetch can return a complete response after its
        // deadline without yielding to timeout_at. Check again before saving.
        *transport.blocking_fetch_delay.lock().unwrap() = Duration::from_millis(50);
        let candidate = ImageCandidate {
            id: "https://example.com/image.png".into(),
            title: "Image".into(),
            preview_url: String::new(),
            source_url: "https://example.com/page".into(),
        };
        let result = service
            .import_remote_classified(
                candidate,
                Some(tokio::time::Instant::now() + Duration::from_millis(20)),
            )
            .await;
        assert!(matches!(result, Err(RemoteImportError::Deadline)));
        assert!(std::fs::read_dir(directory.path()).unwrap().all(|entry| {
            !entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext == std::ffi::OsStr::new("png"))
        }));
    }

    #[tokio::test]
    async fn auto_search_returns_no_candidates_for_invalid_name_and_propagates_search_failure() {
        let (_directory, service, transport) = service(Err("quota reached".into()), vec![]);
        assert!(
            service
                .auto_import(SearchProvider::Brave, " ".into())
                .await
                .unwrap()
                .is_none()
        );
        assert!(transport.searches.lock().unwrap().is_empty());
        verified_test_key(&service, SearchProvider::Brave).await;
        assert_eq!(
            service
                .auto_import(SearchProvider::Brave, "valid".into())
                .await
                .unwrap_err(),
            "quota reached"
        );
    }

    #[tokio::test]
    async fn auto_ollama_skips_pages_without_an_image() {
        let response = br#"{"results":[
            {"url":"https://example.com/first"},
            {"url":"https://example.com/second"}
        ]}"#;
        let (_directory, service, transport) = service(
            Ok(response.to_vec()),
            vec![
                resource("https://example.com/first", b"<html></html>".to_vec()),
                resource(
                    "https://example.com/second",
                    br#"<meta property="og:image" content="/image.png">"#.to_vec(),
                ),
                resource("https://example.com/image.png", png(3, 3)),
            ],
        );
        verified_test_key(&service, SearchProvider::Ollama).await;
        let image = service
            .auto_import(SearchProvider::Ollama, "item".into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            image.source_url.as_deref(),
            Some("https://example.com/second")
        );
        assert_eq!(
            *transport.fetches.lock().unwrap(),
            [
                "https://example.com/first",
                "https://example.com/second",
                "https://example.com/image.png"
            ]
        );
    }

    #[tokio::test]
    async fn auto_import_stops_on_persistent_image_processing_failure() {
        let (_directory, service, _) = service(
            Ok(br#"{"results":[{"url":"https://example.com/page","properties":{"url":"https://example.com/image.png"}}]}"#.to_vec()),
            vec![resource("https://example.com/image.png", png(2, 2))],
        );
        verified_test_key(&service, SearchProvider::Brave).await;
        let gate = service.decode_gate.clone();
        assert!(
            std::thread::spawn(move || {
                let _held = gate.lock().unwrap();
                panic!("poison image processing lock");
            })
            .join()
            .is_err()
        );
        assert!(
            service
                .auto_import(SearchProvider::Brave, "image".into())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn auto_import_stops_instead_of_skipping_candidates_on_dns_capacity() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct BusyTransport(Arc<AtomicUsize>);
        impl ImageTransport for BusyTransport {
            fn search<'a>(
                &'a self,
                _: SearchProvider,
                _: &'a str,
                _: &'a str,
            ) -> NetworkFuture<'a, Vec<u8>> {
                Box::pin(async {
                    Ok(br#"{"results":[
                        {"url":"https://example.com/one","properties":{"url":"https://example.com/one.png"}},
                        {"url":"https://example.com/two","properties":{"url":"https://example.com/two.png"}}
                    ]}"#.to_vec())
                })
            }

            fn fetch<'a>(&'a self, _: &'a str, _: usize) -> NetworkFuture<'a, Resource> {
                Box::pin(async { panic!("auto import must use capacity-aware fetch") })
            }

            fn fetch_auto<'a>(
                &'a self,
                _: &'a str,
                _: usize,
                _: tokio::time::Instant,
            ) -> AutoFetchFuture<'a> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Box::pin(async {
                    Err(FetchError::Capacity(
                        "画像URLの名前解決が実行中です。".into(),
                    ))
                })
            }
        }

        let (_directory, mut service, _) = service(Ok(Vec::new()), vec![]);
        let fetches = Arc::new(AtomicUsize::new(0));
        service.transport = Arc::new(BusyTransport(fetches.clone()));
        verified_test_key(&service, SearchProvider::Brave).await;
        let error = service
            .auto_import(SearchProvider::Brave, "item".into())
            .await
            .unwrap_err();
        assert!(error.contains("名前解決が実行中"));
        assert_eq!(fetches.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cancelled_searches_keep_capacity_until_the_keyring_workers_finish() {
        struct BlockingCredentials {
            blocked_kind: CredentialKind,
            started: tokio::sync::mpsc::UnboundedSender<()>,
            waits: Mutex<Vec<std::sync::mpsc::Receiver<()>>>,
        }
        impl CredentialStore for BlockingCredentials {
            fn get(&self, kind: CredentialKind) -> Result<Option<String>, String> {
                let wait = if kind == self.blocked_kind {
                    self.waits.lock().unwrap().pop()
                } else {
                    None
                };
                if let Some(wait) = wait {
                    self.started.send(()).unwrap();
                    let _ = wait.recv();
                }
                if kind == CredentialKind::OpenAiSettings {
                    return Ok(None);
                }
                if kind == CredentialKind::ApiKey(SearchProvider::Openai) {
                    return Err("mock API-key read denied".into());
                }
                if let CredentialKind::SearchVerification(provider) = kind {
                    return Ok(Some(verification::verified_key_marker(
                        provider, "test-key",
                    )));
                }
                Ok(Some("test-key".into()))
            }
            fn set(&self, _: CredentialKind, _: &str) -> Result<(), String> {
                Ok(())
            }
        }
        for (provider, blocked_kind) in [
            (
                SearchProvider::Brave,
                CredentialKind::ApiKey(SearchProvider::Brave),
            ),
            (SearchProvider::Openai, CredentialKind::OpenAiSettings),
            (
                SearchProvider::Openai,
                CredentialKind::ApiKey(SearchProvider::Openai),
            ),
        ] {
            let (_directory, mut service, _) = service(Ok(br#"{"results":[]}"#.to_vec()), vec![]);
            let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
            let (releases, waits): (Vec<_>, Vec<_>) =
                (0..2).map(|_| std::sync::mpsc::channel()).unzip();
            service.credentials = Arc::new(BlockingCredentials {
                blocked_kind,
                started,
                waits: Mutex::new(waits),
            });
            let service = Arc::new(service);
            for _ in 0..2 {
                let search = tokio::spawn({
                    let service = service.clone();
                    async move { service.search(provider, "image".into()).await }
                });
                tokio::time::timeout(Duration::from_secs(2), starts.recv())
                    .await
                    .unwrap()
                    .unwrap();
                search.abort();
                assert!(search.await.unwrap_err().is_cancelled());
            }
            let extra = tokio::time::timeout(
                Duration::from_millis(100),
                service.search(provider, "another".into()),
            )
            .await;
            drop(releases); // Release workers even if the capacity assertion fails.
            assert!(extra.is_ok_and(|result| {
                result.is_err_and(|message| message.contains("画像検索が実行中"))
            }));
            let candidates = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(candidates) =
                        service.search(SearchProvider::Brave, "later".into()).await
                    {
                        break candidates;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(candidates.is_empty());
        }
    }

    #[tokio::test]
    async fn cancelled_settings_reads_keep_capacity_until_the_keyring_worker_finishes() {
        struct BlockingCredentials {
            started: tokio::sync::mpsc::UnboundedSender<()>,
            release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        }
        impl CredentialStore for BlockingCredentials {
            fn get(&self, _provider: CredentialKind) -> Result<Option<String>, String> {
                let wait = self.release.lock().unwrap().take();
                if let Some(wait) = wait {
                    self.started.send(()).unwrap();
                    let _ = wait.recv();
                }
                Ok(None)
            }
            fn set(&self, _provider: CredentialKind, _key: &str) -> Result<(), String> {
                Ok(())
            }
        }
        for catalog in [false, true] {
            let (_directory, mut service, _) = service(Ok(Vec::new()), vec![]);
            let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
            let (release, wait) = std::sync::mpsc::channel();
            service.credentials = Arc::new(BlockingCredentials {
                started,
                release: Mutex::new(Some(wait)),
            });
            let service = Arc::new(service);
            let first = tokio::spawn({
                let service = service.clone();
                async move {
                    if catalog {
                        service.openai_models().await.map(|_| ())
                    } else {
                        service.settings().await.map(|_| ())
                    }
                }
            });
            tokio::time::timeout(Duration::from_secs(2), starts.recv())
                .await
                .unwrap()
                .unwrap();
            first.abort();
            assert!(first.await.unwrap_err().is_cancelled());
            let extra = tokio::time::timeout(Duration::from_millis(100), service.settings()).await;
            drop(release); // Also releases the worker if any later assertion fails.
            assert!(
                extra.is_ok_and(|result| result.is_err_and(|message| message.contains("実行中")))
            );
            let settings = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(settings) = service.settings().await {
                        break settings;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(!settings.brave_configured && !settings.ollama_configured);
        }
    }

    #[tokio::test]
    async fn cancelled_key_writes_keep_shared_capacity_until_the_keyring_worker_finishes() {
        struct BlockingCredentials {
            keys: MemoryCredentials,
            started: tokio::sync::mpsc::UnboundedSender<()>,
            release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
        }
        impl CredentialStore for BlockingCredentials {
            fn get(&self, provider: CredentialKind) -> Result<Option<String>, String> {
                self.keys.get(provider)
            }
            fn set(&self, provider: CredentialKind, key: &str) -> Result<(), String> {
                let wait = self.release.lock().unwrap().take();
                if let Some(wait) = wait {
                    self.started.send(()).unwrap();
                    let _ = wait.recv();
                }
                self.keys.set(provider, key)
            }
        }
        for (provider, key, next_provider, next_key) in [
            (
                SearchProvider::Brave,
                "saved-key",
                SearchProvider::Ollama,
                "",
            ),
            (
                SearchProvider::Ollama,
                "",
                SearchProvider::Brave,
                "saved-key",
            ),
        ] {
            let (_directory, mut service, _) = service(Ok(Vec::new()), vec![]);
            let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
            let (release, wait) = std::sync::mpsc::channel();
            let keys = MemoryCredentials::default();
            keys.set(
                CredentialKind::ApiKey(SearchProvider::Ollama),
                "original-key",
            )
            .unwrap();
            service.credentials = Arc::new(BlockingCredentials {
                keys,
                started,
                release: Mutex::new(Some(wait)),
            });
            let service = Arc::new(service);
            let first = tokio::spawn({
                let service = service.clone();
                async move { service.set_api_key(provider, key.to_owned()).await }
            });
            tokio::time::timeout(Duration::from_secs(2), starts.recv())
                .await
                .unwrap()
                .unwrap();
            first.abort();
            assert!(first.await.unwrap_err().is_cancelled());
            let extra = tokio::time::timeout(
                Duration::from_millis(100),
                service.set_api_key(next_provider, next_key.to_owned()),
            )
            .await;
            drop(release); // Release the worker even if the capacity assertion fails.
            assert!(
                extra.is_ok_and(
                    |result| result.is_err_and(|message| message.contains("保存が実行中"))
                )
            );
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if service
                        .set_api_key(next_provider, next_key.to_owned())
                        .await
                        .is_ok()
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let settings = service.settings().await.unwrap();
            assert!(settings.brave_configured);
            assert!(!settings.ollama_configured);
        }
    }

    #[tokio::test]
    async fn settings_preserve_the_healthy_provider_when_the_other_key_cannot_be_read() {
        struct PartlyReadableCredentials(SearchProvider);
        impl CredentialStore for PartlyReadableCredentials {
            fn get(&self, provider: CredentialKind) -> Result<Option<String>, String> {
                if provider == CredentialKind::ApiKey(self.0) {
                    Err("keyring read failed".into())
                } else if matches!(
                    provider,
                    CredentialKind::ApiKey(SearchProvider::Brave | SearchProvider::Ollama)
                ) {
                    Ok(Some("healthy-secret".into()))
                } else if let CredentialKind::SearchVerification(provider) = provider {
                    Ok(Some(verification::verified_key_marker(
                        provider,
                        "healthy-secret",
                    )))
                } else {
                    Ok(None)
                }
            }
            fn set(&self, _provider: CredentialKind, _key: &str) -> Result<(), String> {
                Ok(())
            }
        }
        for unreadable in [SearchProvider::Brave, SearchProvider::Ollama] {
            let (_directory, mut service, _) = service(Ok(br#"{"results":[]}"#.to_vec()), vec![]);
            service.credentials = Arc::new(PartlyReadableCredentials(unreadable));
            let settings = service.settings().await.unwrap();
            let healthy = if unreadable == SearchProvider::Brave {
                SearchProvider::Ollama
            } else {
                SearchProvider::Brave
            };
            assert_eq!(settings.brave_configured, healthy == SearchProvider::Brave);
            assert_eq!(
                settings.ollama_configured,
                healthy == SearchProvider::Ollama
            );
            assert_eq!(settings.default_provider, healthy);
            assert_eq!(
                settings.errors,
                HashMap::from([(unreadable, "keyring read failed".to_owned())])
            );
            assert!(
                !serde_json::to_string(&settings)
                    .unwrap()
                    .contains("healthy-secret")
            );
            assert!(service.search(healthy, "image".into()).await.is_ok());
        }
    }

    #[tokio::test]
    async fn unreadable_openai_settings_do_not_disable_healthy_search_providers() {
        struct BrokenOpenAiSettings {
            denied: bool,
            keys: MemoryCredentials,
        }
        impl CredentialStore for BrokenOpenAiSettings {
            fn get(&self, kind: CredentialKind) -> Result<Option<String>, String> {
                if self.denied && kind == CredentialKind::OpenAiSettings {
                    Err("OpenAI settings access denied".into())
                } else {
                    self.keys.get(kind)
                }
            }
            fn set(&self, kind: CredentialKind, value: &str) -> Result<(), String> {
                self.keys.set(kind, value)
            }
        }
        for denied in [false, true] {
            let (_directory, mut service, transport) =
                service(Ok(br#"{"results":[]}"#.to_vec()), vec![]);
            let keys = MemoryCredentials::default();
            keys.set(CredentialKind::OpenAiSettings, "corrupt saved settings")
                .unwrap();
            for provider in [
                SearchProvider::Brave,
                SearchProvider::Ollama,
                SearchProvider::Openai,
            ] {
                keys.set(CredentialKind::ApiKey(provider), "healthy-secret")
                    .unwrap();
                if provider != SearchProvider::Openai {
                    let (probe, _) = Probe::begin(&keys, provider, None).unwrap();
                    probe.finish(&keys, Ok(())).unwrap();
                }
            }
            let credentials = Arc::new(BrokenOpenAiSettings { denied, keys });
            service.credentials = credentials.clone();
            let settings = service.settings().await.unwrap();
            assert!(settings.brave_configured && settings.ollama_configured);
            assert!(!settings.openai_configured);
            assert_eq!(settings.errors.len(), 1);
            assert!(settings.errors.contains_key(&SearchProvider::Openai));
            for provider in [SearchProvider::Brave, SearchProvider::Ollama] {
                assert!(service.search(provider, "image".into()).await.is_ok());
            }
            let error = service
                .search(SearchProvider::Openai, "image".into())
                .await
                .unwrap_err();
            assert!(!error.is_empty());
            assert_eq!(transport.searches.lock().unwrap().len(), 2);
            assert_eq!(
                credentials
                    .keys
                    .get(CredentialKind::OpenAiSettings)
                    .unwrap(),
                Some("corrupt saved settings".into())
            );
            assert!(
                !serde_json::to_string(&settings)
                    .unwrap()
                    .contains("healthy-secret")
            );
        }
    }

    #[tokio::test]
    async fn successful_credential_mutations_do_not_depend_on_follow_up_keyring_reads() {
        struct UnreadableCredentials(MemoryCredentials);
        impl CredentialStore for UnreadableCredentials {
            fn get(&self, provider: CredentialKind) -> Result<Option<String>, String> {
                if matches!(
                    provider,
                    CredentialKind::ApiKey(SearchProvider::Brave | SearchProvider::Ollama)
                ) {
                    Err("keyring read failed".to_owned())
                } else {
                    Ok(None)
                }
            }

            fn set(&self, provider: CredentialKind, key: &str) -> Result<(), String> {
                self.0.set(provider, key)
            }
        }
        let (_directory, mut service, _) = service(Ok(Vec::new()), vec![]);
        let credentials = Arc::new(UnreadableCredentials(MemoryCredentials::default()));
        service.credentials = credentials.clone();
        for provider in [SearchProvider::Brave, SearchProvider::Ollama] {
            assert!(
                service
                    .set_api_key(provider, "saved-key".to_owned())
                    .await
                    .is_ok()
            );
            assert_eq!(
                credentials
                    .0
                    .get(CredentialKind::ApiKey(provider))
                    .unwrap()
                    .as_deref(),
                Some("saved-key")
            );
            assert!(service.set_api_key(provider, String::new()).await.is_ok());
            assert_eq!(
                credentials.0.get(CredentialKind::ApiKey(provider)).unwrap(),
                None
            );
        }
        let settings = service.settings().await.unwrap();
        assert!(!settings.brave_configured && !settings.ollama_configured);
        assert_eq!(
            settings.errors,
            HashMap::from([
                (SearchProvider::Brave, "keyring read failed".to_owned()),
                (SearchProvider::Ollama, "keyring read failed".to_owned()),
            ])
        );
    }

    #[tokio::test]
    async fn checking_settings_never_reads_or_deletes_legacy_credentials() {
        let store =
            crate::CredentialHarness::new_with_legacy_only(false, "provider-a", "legacy-dummy");
        let directory = tempfile::tempdir().unwrap();
        let start = || {
            let data = crate::storage::PreparedAppData::open(directory.path().to_owned()).unwrap();
            ImageService::open_with_credentials(
                Arc::new(data),
                None,
                Arc::new(store.reopen()),
                |_| {},
            )
            .unwrap()
        };
        let service = start();
        assert_eq!(store.legacy_accesses(), 0);
        let settings = service.settings().await.unwrap();
        assert!(settings.errors.is_empty());
        assert!(!settings.brave_configured);
        assert_eq!(store.legacy_accesses(), 0);
        assert_eq!(store.item_count(), 1);
        service
            .set_api_key(SearchProvider::Brave, "new-dummy".into())
            .await
            .unwrap();
        assert!(service.settings().await.unwrap().brave_configured);
        service
            .set_api_key(SearchProvider::Brave, String::new())
            .await
            .unwrap();
        drop(service);
        let settings = start().settings().await.unwrap();
        assert!(settings.errors.is_empty());
        assert!(!settings.brave_configured);
        assert_eq!(store.item_count(), 1);
        assert_eq!(store.legacy_accesses(), 0);
        assert_eq!(
            store.legacy_only_value("provider-a").as_deref(),
            Some("legacy-dummy")
        );
    }

    #[tokio::test]
    async fn credentials_can_be_saved_switched_and_removed_without_returning_secrets() {
        let (_directory, service, _) = service(Ok(Vec::new()), vec![]);
        let settings = service.settings().await.unwrap();
        assert!(!settings.brave_configured && !settings.ollama_configured);
        assert_eq!(settings.default_provider, SearchProvider::Brave);
        service
            .set_api_key(SearchProvider::Ollama, "ollama-secret".to_owned())
            .await
            .unwrap();
        let settings = service.settings().await.unwrap();
        assert_eq!(settings.default_provider, SearchProvider::Ollama);
        service
            .set_api_key(SearchProvider::Brave, "brave-secret".to_owned())
            .await
            .unwrap();
        let settings = service.settings().await.unwrap();
        assert_eq!(settings.default_provider, SearchProvider::Brave);
        let serialized = serde_json::to_string(&settings).unwrap();
        assert!(!serialized.contains("secret"));
        assert!(serialized.contains("braveConfigured"));
        service
            .set_api_key(SearchProvider::Brave, String::new())
            .await
            .unwrap();
        let settings = service.settings().await.unwrap();
        assert!(!settings.brave_configured);
        assert_eq!(settings.default_provider, SearchProvider::Ollama);
        assert!(
            service
                .set_api_key(SearchProvider::Brave, "key\ninjected".to_owned())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn openai_settings_survive_a_new_service_and_failed_model_discovery() {
        let (_directory, service, transport) = service(Ok(Vec::new()), vec![]);
        service
            .save_openai_settings(Some("unlisted-model".into()), Some(OpenAiAuthMode::Api))
            .await
            .unwrap();
        assert!(service.openai_models().await.is_err());
        let directory = tempfile::tempdir().unwrap();
        let mut restarted = ImageService::new(directory.path().to_path_buf()).unwrap();
        restarted.credentials = service.credentials.clone();
        let settings = restarted.settings().await.unwrap();
        assert_eq!(settings.openai_model, "unlisted-model");
        assert_eq!(settings.openai_auth_mode, OpenAiAuthMode::Api);
        assert!(!settings.openai_configured);
        assert!(transport.searches.lock().unwrap().is_empty());
        assert!(
            restarted
                .save_openai_settings(Some(" ".into()), Some(OpenAiAuthMode::Chatgpt))
                .await
                .is_err()
        );
        assert_eq!(
            restarted.settings().await.unwrap().openai_model,
            "unlisted-model"
        );
        restarted
            .set_api_key(SearchProvider::Openai, "test-api-secret".into())
            .await
            .unwrap();
        let settings = restarted.settings().await.unwrap();
        assert!(settings.openai_configured);
        assert_eq!(settings.default_provider, SearchProvider::Openai);
        assert!(
            !serde_json::to_string(&settings)
                .unwrap()
                .contains("test-api-secret")
        );
    }

    #[tokio::test]
    async fn openai_manual_and_bulk_failures_never_use_another_provider_or_billing_method() {
        let (_directory, service, transport) = service(Ok(br#"{"results":[]}"#.to_vec()), vec![]);
        service
            .set_api_key(SearchProvider::Brave, "brave-secret".into())
            .await
            .unwrap();
        service
            .set_api_key(SearchProvider::Ollama, "ollama-secret".into())
            .await
            .unwrap();
        service
            .set_api_key(SearchProvider::Openai, "api-secret".into())
            .await
            .unwrap();
        service
            .save_openai_settings(Some("saved-model".into()), Some(OpenAiAuthMode::Chatgpt))
            .await
            .unwrap();
        assert!(
            service
                .search(SearchProvider::Openai, "image".into())
                .await
                .is_err()
        );
        assert!(
            service
                .auto_import(SearchProvider::Openai, "image".into())
                .await
                .is_err()
        );
        let settings = service.settings().await.unwrap();
        assert_eq!(settings.openai_model, "saved-model");
        assert_eq!(settings.openai_auth_mode, OpenAiAuthMode::Chatgpt);
        assert!(!settings.openai_configured);
        assert!(settings.brave_configured && settings.ollama_configured);
        assert!(transport.searches.lock().unwrap().is_empty());
        assert!(transport.fetches.lock().unwrap().is_empty());
        assert_eq!(
            service
                .credentials
                .get(CredentialKind::ApiKey(SearchProvider::Openai))
                .unwrap()
                .as_deref(),
            Some("api-secret")
        );
    }

    #[tokio::test]
    async fn structured_openai_images_use_existing_validation_deduplication_and_import() {
        let image_url = "https://images.example.test/image.png";
        let source_url = "https://example.test/source";
        let invalid_url = "https://images.example.test/not-an-image";
        let (_directory, service, transport) = service(
            Ok(Vec::new()),
            vec![
                resource(image_url, png(10, 10)),
                resource(invalid_url, b"not an image".to_vec()),
            ],
        );
        let response = serde_json::json!({"output": [
            {"type": "message", "content": [{"text": "https://images.example.test/ignore.png"}]},
            {"type": "web_search_call", "status": "completed", "results": [
                {"type": "image_result", "image_url": invalid_url, "source_website_url": source_url},
                {"type": "image_result", "image_url": image_url, "source_website_url": source_url, "caption": "image"},
                {"type": "image_result", "image_url": image_url, "source_website_url": source_url},
                {"type": "image_result", "image_url": "http://127.0.0.1/private", "source_website_url": source_url}
            ]}
        ]});
        let seeds = crate::openai::image_results(&response, "saved-model").unwrap();
        let candidates = service.prepare_candidates(seeds).await.unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].id, image_url);
        assert_eq!(candidates[0].source_url, source_url);
        assert!(
            candidates[0]
                .preview_url
                .starts_with("data:image/png;base64,")
        );
        let image = service.import_remote(candidates[0].clone()).await.unwrap();
        assert_eq!(image.source_url.as_deref(), Some(source_url));
        assert!(service.directory.join(&image.path).is_file());
        assert!(transport.searches.lock().unwrap().is_empty());
        assert!(
            transport
                .fetches
                .lock()
                .unwrap()
                .iter()
                .all(|url| url == image_url || url == invalid_url)
        );
    }

    #[tokio::test]
    async fn openai_previews_fall_back_to_original_after_thumbnail_fetch_or_decode_failure() {
        let image_url = "https://images.example.test/original.png";
        let thumbnail_url = "https://images.example.test/thumbnail.png";
        let source_url = "https://example.test/source";
        for thumbnail_bytes in [None, Some(b"not an image".to_vec())] {
            let mut resources = vec![resource(image_url, png(640, 320))];
            if let Some(bytes) = thumbnail_bytes {
                resources.push(resource(thumbnail_url, bytes));
            }
            let (_directory, service, transport) = service(Ok(Vec::new()), resources);
            let response = serde_json::json!({"output": [{
                "type": "web_search_call", "status": "completed", "results": [{
                    "type": "image_result", "image_url": image_url,
                    "thumbnail_url": thumbnail_url, "source_website_url": source_url,
                    "caption": "original survives"
                }]
            }]});
            let seeds = crate::openai::image_results(&response, "saved-model").unwrap();
            let candidates = service.prepare_candidates(seeds).await.unwrap();
            assert_eq!(candidates.len(), 1);
            assert_eq!(candidates[0].id, image_url);
            assert_eq!(candidates[0].source_url, source_url);
            assert_eq!(candidates[0].title, "original survives");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(
                    candidates[0]
                        .preview_url
                        .strip_prefix("data:image/png;base64,")
                        .unwrap(),
                )
                .unwrap();
            let decoded = image::load_from_memory(&bytes).unwrap();
            assert_eq!((decoded.width(), decoded.height()), (320, 160));
            assert_eq!(
                *transport.fetches.lock().unwrap(),
                vec![thumbnail_url, image_url]
            );
            assert_eq!(
                service.buffer_slots.available_permits(),
                MAX_BUFFERED_IMAGES
            );
            assert!(transport.searches.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn previews_do_not_fetch_original_when_thumbnail_succeeds_or_retry_the_same_url() {
        let image_url = "https://images.example.test/original.png";
        let thumbnail_url = "https://images.example.test/thumbnail.png";
        for (thumbnail, resources, expected_url, succeeds) in [
            (
                Some(thumbnail_url),
                vec![resource(thumbnail_url, png(4, 3))],
                thumbnail_url,
                true,
            ),
            (
                Some(image_url),
                vec![resource(image_url, png(4, 3))],
                image_url,
                true,
            ),
            (Some(image_url), vec![], image_url, false),
            (None, vec![], image_url, false),
            (
                Some("http://127.0.0.1/private.png"),
                vec![resource(image_url, png(4, 3))],
                image_url,
                true,
            ),
        ] {
            let (_directory, service, transport) = service(Ok(Vec::new()), resources);
            let candidates = service
                .prepare_candidates(vec![CandidateSeed {
                    title: "image".to_owned(),
                    source_url: "https://example.test/source".to_owned(),
                    image_url: Some(image_url.to_owned()),
                    thumbnail_url: thumbnail.map(str::to_owned),
                }])
                .await;
            assert_eq!(candidates.is_ok(), succeeds);
            assert_eq!(*transport.fetches.lock().unwrap(), vec![expected_url]);
            assert_eq!(
                service.buffer_slots.available_permits(),
                MAX_BUFFERED_IMAGES
            );
        }
    }

    #[tokio::test]
    async fn failed_previews_are_errors_but_empty_searches_are_successful() {
        let image_url = "https://images.example.test/original.png";
        let thumbnail_url = "https://images.example.test/thumbnail.png";
        let (_directory, service, transport) = service(Ok(Vec::new()), vec![]);
        let error = service
            .prepare_candidates(vec![CandidateSeed {
                title: "image".to_owned(),
                source_url: "https://example.test/source".to_owned(),
                image_url: Some(image_url.to_owned()),
                thumbnail_url: Some(thumbnail_url.to_owned()),
            }])
            .await
            .unwrap_err();
        assert!(error.contains("検索結果は取得できました"));
        assert!(error.contains("画像を読み込めませんでした"));
        assert!(!error.contains("mock"));
        assert!(!error.contains(image_url));
        assert_eq!(
            *transport.fetches.lock().unwrap(),
            vec![thumbnail_url, image_url]
        );
        assert!(service.prepare_candidates(vec![]).await.unwrap().is_empty());
        assert_eq!(
            service.buffer_slots.available_permits(),
            MAX_BUFFERED_IMAGES
        );
    }

    #[test]
    fn provider_requests_follow_the_api_contract_and_keep_credentials_in_headers() {
        let client = client_builder().build().unwrap();
        let brave =
            search_request(&client, SearchProvider::Brave, "test-secret", "猫 & 犬").unwrap();
        assert_eq!(brave.method(), reqwest::Method::GET);
        assert_eq!(brave.url().host_str(), Some("api.search.brave.com"));
        assert_eq!(brave.url().path(), "/res/v1/images/search");
        let query: HashMap<_, _> = brave.url().query_pairs().into_owned().collect();
        assert_eq!(query.get("q").unwrap(), "猫 & 犬");
        assert_eq!(query.get("count").unwrap(), "30");
        assert_eq!(query.get("safesearch").unwrap(), "strict");
        assert_eq!(
            brave.headers().get("x-subscription-token").unwrap(),
            "test-secret"
        );
        assert!(!brave.url().as_str().contains("test-secret"));
        let ollama = search_request(&client, SearchProvider::Ollama, "test-secret", "猫").unwrap();
        assert_eq!(ollama.method(), reqwest::Method::POST);
        assert_eq!(ollama.url().as_str(), "https://ollama.com/api/web_search");
        let body: serde_json::Value =
            serde_json::from_slice(ollama.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body, serde_json::json!({"query": "猫", "max_results": 10}));
        assert_eq!(
            ollama.headers().get("authorization").unwrap(),
            "Bearer test-secret"
        );
        assert!(ollama.headers().get("x-subscription-token").is_none());
        assert!(brave.headers().get("authorization").is_none());
    }

    #[tokio::test]
    async fn brave_results_have_safe_previews_keep_order_and_skip_invalid_images() {
        let response = serde_json::json!({"results": [
            {"title": "First", "url": "https://example.com/first", "properties": {"url": "https://example.com/first.png"}, "thumbnail": {"src": "https://example.com/thumb.png"}},
            {"title": "Missing", "url": "https://example.com/missing", "properties": {"url": "https://example.com/missing.png"}},
            {"title": "Second", "url": "https://example.com/second", "properties": {"url": "https://example.com/second.png"}},
            {"title": "Private", "url": "https://example.com/private", "properties": {"url": "http://127.0.0.1/image"}},
            {"title": "Duplicate", "url": "https://example.com/first", "properties": {"url": "https://example.com/first.png"}, "thumbnail": {"src": "https://example.com/thumb.png"}}
        ]});
        let (_directory, service, transport) = service(
            Ok(serde_json::to_vec(&response).unwrap()),
            vec![
                resource("https://example.com/thumb.png", png(640, 320)),
                resource("https://example.com/second.png", png(8, 4)),
            ],
        );
        verified_test_key(&service, SearchProvider::Brave).await;
        let results = service
            .search(SearchProvider::Brave, "  猫  ".to_owned())
            .await
            .unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title, "First");
        assert_eq!(results[1].title, "Second");
        assert_eq!(results[0].id, "https://example.com/first.png");
        let preview = results[0]
            .preview_url
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(preview)
            .unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (320, 160));
        assert_eq!(
            *transport.searches.lock().unwrap(),
            vec![(SearchProvider::Brave, "猫".to_owned())]
        );
    }

    #[tokio::test]
    async fn ollama_reads_page_metadata_and_skips_inaccessible_pages() {
        let response = serde_json::json!({"results": [
            {"title":"Open Graph", "url":"https://example.com/first"},
            {"title":"Twitter", "url":"https://example.com/path/second"},
            {"title":"No image", "url":"https://example.com/empty"},
            {"title":"Unavailable", "url":"https://example.com/missing"}
        ]});
        let (_directory, service, _) = service(Ok(serde_json::to_vec(&response).unwrap()), vec![
            resource("https://example.com/first", br#"<meta name="twitter:image" content="/fallback.png"><meta property="og:image" content="/first.png">"#.to_vec()),
            resource("https://example.com/path/second", br#"<meta name="twitter:image" content="../second.png">"#.to_vec()),
            resource("https://example.com/empty", b"<p>No image</p>".to_vec()),
            resource("https://example.com/first.png", png(2, 2)),
            resource("https://example.com/second.png", png(2, 2)),
        ]);
        verified_test_key(&service, SearchProvider::Ollama).await;
        let results = service
            .search(SearchProvider::Ollama, "猫".to_owned())
            .await
            .unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].id, "https://example.com/first.png");
        assert_eq!(results[1].id, "https://example.com/second.png");
    }

    #[tokio::test]
    async fn missing_key_invalid_query_and_api_errors_do_not_switch_provider() {
        let (_directory, service, transport) = service(Err("API unavailable".to_owned()), vec![]);
        assert!(
            service
                .search(SearchProvider::Brave, "猫".to_owned())
                .await
                .unwrap_err()
                .contains("APIキー")
        );
        verified_test_key(&service, SearchProvider::Ollama).await;
        assert!(
            service
                .search(SearchProvider::Ollama, " ".to_owned())
                .await
                .is_err()
        );
        assert_eq!(
            service
                .search(SearchProvider::Ollama, "猫".to_owned())
                .await
                .unwrap_err(),
            "API unavailable"
        );
        assert_eq!(
            *transport.searches.lock().unwrap(),
            vec![(SearchProvider::Ollama, "猫".to_owned())]
        );
        assert!(
            check_search_status(StatusCode::UNAUTHORIZED)
                .unwrap_err()
                .contains("認証")
        );
        assert!(
            check_search_status(StatusCode::TOO_MANY_REQUESTS)
                .unwrap_err()
                .contains("利用上限")
        );
        assert!(check_search_status(StatusCode::FOUND).is_err());
    }

    #[test]
    fn url_and_redirect_checks_reject_private_networks_and_non_http_protocols() {
        for url in [
            "file:///etc/passwd",
            "data:image/png;base64,aA==",
            "http://localhost/image",
            "http://LOCALHOST./image",
            "http://service.local/image",
            "http://127.0.0.1/image",
            "http://2130706433/image",
            "http://10.0.0.1/image",
            "http://100.64.0.1/image",
            "http://169.254.169.254/latest",
            "http://172.16.0.1/image",
            "http://192.168.1.1/image",
            "http://[::1]/image",
            "http://[::ffff:127.0.0.1]/image",
            "http://[fc00::1]/image",
            "https://example.com:8443/image",
            "https://user:secret@example.com/image",
        ] {
            assert!(validate_public_url(url).is_err(), "accepted {url}");
        }
        let base = validate_public_url("https://example.com/images/item").unwrap();
        assert_eq!(
            redirected_url(&base, "../new.png").unwrap().as_str(),
            "https://example.com/new.png"
        );
        assert!(redirected_url(&base, "http://127.0.0.1/image").is_err());
        assert!(is_public_ip("8.8.8.8".parse().unwrap()));
        assert!(is_public_ip("2606:4700:4700::1111".parse().unwrap()));
        for address in [
            "198.18.0.1",
            "192.0.2.1",
            "203.0.113.1",
            "2001:db8::1",
            "2002:7f00:1::",
        ] {
            assert!(!is_public_ip(address.parse().unwrap()));
        }
    }

    #[test]
    fn metadata_extraction_resolves_urls_and_falls_back_from_unsafe_og_image() {
        let page = br#"<meta property="og:image" content="http://127.0.0.1/secret"><meta name="twitter:image" content="//cdn.example.com/a.png?x=1&amp;y=2">"#;
        assert_eq!(
            representative_image(page, "https://example.com/item").unwrap(),
            "https://cdn.example.com/a.png?x=1&y=2"
        );
        assert!(representative_image(b"<p>none</p>", "https://example.com/item").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn local_import_rejects_a_fifo_without_waiting_for_a_writer() {
        use std::os::unix::fs::OpenOptionsExt;

        let directory = tempfile::tempdir().unwrap();
        let service = Arc::new(ImageService::new(directory.path().to_owned()).unwrap());
        let source = directory.path().join("photo.png");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&source)
                .status()
                .unwrap()
                .success()
        );
        let (sender, receiver) = std::sync::mpsc::channel();
        let worker_service = service.clone();
        let worker_source = source.clone();
        let worker = std::thread::spawn(move || {
            sender
                .send(worker_service.import_local(worker_source))
                .unwrap();
        });
        let response = receiver.recv_timeout(Duration::from_secs(2));
        let finished_without_writer = response.is_ok();
        // Release a regressed blocking open before reporting the failed assertion.
        let writer = (!finished_without_writer).then(|| {
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32)
                .open(&source)
                .unwrap()
        });
        let result = response
            .or_else(|_| receiver.recv_timeout(Duration::from_secs(2)))
            .unwrap();
        worker.join().unwrap();
        drop(writer);
        assert!(
            finished_without_writer,
            "local import waited for a FIFO writer"
        );
        assert_eq!(
            result.unwrap_err(),
            "20MiB以下の画像ファイルを選択してください。"
        );
        assert_eq!(std::fs::read_dir(&service.directory).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn local_import_follows_a_user_selected_symlink_without_changing_its_source() {
        let directory = tempfile::tempdir().unwrap();
        let service = ImageService::new(directory.path().to_owned()).unwrap();
        let source = tempfile::NamedTempFile::new().unwrap();
        let original = png(4, 2);
        std::fs::write(source.path(), &original).unwrap();
        let selected = directory.path().join("photo.png");
        std::os::unix::fs::symlink(source.path(), &selected).unwrap();

        let asset = service.import_local(selected.clone()).unwrap();
        let imported = image::open(service.directory.join(asset.path)).unwrap();
        assert_eq!((imported.width(), imported.height()), (4, 2));
        assert_eq!(std::fs::read(source.path()).unwrap(), original);
        assert!(std::fs::symlink_metadata(selected).unwrap().is_symlink());
    }

    #[test]
    fn local_import_is_normalized_and_never_changes_source_file() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        let source = directory.path().join("source.png");
        let original = png(1800, 900);
        std::fs::write(&source, &original).unwrap();
        let asset = service.import_local(source.clone()).unwrap();
        assert_ne!(service.directory.join(&asset.path), source);
        assert!(asset.source_url.is_none());
        assert_eq!(std::fs::read(source).unwrap(), original);
        let normalized = image::open(service.directory.join(asset.path)).unwrap();
        assert_eq!((normalized.width(), normalized.height()), (1600, 800));
        let tiny = image::load_from_memory(&normalize_image(&png(2, 1), 320).unwrap()).unwrap();
        assert_eq!((tiny.width(), tiny.height()), (2, 1));
    }

    #[test]
    fn export_pixel_budget_rejects_before_decoding_corrupt_pixels() {
        let mut bytes = png(3, 2);
        let idat = bytes.windows(4).position(|chunk| chunk == b"IDAT").unwrap();
        bytes.truncate(idat + 4);
        let decoder = ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Png)
            .into_decoder()
            .unwrap();
        assert_eq!(decoder.dimensions(), (3, 2));
        assert!(normalize_image(&bytes, 320).is_err());

        let mut pixels_left = 5;
        assert_eq!(
            normalize_image_with_budget(&bytes, 320, &mut pixels_left).unwrap_err(),
            "画像は合計1億画素まで含められます。画像を含めずにエクスポートしてください。"
        );
        assert_eq!(pixels_left, 5);
    }

    #[test]
    fn export_pixel_budget_counts_source_pixels_before_resizing() {
        let mut pixels_left = 1_300;
        let normalized = normalize_image_with_budget(&png(40, 30), 2, &mut pixels_left).unwrap();
        assert_eq!(pixels_left, 100);
        let resized = image::load_from_memory(&normalized).unwrap();
        assert!(resized.width() <= 2 && resized.height() <= 2);
    }

    #[test]
    fn export_images_share_a_pixel_budget_and_preserve_remaining_capacity_on_rejection() {
        let (_directory, service, _) = service(Ok(Vec::new()), vec![]);
        let first = service.import_bytes(&png(3, 2)).unwrap();
        let second = service.import_bytes(&png(2, 2)).unwrap();
        let third = service.import_bytes(&png(1, 3)).unwrap();
        let mut pixels_left = 9;
        service.export_image(&first, &mut pixels_left).unwrap();
        assert_eq!(pixels_left, 3);
        assert_eq!(
            service.export_image(&second, &mut pixels_left).unwrap_err(),
            "画像は合計1億画素まで含められます。画像を含めずにエクスポートしてください。"
        );
        assert_eq!(pixels_left, 3);
        service.export_image(&third, &mut pixels_left).unwrap();
        assert_eq!(pixels_left, 0);
    }

    #[tokio::test]
    async fn remote_import_keeps_attribution_and_failures_preserve_existing_images() {
        let (directory, service, _) = service(
            Ok(Vec::new()),
            vec![resource("https://example.com/image.png", png(3, 2))],
        );
        let candidate = ImageCandidate {
            id: "https://example.com/image.png".to_owned(),
            title: "Image".to_owned(),
            preview_url: String::new(),
            source_url: "https://example.com/item".to_owned(),
        };
        let asset = service.import_remote(candidate.clone()).await.unwrap();
        assert_eq!(
            asset.source_url.as_deref(),
            Some("https://example.com/item")
        );
        assert!(service.directory.join(&asset.path).exists());
        let mut missing = candidate;
        missing.id = "https://example.com/missing.png".to_owned();
        assert!(service.import_remote(missing).await.is_err());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        assert!(service.directory.join(&asset.path).exists());
    }

    #[test]
    fn invalid_unsupported_and_oversized_images_are_rejected_without_creating_files() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        assert!(
            save_image(
                &service.directory,
                &service.directory_identity,
                b"<svg></svg>",
                None
            )
            .is_err()
        );
        assert!(normalize_image(b"GIF89a", 320).is_err());
        assert!(normalize_image(&vec![0; MAX_IMAGE_BYTES + 1], 320).is_err());
        assert!(
            service
                .import_local(directory.path().join("missing.png"))
                .is_err()
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
        assert!(
            parse_search_response(SearchProvider::Brave, br#"{"error":"invalid key"}"#).is_err()
        );
        assert!(parse_search_response(SearchProvider::Brave, b"broken json").is_err());
    }
    #[tokio::test]
    async fn concurrent_search_limit_covers_completed_previews_until_the_whole_search_finishes() {
        struct SlowTailTransport {
            started: tokio::sync::mpsc::UnboundedSender<()>,
            release: Arc<Semaphore>,
        }
        impl ImageTransport for SlowTailTransport {
            fn search<'a>(
                &'a self,
                _: SearchProvider,
                _: &'a str,
                _: &'a str,
            ) -> NetworkFuture<'a, Vec<u8>> {
                Box::pin(async {
                    Ok(serde_json::to_vec(&serde_json::json!({"results": [
                        {"url": "https://example.com/fast", "properties": {"url": "https://example.com/fast.png"}},
                        {"url": "https://example.com/slow", "properties": {"url": "https://example.com/slow.png"}}
                    ]})).unwrap())
                })
            }
            fn fetch<'a>(&'a self, url: &'a str, _: usize) -> NetworkFuture<'a, Resource> {
                Box::pin(async move {
                    self.started.send(()).unwrap();
                    if url.ends_with("slow.png") {
                        self.release.acquire().await.unwrap().forget();
                    }
                    Ok(Resource {
                        bytes: png(4, 2),
                        final_url: url.into(),
                    })
                })
            }
        }
        let (_directory, mut service, _) = service(Ok(Vec::new()), vec![]);
        let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
        let release = Arc::new(Semaphore::new(0));
        service.transport = Arc::new(SlowTailTransport {
            started,
            release: release.clone(),
        });
        verified_test_key(&service, SearchProvider::Brave).await;
        let service = Arc::new(service);
        let mut pending = Vec::new();
        for _ in 0..2 {
            let service = service.clone();
            pending.push(tokio::spawn(async move {
                service.search(SearchProvider::Brave, "image".into()).await
            }));
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            for _ in 0..4 {
                starts.recv().await.unwrap();
            }
        })
        .await
        .unwrap();
        // The fast previews have released their encoded-buffer permits, while
        // the two slow candidates keep their searches (and completed outputs) alive.
        tokio::time::timeout(Duration::from_secs(2), async {
            while service.buffer_slots.available_permits() != MAX_BUFFERED_IMAGES - 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let extra = tokio::time::timeout(
            Duration::from_millis(100),
            service.search(SearchProvider::Brave, "another".into()),
        )
        .await;
        release.add_permits(10);
        for search in pending {
            assert_eq!(search.await.unwrap().unwrap().len(), 2);
        }
        assert!(
            extra.is_ok_and(|result| result.is_err_and(|message| message.contains("画像検索")))
        );
        assert_eq!(
            service
                .search(SearchProvider::Brave, "later".into())
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn shared_budgets_bound_fetch_buffers_and_decodes_across_searches_and_imports() {
        struct ParallelTransport {
            response: Vec<u8>,
            bytes: Vec<u8>,
            fetched: tokio::sync::mpsc::UnboundedSender<()>,
        }
        impl ImageTransport for ParallelTransport {
            fn search<'a>(
                &'a self,
                _: SearchProvider,
                _: &'a str,
                _: &'a str,
            ) -> NetworkFuture<'a, Vec<u8>> {
                Box::pin(async { Ok(self.response.clone()) })
            }
            fn fetch<'a>(&'a self, url: &'a str, _: usize) -> NetworkFuture<'a, Resource> {
                Box::pin(async move {
                    self.fetched.send(()).unwrap();
                    Ok(Resource {
                        bytes: self.bytes.clone(),
                        final_url: url.into(),
                    })
                })
            }
        }
        let (directory, mut service, _) = service(Ok(Vec::new()), vec![]);
        let (fetched, mut fetches) = tokio::sync::mpsc::unbounded_channel();
        service.transport = Arc::new(ParallelTransport {
            response: serde_json::to_vec(
                &serde_json::json!({ "results": (0..4).map(|n| serde_json::json!({
                "url": format!("https://example.com/{n}"),
                "properties": { "url": format!("https://example.com/{n}.png") }
            })).collect::<Vec<_>>() }),
            )
            .unwrap(),
            bytes: png(4, 2),
            fetched,
        });
        verified_test_key(&service, SearchProvider::Brave).await;
        let source = directory.path().join("source.png");
        std::fs::write(&source, png(4, 2)).unwrap();
        let gate = service.decode_gate.clone();
        let (occupied, occupied_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let decoder = std::thread::spawn(move || {
            let _permit = gate.lock().unwrap();
            occupied.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        occupied_rx.recv().unwrap();
        let service = Arc::new(service);
        let mut searches = Vec::new();
        for _ in 0..2 {
            let service = service.clone();
            searches.push(tokio::spawn(async move {
                service.search(SearchProvider::Brave, "image".into()).await
            }));
        }
        let remote_service = service.clone();
        let remote = tokio::spawn(async move {
            remote_service
                .import_remote(ImageCandidate {
                    id: "https://example.com/import.png".into(),
                    title: "Image".into(),
                    preview_url: String::new(),
                    source_url: "https://example.com/import".into(),
                })
                .await
        });
        let local_service = service.clone();
        let local = tokio::task::spawn_blocking(move || local_service.import_local(source));
        let network_parallel = tokio::time::timeout(Duration::from_secs(2), async {
            for _ in 0..4 {
                fetches.recv().await.unwrap();
            }
        })
        .await
        .is_ok();
        let buffers_bounded = tokio::time::timeout(Duration::from_millis(100), fetches.recv())
            .await
            .is_err();
        let waited_for_budget = searches.iter().all(|search| !search.is_finished())
            && !remote.is_finished()
            && !local.is_finished();
        release.send(()).unwrap();
        decoder.join().unwrap();
        assert!(
            network_parallel,
            "up to four images must fetch in parallel while decoding is occupied"
        );
        assert!(
            buffers_bounded,
            "additional image bodies must not queue ahead of decoding"
        );
        assert!(
            waited_for_budget,
            "search previews and both imports must share the decode budget"
        );
        for search in searches {
            assert_eq!(search.await.unwrap().unwrap().len(), 4);
        }
        assert!(
            service
                .directory
                .join(remote.await.unwrap().unwrap().path)
                .exists()
        );
        assert!(
            service
                .directory
                .join(local.await.unwrap().unwrap().path)
                .exists()
        );
    }
    #[tokio::test]
    async fn cancelling_a_search_keeps_its_buffers_reserved_until_blocking_decodes_finish() {
        let urls: Vec<_> = (0..4)
            .map(|id| format!("https://example.com/{id}.png"))
            .collect();
        let response = serde_json::to_vec(&serde_json::json!({
            "results": urls.iter().map(|url| serde_json::json!({
                "url": url, "properties": { "url": url }
            })).collect::<Vec<_>>()
        }))
        .unwrap();
        let (_directory, service, transport) = service(
            Ok(response),
            urls.iter().map(|url| resource(url, png(4, 2))).collect(),
        );
        verified_test_key(&service, SearchProvider::Brave).await;
        let gate = service.decode_gate.clone();
        let (occupied, occupied_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let decoder = std::thread::spawn(move || {
            let _permit = gate.lock().unwrap();
            occupied.send(()).unwrap();
            release_rx.recv().unwrap();
        });
        occupied_rx.recv().unwrap();
        let service = Arc::new(service);
        let first_service = service.clone();
        let first = tokio::spawn(async move {
            first_service
                .search(SearchProvider::Brave, "old".into())
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while transport.fetches.lock().unwrap().len() < 4 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        let next =
            tokio::spawn(async move { service.search(SearchProvider::Brave, "new".into()).await });
        let bounded_after_cancel = tokio::time::timeout(Duration::from_millis(100), async {
            while transport.fetches.lock().unwrap().len() == 4 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .is_err();
        release.send(()).unwrap();
        decoder.join().unwrap();
        assert!(
            bounded_after_cancel,
            "cancelling the async caller must not free capacity still used by a blocking worker"
        );
        assert_eq!(next.await.unwrap().unwrap().len(), 4);
        assert_eq!(transport.fetches.lock().unwrap().len(), 8);
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_does_not_follow_a_replaced_images_directory_outside_app_data() {
        let app_data = tempfile::tempdir().unwrap();
        let service = ImageService::new(app_data.path().to_owned()).unwrap();
        let external = tempfile::tempdir().unwrap();
        let filename = format!("{}.png", Uuid::new_v4());
        let original = external.path().join(&filename);
        std::fs::write(&original, b"external image").unwrap();
        std::fs::remove_dir(&service.directory).unwrap();
        std::os::unix::fs::symlink(external.path(), &service.directory).unwrap();
        service.remove_unused_files(
            [service
                .directory
                .join(filename)
                .to_str()
                .unwrap()
                .to_owned()],
            &HashSet::new(),
        );
        assert_eq!(std::fs::read(original).unwrap(), b"external image");
    }

    fn jpeg_with_orientation(orientation: u8) -> Vec<u8> {
        let pixels = image::RgbImage::from_fn(32, 16, |x, y| {
            image::Rgb(match (x < 16, y < 8) {
                (true, true) => [255, 0, 0],
                (false, true) => [0, 255, 0],
                (true, false) => [0, 0, 255],
                (false, false) => [255, 255, 0],
            })
        });
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 100)
            .encode_image(&pixels)
            .unwrap();
        // APP1 Exif: little-endian TIFF with one SHORT Orientation (0x0112) entry.
        let mut oriented = vec![0xff, 0xd8, 0xff, 0xe1, 0, 34];
        oriented.extend_from_slice(b"Exif\0\0II\x2a\0\x08\0\0\0");
        oriented.extend_from_slice(b"\x01\0\x12\x01\x03\0\x01\0\0\0");
        oriented.extend_from_slice(&[orientation, 0, 0, 0, 0, 0, 0, 0]);
        oriented.extend_from_slice(&jpeg[2..]);
        oriented
    }

    #[test]
    fn local_jpeg_import_applies_exif_rotation_and_reflection_before_discarding_metadata() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        for (orientation, dimensions, expected) in [
            (
                6,
                (16, 32),
                [[0, 0, 255], [255, 0, 0], [255, 255, 0], [0, 255, 0]],
            ),
            (
                2,
                (32, 16),
                [[0, 255, 0], [255, 0, 0], [255, 255, 0], [0, 0, 255]],
            ),
        ] {
            let source = directory.path().join(format!("oriented-{orientation}.jpg"));
            let bytes = jpeg_with_orientation(orientation);
            std::fs::write(&source, &bytes).unwrap();
            let imported = service.import_local(source.clone()).unwrap();
            let decoded = image::open(service.directory.join(imported.path))
                .unwrap()
                .to_rgb8();
            assert_eq!(decoded.dimensions(), dimensions);
            let (width, height) = dimensions;
            for ((x, y), color) in [
                (width / 4, height / 4),
                (3 * width / 4, height / 4),
                (width / 4, 3 * height / 4),
                (3 * width / 4, 3 * height / 4),
            ]
            .into_iter()
            .zip(expected)
            {
                let actual = decoded.get_pixel(x, y).0;
                assert!(
                    actual
                        .into_iter()
                        .zip(color)
                        .all(|(actual, expected)| actual.abs_diff(expected) < 20),
                    "orientation {orientation}: expected {color:?}, got {actual:?}"
                );
            }
            assert_eq!(std::fs::read(source).unwrap(), bytes);
        }
    }

    #[cfg(unix)]
    struct RestorePermissions {
        path: PathBuf,
        original: std::fs::Permissions,
    }

    #[cfg(unix)]
    impl RestorePermissions {
        fn write_only_directory(path: &Path) -> Option<Self> {
            use std::os::unix::fs::PermissionsExt;
            let original = std::fs::metadata(path).unwrap().permissions();
            let restore = Self {
                path: path.to_owned(),
                original,
            };
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o300)).unwrap();
            match std::fs::File::open(path) {
                Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => Some(restore),
                Ok(_) => {
                    eprintln!(
                        "skipping directory permission-failure scenario: this user bypasses Unix mode bits"
                    );
                    None
                }
                Err(error) => panic!("unexpected directory permission error: {error}"),
            }
        }
    }

    #[cfg(unix)]
    impl Drop for RestorePermissions {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.path, self.original.clone());
        }
    }

    #[cfg(unix)]
    #[test]
    fn import_rejects_unsynced_directory_entries_and_removes_only_the_new_file() {
        let (directory, service, _) = service(Ok(Vec::new()), vec![]);
        let source = tempfile::NamedTempFile::new().unwrap();
        let original = png(4, 2);
        std::fs::write(source.path(), &original).unwrap();
        let existing = service.import_local(source.path().to_owned()).unwrap();
        let Some(permissions) = RestorePermissions::write_only_directory(directory.path()) else {
            return;
        };
        let result = service.import_local(source.path().to_owned());
        drop(permissions);
        assert!(
            result.is_err(),
            "an import must fail before association if its directory entry cannot be synced"
        );
        assert!(service.directory.join(&existing.path).exists());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        assert_eq!(std::fs::read(source.path()).unwrap(), original);
    }
}
