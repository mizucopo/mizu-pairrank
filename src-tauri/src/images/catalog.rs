//! Catalogs and their selections are a single OS-store record. Only the
//! current list and its random revision are shared with the webview.
mod candidates;

use super::{
    CONNECTION_CHANGED, CredentialKind, CredentialStore, ImageService, OpenAiAuthMode,
    OpenAiClient, SearchProvider, is_catalog_auth_error, verification,
};
use crate::openai::{OpenAiSettings, read_settings, validate_model, write_auth_mode};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};
use uuid::Uuid;

const PROVIDER: SearchProvider = SearchProvider::Openai;
const READ_ERROR: &str = "保存されたOpenAIのモデル一覧を読み取れませんでした。";
const SAVE_ERROR: &str = "OpenAIのモデル一覧を保存できませんでした。";
pub(super) const SELECT_MODEL: &str = "一覧からOpenAIのモデルを選択してください。";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Catalog {
    pub id: String,
    pub models: Vec<String>,
    pub selected: String,
}

type Catalogs = BTreeMap<String, Catalog>;

impl Catalog {
    // Only normalize the active credential under its lock. Report a lost
    // selection so the caller can persist it even when restoring an old list.
    fn normalize(&mut self, store: &dyn CredentialStore) -> Result<bool, String> {
        self.models.retain(|id| !candidates::unsupported(id));
        self.models.sort_unstable();
        self.models.dedup();
        if self.selected.is_empty() || self.models.contains(&self.selected) {
            return Ok(false);
        }
        verification::invalidate(store, PROVIDER, None)?;
        self.selected.clear();
        Ok(true)
    }
}

pub(super) fn identity(
    store: &dyn CredentialStore,
    mode: OpenAiAuthMode,
    status: &crate::chatgpt::ChatGptStatus,
) -> Result<Option<String>, String> {
    match mode {
        OpenAiAuthMode::Api => Ok(store
            .get(CredentialKind::ApiKey(PROVIDER))?
            .filter(|key| !key.trim().is_empty())),
        OpenAiAuthMode::Chatgpt => Ok(status
            .active_profile
            .clone()
            .filter(|_| status.connected && status.sharing)),
    }
}

fn key(mode: OpenAiAuthMode, identity: &str) -> String {
    // Tokens rotate. Use the stable ID of the verified registration for ChatGPT.
    // API keys and their fingerprints never leave the OS credential store.
    match mode {
        OpenAiAuthMode::Chatgpt => format!("chatgpt:{identity}"),
        OpenAiAuthMode::Api => {
            let fingerprint = digest::digest(&digest::SHA256, identity.as_bytes());
            format!("api:{}", URL_SAFE_NO_PAD.encode(fingerprint))
        }
    }
}

fn load(store: &dyn CredentialStore, active_key: &str) -> Result<Catalogs, String> {
    let Some(record) = store.get(CredentialKind::OpenAiCatalogs)? else {
        return Ok(Catalogs::default());
    };
    let mut catalogs: Catalogs =
        serde_json::from_str(&record).map_err(|_| READ_ERROR.to_owned())?;
    for entry in catalogs.values() {
        if Uuid::try_parse(&entry.id).is_err()
            || entry
                .models
                .iter()
                .any(|model| validate_model(model).is_err())
            || (!entry.selected.is_empty() && !entry.models.contains(&entry.selected))
        {
            return Err(READ_ERROR.to_owned());
        }
    }
    if let Some(entry) = catalogs.get_mut(active_key)
        && entry.normalize(store)?
    {
        save(store, &catalogs)?;
    }
    Ok(catalogs)
}

fn save(store: &dyn CredentialStore, catalogs: &Catalogs) -> Result<(), String> {
    let record = serde_json::to_string(catalogs).map_err(|_| SAVE_ERROR.to_owned())?;
    store.set(CredentialKind::OpenAiCatalogs, &record)
}

pub(super) fn read(
    store: &dyn CredentialStore,
    mode: OpenAiAuthMode,
    identity: &str,
) -> Result<Option<Catalog>, String> {
    let key = key(mode, identity);
    Ok(load(store, &key)?.remove(&key))
}

// The caller holds the OpenAI session lock. Never hold it over a network call.
fn current_identity(store: &dyn CredentialStore, mode: OpenAiAuthMode) -> Result<String, String> {
    if read_settings(store)?.auth_mode != mode {
        return Err(CONNECTION_CHANGED.into());
    }
    let status = match mode {
        OpenAiAuthMode::Chatgpt => crate::chatgpt::read_status_locked(store)?,
        OpenAiAuthMode::Api => crate::chatgpt::ChatGptStatus::default(),
    };
    identity(store, mode, &status)?.ok_or_else(|| match mode {
        OpenAiAuthMode::Api => "OpenAIのAPIキーを設定してください。".into(),
        OpenAiAuthMode::Chatgpt => "先にChatGPTに接続してください。".into(),
    })
}

impl ImageService {
    pub(crate) async fn save_openai_settings(
        &self,
        model: Option<String>,
        auth_mode: OpenAiAuthMode,
        catalog_id: Option<String>,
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
            let store = credentials.as_ref();
            let _guard = store.lock_search(PROVIDER)?;
            let Some(model) = model else {
                if read_settings(store)?.auth_mode != auth_mode {
                    verification::invalidate(store, PROVIDER, None)?;
                    write_auth_mode(store, auth_mode)?;
                }
                // The next authenticated settings read restores the new mode's selection.
                return Ok((String::new(), auth_mode));
            };
            let identity = current_identity(store, auth_mode)?;
            let key = key(auth_mode, &identity);
            let mut catalogs = load(store, &key)?;
            let entry = catalogs
                .get_mut(&key)
                .filter(|entry| Some(&entry.id) == catalog_id.as_ref())
                .ok_or_else(|| CONNECTION_CHANGED.to_owned())?;
            if !entry.models.contains(&model) {
                return Err(SELECT_MODEL.to_owned());
            }
            if entry.selected != model {
                verification::invalidate(store, PROVIDER, None)?;
                entry.selected.clone_from(&model);
                save(store, &catalogs)?;
            }
            Ok((model, auth_mode))
        })
        .await
        .map_err(|_| "OpenAIの検索設定を保存できませんでした。".to_owned())?
    }

    pub(crate) async fn openai_models(
        &self,
        auth_mode: OpenAiAuthMode,
        profile_id: Option<String>,
        catalog_id: Option<String>,
    ) -> Result<Vec<String>, String> {
        self.openai_models_with(
            auth_mode,
            profile_id,
            catalog_id,
            async |client, settings, identity| client.models_for(settings, identity).await,
        )
        .await
    }

    pub(super) async fn openai_models_with(
        &self,
        auth_mode: OpenAiAuthMode,
        profile_id: Option<String>,
        catalog_id: Option<String>,
        request: impl AsyncFnOnce(OpenAiClient, OpenAiSettings, String) -> Result<Vec<String>, String>,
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
        let (permit, identity, revision, settings, marker) =
            tokio::task::spawn_blocking(move || {
                let store = credentials.as_ref();
                let _guard = store.lock_search(PROVIDER)?;
                let identity = current_identity(store, auth_mode)?;
                let current = read(store, auth_mode, &identity)?;
                let revision = current.as_ref().map(|entry| entry.id.clone());
                if (auth_mode == OpenAiAuthMode::Chatgpt && profile_id.as_ref() != Some(&identity))
                    || (catalog_id.is_some() && catalog_id != revision)
                {
                    return Err(CONNECTION_CHANGED.to_owned());
                }
                let settings = OpenAiSettings {
                    auth_mode,
                    model: current.map(|entry| entry.selected).unwrap_or_default(),
                };
                let marker =
                    verification::verified_marker(store, PROVIDER, Some(&settings), &identity)?;
                Ok((Arc::new(permit), identity, revision, settings, marker))
            })
            .await
            .map_err(|_| "検索設定を取得できませんでした。".to_owned())??;
        let client = OpenAiClient::new_with_capacity(self.credentials.clone(), permit.clone());
        let result = request(client, settings, identity.clone()).await;
        let credentials = self.credentials.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let store = credentials.as_ref();
            if let (Err(error), Some(marker)) = (&result, marker)
                && is_catalog_auth_error(error)
            {
                // A delayed auth rejection must not clear a newer successful check.
                let _ = verification::reject(store, PROVIDER, &marker);
            }
            let models = result?;
            let _guard = store.lock_search(PROVIDER)?;
            if current_identity(store, auth_mode)? != identity {
                return Err(CONNECTION_CHANGED.to_owned());
            }
            let key = key(auth_mode, &identity);
            let mut catalogs = load(store, &key)?;
            let previous = catalogs.remove(&key);
            if previous.as_ref().map(|entry| &entry.id) != revision.as_ref() {
                return Err(CONNECTION_CHANGED.to_owned());
            }
            let mut entry = Catalog {
                id: Uuid::new_v4().to_string(),
                models,
                selected: previous.map(|entry| entry.selected).unwrap_or_default(),
            };
            entry.normalize(store)?;
            let models = entry.models.clone();
            catalogs.insert(key, entry);
            save(store, &catalogs)?;
            Ok(models)
        })
        .await
        .map_err(|_| SAVE_ERROR.to_owned())?
    }
}
