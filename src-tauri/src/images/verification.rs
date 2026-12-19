//! Verification is private to the OS store. A probe replaces the previous
//! success before making a request. Only its own attempt may publish a result.
use super::{CredentialKind, CredentialStore, OpenAiAuthMode, SearchProvider};
use crate::openai::OpenAiSettings;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest;
use serde::Deserialize;
use uuid::Uuid;

pub(crate) const CONNECTION_CHANGED: &str =
    "接続設定が変更されました。もう一度疎通テストを実行してください。";
const UNVERIFIED: &str = "画像検索の設定で疎通テストを実行してください。";
const STORE_ERROR: &str = "疎通テストの結果を保存できませんでした。";
const AUTH_REJECTIONS: &[&str] = &[
    "検索サービスの認証に失敗しました。APIキーを確認してください。",
    "OpenAIのAPIキーを認証できませんでした。APIキーを確認して保存し直してください。",
    "ChatGPTの接続を認証できませんでした。接続し直してください。",
    "ChatGPTの接続が失効しました。サインインし直してください。",
    "ChatGPTのクライアント登録が無効です。新しいアカウントとして接続してください。",
    "ChatGPTプランの使用が選択したアカウント・ワークスペースまたはポリシーで制限されています。利用条件をアカウント・ワークスペースの管理者に確認してください。",
    "ChatGPTプランの接続経路が利用を許可されていません。アプリの更新・対応状況を確認してください。",
    "ChatGPTの接続を更新できません。サインインし直してください。",
    "ChatGPTプランの使用許可がなくなりました。接続し直してください。",
    "ChatGPTプランの使用権限を確認できませんでした。選択したアカウントとアプリの接続・許可設定を確認してください。",
    "ChatGPTプランの利用が権限・ポリシーまたは提供地域の制限で許可されませんでした。選択したアカウント・ワークスペースとアプリの利用許可を確認してください。",
];

pub(crate) fn is_connection_error(message: &str) -> bool {
    matches!(
        message,
        CONNECTION_CHANGED
            | UNVERIFIED
            | super::catalog::SELECT_MODEL
            | "選択した検索サービスのAPIキーを設定してください。"
            | "先にChatGPTに接続してください。"
            | "OSの資格情報ストアから資格情報を取得できませんでした。"
            | "OSの資格情報ストアからChatGPT資格情報を取得できませんでした。"
            | "OSの資格情報ストアを開けませんでした。"
            | "保存された資格情報の形式が不正です。既存の値は保持されています。"
    ) || super::is_catalog_auth_error(message)
        || crate::openai::model_unavailable(message)
        || AUTH_REJECTIONS
            .iter()
            .any(|prefix| message.starts_with(prefix))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExpectedOpenAi {
    pub model: String,
    pub auth_mode: OpenAiAuthMode,
    pub profile_id: Option<String>,
}

// No Debug or Serialize: identity is an API key or a stable ChatGPT profile ID.
pub(super) struct Connection {
    pub provider: SearchProvider,
    pub openai: Option<OpenAiSettings>,
    pub identity: String,
}

impl Connection {
    // The caller holds the provider lock, which for OpenAI is the session lock.
    fn read(store: &dyn CredentialStore, provider: SearchProvider) -> Result<Self, String> {
        let mut openai = (provider == SearchProvider::Openai)
            .then(|| crate::openai::read_settings(store))
            .transpose()?;
        let identity = if uses_plan(openai.as_ref()) {
            let status = crate::chatgpt::read_status_locked(store)?;
            status
                .active_profile
                .filter(|_| status.connected && status.sharing)
                .ok_or_else(|| "先にChatGPTに接続してください。".to_owned())?
        } else {
            crate::credentials::require_api_key(
                store
                    .get(CredentialKind::ApiKey(provider))
                    .map(|key| key.filter(|k| !k.trim().is_empty())),
            )?
        };
        if let Some(settings) = &mut openai {
            settings.model = super::catalog::read(store, settings.auth_mode, &identity)?
                .map(|entry| entry.selected)
                .filter(|model| !model.is_empty())
                .ok_or_else(|| super::catalog::SELECT_MODEL.to_owned())?;
        }
        Ok(Self {
            provider,
            openai,
            identity,
        })
    }

    fn fingerprint(&self) -> String {
        fingerprint(self.provider, self.openai.as_ref(), &self.identity)
    }

    pub(super) fn verified(
        store: &dyn CredentialStore,
        provider: SearchProvider,
    ) -> Result<(Self, String), String> {
        let _guard = store.lock_search(provider)?;
        let connection = Self::read(store, provider)?;
        let marker = verified_marker(
            store,
            provider,
            connection.openai.as_ref(),
            &connection.identity,
        )?
        .ok_or_else(|| UNVERIFIED.to_owned())?;
        Ok((connection, marker))
    }
}

fn uses_plan(openai: Option<&OpenAiSettings>) -> bool {
    openai.is_some_and(|settings| settings.auth_mode == OpenAiAuthMode::Chatgpt)
}

fn prefix(openai: Option<&OpenAiSettings>) -> &'static str {
    if uses_plan(openai) {
        "chatgpt:"
    } else {
        "api:"
    }
}

fn fingerprint(
    provider: SearchProvider,
    openai: Option<&OpenAiSettings>,
    identity: &str,
) -> String {
    // Domain-separate the provider, billing method, model and identity. This
    // digest, like the original credential, stays inside the OS store.
    let bytes = serde_json::to_vec(&(provider, openai, identity)).expect("string tuple");
    let value = URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, &bytes));
    format!("{}{value}", prefix(openai))
}

pub(super) fn verified_marker(
    store: &dyn CredentialStore,
    provider: SearchProvider,
    settings: Option<&OpenAiSettings>,
    identity: &str,
) -> Result<Option<String>, String> {
    let marker = store.get(CredentialKind::SearchVerification(provider))?;
    Ok(marker.filter(|value| {
        value.rsplit_once(':').is_some_and(|(digest, attempt)| {
            digest == fingerprint(provider, settings, identity) && Uuid::try_parse(attempt).is_ok()
        })
    }))
}

#[cfg(test)]
pub(super) fn verified_key_marker(provider: SearchProvider, key: &str) -> String {
    format!("{}:{}", fingerprint(provider, None, key), Uuid::new_v4())
}

// A delayed rejection must not clear a later check, even for the same key.
pub(super) fn reject(
    store: &dyn CredentialStore,
    provider: SearchProvider,
    tested: &str,
) -> Result<(), String> {
    let _guard = store.lock_search(provider)?;
    let kind = CredentialKind::SearchVerification(provider);
    if store.get(kind)?.as_deref() == Some(tested) {
        store.set(kind, "")?;
    }
    Ok(())
}

/// Call under the provider lock, including when switching away and back.
pub(super) fn invalidate(
    store: &dyn CredentialStore,
    provider: SearchProvider,
    mode: Option<OpenAiAuthMode>,
) -> Result<(), String> {
    let kind = CredentialKind::SearchVerification(provider);
    if store.get(kind)?.is_some_and(|marker| {
        mode.is_none_or(|mode| (mode == OpenAiAuthMode::Chatgpt) == marker.starts_with("chatgpt:"))
    }) {
        store.set(kind, "")?;
    }
    Ok(())
}

pub(crate) fn invalidate_chatgpt_verification(store: &dyn CredentialStore) -> Result<(), String> {
    invalidate(store, SearchProvider::Openai, Some(OpenAiAuthMode::Chatgpt))
}

pub(super) struct Probe {
    provider: SearchProvider,
    pub pending: String,
    fingerprint: String,
}

impl Probe {
    pub(super) fn begin(
        store: &dyn CredentialStore,
        provider: SearchProvider,
        expected: Option<ExpectedOpenAi>,
    ) -> Result<(Self, Connection), String> {
        let _guard = store.lock_search(provider)?;
        let connection = Connection::read(store, provider)?;
        if let Some(settings) = &connection.openai {
            let profile_id = uses_plan(Some(settings)).then_some(&connection.identity);
            if !expected.is_some_and(|expected| {
                expected.model == settings.model
                    && expected.auth_mode == settings.auth_mode
                    && expected.profile_id.as_ref() == profile_id
            }) {
                return Err(CONNECTION_CHANGED.to_owned());
            }
        }
        let pending = format!(
            "{}pending:{}",
            prefix(connection.openai.as_ref()),
            Uuid::new_v4()
        );
        store
            .set(CredentialKind::SearchVerification(provider), &pending)
            .map_err(|_| STORE_ERROR.to_owned())?;
        let probe = Self {
            provider,
            pending,
            fingerprint: connection.fingerprint(),
        };
        Ok((probe, connection))
    }

    pub(super) fn finish(
        self,
        store: &dyn CredentialStore,
        result: Result<(), String>,
    ) -> Result<(), String> {
        let _guard = store.lock_search(self.provider)?;
        let kind = CredentialKind::SearchVerification(self.provider);
        if store.get(kind)?.as_ref() != Some(&self.pending) {
            return Err(CONNECTION_CHANGED.to_owned());
        }
        let outcome = result.and_then(|()| {
            let current = Connection::read(store, self.provider)?;
            (current.fingerprint() == self.fingerprint)
                .then_some(())
                .ok_or_else(|| CONNECTION_CHANGED.to_owned())
        });
        let marker = if outcome.is_ok() {
            format!("{}:{}", self.fingerprint, Uuid::new_v4())
        } else {
            String::new()
        };
        store
            .set(kind, &marker)
            .map_err(|_| STORE_ERROR.to_owned())?;
        outcome
    }
}

// Never echo server diagnostics, request IDs or arbitrary transport errors.
pub(super) fn probe_error(error: String) -> String {
    if error.starts_with("OpenAIのモデル「") {
        return "選択したモデルで画像検索を利用できません。".to_owned();
    }
    [
        CONNECTION_CHANGED,
        "検索サービスの利用上限に達しました。時間をおいて再試行してください。",
        "検索サービスの応答形式が正しくありません。",
        "検索サービスの応答を読み取れませんでした。",
        "OpenAIのリクエスト上限に達しました。時間をおいて再試行してください。",
        "ChatGPTプランの利用上限に達しました。設定のアカウント名から利用状況を確認してください。",
    ]
    .into_iter()
    .chain(AUTH_REJECTIONS.iter().copied())
    .find(|message| error.starts_with(message))
    .unwrap_or("疎通テストに失敗しました。通信状態や接続設定を確認してください。")
    .to_owned()
}
