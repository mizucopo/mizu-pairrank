use super::*;
use SearchProvider::{Brave, Openai};

async fn verified(images: &ImageService) -> Vec<SearchProvider> {
    images.settings(false).await.unwrap().verified_providers
}

const EMPTY: &[u8] = br#"{"results":[]}"#;

#[tokio::test]
async fn only_tested_credentials_allow_both_search_paths_and_survive_restart() {
    for windows in [false, true] {
        let store =
            crate::CredentialHarness::new_with_legacy_only(windows, "provider-a", "old-key");
        let directory = tempfile::tempdir().unwrap();
        let (_tmp, _, transport) = service(Ok(EMPTY.to_vec()), vec![]);
        let start = || {
            let data = crate::storage::PreparedAppData::open(directory.path().to_owned()).unwrap();
            let mut images = ImageService::open_with_credentials(
                Arc::new(data),
                None,
                Arc::new(store.reopen()),
                |_| {},
            )
            .unwrap();
            images.transport = transport.clone();
            images
        };
        let images = start();
        for provider in [Brave, Openai] {
            images
                .set_api_key(provider, "private-fixture".into())
                .await
                .unwrap();
            assert!(images.search(provider, "item".into()).await.is_err());
            assert!(images.auto_import(provider, "item".into()).await.is_err());
        }
        assert!(transport.searches.lock().unwrap().is_empty());
        images.test_connection(Brave, None).await.unwrap();
        assert_eq!(
            *transport.searches.lock().unwrap(),
            [(Brave, "猫".to_owned())]
        );
        assert!(transport.fetches.lock().unwrap().is_empty());
        drop(images);
        let images = start();
        let settings = images.settings(false).await.unwrap();
        assert!(settings.brave_configured && settings.openai_configured);
        assert_eq!(settings.verified_providers, [Brave]);
        let json = serde_json::to_string(&settings).unwrap();
        assert!(!json.contains("private-fixture"));
        assert!(images.search(Brave, "item".into()).await.is_ok());
        assert!(images.auto_import(Brave, "item".into()).await.is_ok());
        assert!(images.search(Openai, "item".into()).await.is_err());
        assert!(images.auto_import(Openai, "item".into()).await.is_err());
        assert!(
            images
                .test_connection(Openai, expected(None))
                .await
                .is_err()
        );
        images.set_api_key(Brave, "changed".into()).await.unwrap();
        assert!(verified(&images).await.is_empty());
        images.set_api_key(Openai, "".into()).await.unwrap();
        images.set_api_key(Brave, "".into()).await.unwrap();
        assert!(verified(&images).await.is_empty());
        assert_eq!(
            store.item_count(),
            1,
            "only the untouched legacy item remains"
        );
        assert_eq!(store.legacy_accesses(), 0);
    }
}

#[tokio::test]
async fn retry_removes_success_before_the_request_and_ignores_a_late_response() {
    struct Paused {
        started: tokio::sync::Notify,
        resume: tokio::sync::Notify,
    }
    impl ImageTransport for Paused {
        fn search<'a>(
            &'a self,
            provider: SearchProvider,
            _: &'a str,
            _: &'a str,
        ) -> NetworkFuture<'a, Vec<u8>> {
            assert_eq!(provider, Brave);
            Box::pin(async {
                self.started.notify_one();
                self.resume.notified().await;
                Ok(EMPTY.to_vec())
            })
        }
        fn fetch<'a>(&'a self, _: &'a str, _: usize) -> NetworkFuture<'a, Resource> {
            panic!("a connection test must not fetch the results")
        }
    }
    let (_dir, mut images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_test_key(&images, Brave).await;
    let paused = Arc::new(Paused {
        started: Default::default(),
        resume: Default::default(),
    });
    images.transport = paused.clone();
    let images = Arc::new(images);
    let task = tokio::spawn({
        let images = images.clone();
        async move { images.test_connection(Brave, None).await }
    });
    paused.started.notified().await;
    assert!(verified(&images).await.is_empty());
    assert!(images.search(Brave, "item".into()).await.is_err());
    // Even an edit reverted before the old probe finishes requires a fresh check.
    for key in ["different", "test-key"] {
        images.set_api_key(Brave, key.into()).await.unwrap();
    }
    paused.resume.notify_one();
    assert_eq!(task.await.unwrap().unwrap_err(), CONNECTION_CHANGED);
    assert!(verified(&images).await.is_empty());
}

#[tokio::test]
async fn failed_recheck_is_private_and_does_not_affect_the_other_service() {
    for response in [
        Err("private-test-key".into()),
        Ok(br#"{"error":"private-test-key"}"#.to_vec()),
    ] {
        let (_dir, images, transport) = service(response, vec![]);
        verified_test_key(&images, Brave).await;
        verified_openai(&images).await;
        let error = images.test_connection(Brave, None).await.unwrap_err();
        assert!(!error.contains("private-test-key"));
        assert_eq!(verified(&images).await, [Openai]);
        assert!(
            images
                .credentials
                .get(CredentialKind::SearchVerification(Brave))
                .unwrap()
                .is_none()
        );
        assert!(images.auto_import(Brave, "item".into()).await.is_err());
        assert_eq!(
            *transport.searches.lock().unwrap(),
            [(Brave, "猫".to_owned())]
        );
    }
}

#[tokio::test]
async fn auth_rejection_revokes_only_the_tested_connection() {
    for (status, rejected) in [
        (StatusCode::UNAUTHORIZED, true),
        (StatusCode::TOO_MANY_REQUESTS, false),
    ] {
        let error = check_search_status(status).unwrap_err();
        let (_dir, images, _) = service(Err(error), vec![]);
        verified_test_key(&images, Brave).await;
        verified_openai(&images).await;
        let failure = images.search(Brave, "item".into()).await.unwrap_err();
        let response = serde_json::to_value(crate::SearchCommandError::from(failure)).unwrap();
        assert_eq!(response["connectionInvalid"], rejected);
        let remaining = verified(&images).await;
        assert_eq!(remaining.contains(&Brave), !rejected);
        assert!(remaining.contains(&Openai));
    }
}

#[tokio::test]
async fn newer_verification_and_external_key_replacement_supersede_old_results() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    images.set_api_key(Brave, "first-key".into()).await.unwrap();
    let store = images.credentials.as_ref();
    let (old, _) = Probe::begin(store, Brave, None).unwrap();
    images.test_connection(Brave, None).await.unwrap();
    assert_eq!(
        old.finish(store, Err("error".into())).unwrap_err(),
        CONNECTION_CHANGED
    );
    assert_eq!(verified(&images).await, [Brave]);
    store
        .set(CredentialKind::ApiKey(Brave), "externally-replaced")
        .unwrap();
    assert!(verified(&images).await.is_empty());
    assert!(images.search(Brave, "item".into()).await.is_err());
}

const FIRST: &str = "f9aad168-6c4e-4d23-94e5-4bdfd7462d82";
const SECOND: &str = "e0469037-86c2-43be-a1e5-9ebfc9a3070a";

fn expected(profile: Option<&str>) -> Option<ExpectedOpenAi> {
    Some(ExpectedOpenAi {
        model: "chosen".into(),
        auth_mode: if profile.is_some() {
            OpenAiAuthMode::Chatgpt
        } else {
            OpenAiAuthMode::Api
        },
        profile_id: profile.map(str::to_owned),
    })
}

async fn refresh(
    images: &ImageService,
    mode: OpenAiAuthMode,
    profile: Option<&str>,
    models: &[&str],
) {
    assert_eq!(
        refresh_with_ids(images, mode, profile, models).await,
        models
    );
}

async fn refresh_with_ids(
    images: &ImageService,
    mode: OpenAiAuthMode,
    profile: Option<&str>,
    models: &[&str],
) -> Vec<String> {
    let ids: Vec<String> = models.iter().copied().map(str::to_owned).collect();
    images
        .openai_models_with(
            mode,
            profile.map(str::to_owned),
            None,
            async |_, settings, identity| {
                assert_eq!(settings.auth_mode, mode);
                if let Some(id) = profile {
                    assert_eq!(identity, id);
                }
                Ok(ids)
            },
        )
        .await
        .unwrap()
}

async fn select(images: &ImageService, model: &str) {
    let settings = images.settings(true).await.unwrap();
    images
        .save_openai_settings(
            Some(model.to_owned()),
            settings.openai_auth_mode,
            settings.openai_catalog_id,
        )
        .await
        .unwrap();
}

async fn verified_openai(images: &ImageService) {
    images.set_api_key(Openai, "fixture".into()).await.unwrap();
    refresh(images, OpenAiAuthMode::Api, None, &["chosen"]).await;
    select(images, "chosen").await;
    let store = images.credentials.as_ref();
    let (probe, _) = Probe::begin(store, Openai, expected(None)).unwrap();
    probe.finish(store, Ok(())).unwrap();
}

#[tokio::test]
async fn catalog_filters_only_known_incompatible_models_and_handles_empty_refreshes() {
    let (_dir, images, transport) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_test_key(&images, Brave).await;
    verified_openai(&images).await;
    let candidates = refresh_with_ids(
        &images,
        OpenAiAuthMode::Api,
        None,
        &[
            "model-2",
            "gpt-image-1",
            "chatgpt-image-latest",
            "gpt-image-2.5-sunburst-2026-09-08",
            "gpt-image-2.6-flare",
            "dall-e-3",
            "sora-2-pro",
            "tts-1-hd",
            "whisper-1",
            "gpt-4o-mini-tts-2025-12-15",
            "gpt-4o-transcribe-diarize",
            "gpt-4o-mini-transcribe",
            "gpt-transcribe",
            "gpt-4o-mini-realtime-preview-2024-12-17",
            "gpt-realtime-2.1",
            "gpt-live-1.2",
            "gpt-audio-1.5",
            "gpt-4o-audio-preview",
            "text-embedding-3-small",
            "omni-moderation-2024-09-26",
            "omni-moderation-csam-latest",
            "text-moderation-latest",
            "gpt-5-search-api",
            "gpt-4o-search-preview",
            "text-davinci-003",
            "gpt-3.5-turbo",
            "gpt-4",
            "gpt-4.1-nano",
            "ft:gpt-4.1-nano-2025-04-14:org::abc",
            "ft:gpt-4.1-mini-2025-04-14:org:whisper-1:def",
            "gpt-4o-2024-05-13",
            "o3",
            "gpt-5-mini-2025-08-07",
            "model-10",
            "chosen",
            "gpt-4o",
            "gpt-5.3-codex",
            "gpt-image-search-future",
            "model-2",
            "gpt-4.1",
            "gpt-6.3-astra",
            "ft:gpt-4o:custom-image",
            "chosen",
        ],
    )
    .await;
    assert_eq!(
        candidates,
        [
            "chosen",
            "ft:gpt-4.1-mini-2025-04-14:org:whisper-1:def",
            "ft:gpt-4o:custom-image",
            "gpt-4.1",
            "gpt-4o",
            "gpt-5.3-codex",
            "gpt-6.3-astra",
            "gpt-image-search-future",
            "model-10",
            "model-2",
        ]
    );
    let settings = images.settings(false).await.unwrap();
    assert_eq!(settings.openai_models, candidates);
    assert_eq!(settings.openai_model, "chosen");
    assert_eq!(settings.verified_providers, [Brave, Openai]);

    let empty = refresh_with_ids(
        &images,
        OpenAiAuthMode::Api,
        None,
        &["gpt-image-2", "tts-1"],
    )
    .await;
    assert!(empty.is_empty());
    let settings = images.settings(false).await.unwrap();
    assert!(settings.openai_models.is_empty() && settings.openai_model.is_empty());
    assert!(settings.openai_configured && settings.openai_catalog_id.is_some());
    assert_eq!(settings.verified_providers, [Brave]);
    assert!(transport.searches.lock().unwrap().is_empty());
}

#[tokio::test]
async fn legacy_catalog_drops_excluded_selection_and_verification_without_a_fallback() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_test_key(&images, Brave).await;
    verified_openai(&images).await;
    let store = images.credentials.as_ref();
    let kind = CredentialKind::OpenAiCatalogs;
    let mut saved: serde_json::Value =
        serde_json::from_str(&store.get(kind).unwrap().unwrap()).unwrap();
    let entry = saved.as_object_mut().unwrap().values_mut().next().unwrap();
    entry["models"] = serde_json::json!(["z", "whisper-1", "chosen", "a", "z"]);
    store.set(kind, &saved.to_string()).unwrap();
    let valid = images.settings(false).await.unwrap();
    assert_eq!(valid.openai_models, ["a", "chosen", "z"]);
    assert_eq!(valid.openai_model, "chosen");
    assert_eq!(valid.verified_providers, [Brave, Openai]);

    let entry = saved.as_object_mut().unwrap().values_mut().next().unwrap();
    entry["models"] = serde_json::json!(["z", "whisper-1", "a", "z"]);
    entry["selected"] = serde_json::json!("whisper-1");
    store.set(kind, &saved.to_string()).unwrap();

    let restored = images.settings(false).await.unwrap();
    assert_eq!(restored.openai_models, ["a", "z"]);
    assert!(restored.openai_model.is_empty());
    assert_eq!(restored.verified_providers, [Brave]);
    let updated: serde_json::Value =
        serde_json::from_str(&store.get(kind).unwrap().unwrap()).unwrap();
    assert_eq!(
        updated.as_object().unwrap().values().next().unwrap()["selected"],
        ""
    );
    assert!(
        store
            .get(CredentialKind::SearchVerification(Openai))
            .unwrap()
            .is_none()
    );
    assert!(
        images
            .save_openai_settings(
                Some("whisper-1".into()),
                OpenAiAuthMode::Api,
                restored.openai_catalog_id,
            )
            .await
            .is_err()
    );
    assert!(images.search(Openai, "item".into()).await.is_err());
    assert!(images.auto_import(Openai, "item".into()).await.is_err());
    select(&images, "a").await;
    assert_eq!(verified(&images).await, [Brave]);
}

#[tokio::test]
async fn catalog_refresh_revokes_only_the_rejected_openai_verification() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_test_key(&images, Brave).await;
    images.set_api_key(Openai, "fixture".into()).await.unwrap();
    refresh(&images, OpenAiAuthMode::Api, None, &["chosen", "different"]).await;
    select(&images, "chosen").await;
    let store = images.credentials.as_ref();
    let verify = || {
        let (probe, _) = Probe::begin(store, Openai, expected(None)).unwrap();
        probe.finish(store, Ok(())).unwrap();
    };
    verify();
    for error in [
        "OpenAIへの通信がタイムアウトしました。再試行してください。",
        "OpenAIのリクエスト上限に達しました。時間をおいて再試行してください。 (HTTP 429)",
        "OpenAIのモデル「chosen」で画像検索を利用できません。モデルへのアクセス権を確認するか、別のモデルを指定してください。 (HTTP 403)",
        "ChatGPTプランの利用が権限・ポリシーまたは提供地域の制限で許可されませんでした。選択したアカウント・ワークスペースとアプリの利用許可を確認してください。 (HTTP 403)",
    ] {
        let result = images
            .openai_models_with(OpenAiAuthMode::Api, None, None, async |_, _, _| {
                Err(error.to_owned())
            })
            .await;
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(verified(&images).await, [Brave, Openai]);
    }
    let denied =
        "OpenAIのAPIキーを認証できませんでした。APIキーを確認して保存し直してください。 (HTTP 401)";
    let late = images
        .openai_models_with(OpenAiAuthMode::Api, None, None, async |_, _, _| {
            verify();
            Err(denied.to_owned())
        })
        .await;
    assert_eq!(late.unwrap_err(), denied);
    assert_eq!(verified(&images).await, [Brave, Openai]);
    let current = images
        .openai_models_with(OpenAiAuthMode::Api, None, None, async |_, _, _| {
            Err(denied.to_owned())
        })
        .await;
    assert_eq!(current.unwrap_err(), denied);
    assert_eq!(verified(&images).await, [Brave]);
    assert!(images.settings(false).await.unwrap().openai_configured);
    assert!(
        store
            .get(CredentialKind::SearchVerification(Openai))
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn openai_test_uses_selected_billing_method_model_and_profile() {
    struct OpenAiOnly;
    impl ImageTransport for OpenAiOnly {
        fn search_openai<'a>(
            &'a self,
            _: OpenAiClient,
            query: &'a str,
            settings: &'a crate::openai::OpenAiSettings,
            secret: &'a str,
        ) -> NetworkFuture<'a, Vec<CandidateSeed>> {
            assert_eq!(query, "猫");
            assert_eq!(settings.model, "chosen");
            match settings.auth_mode {
                OpenAiAuthMode::Api => assert_eq!(secret, "api-fixture"),
                OpenAiAuthMode::Chatgpt => assert_eq!(secret, "first-token"),
            }
            Box::pin(async { Ok(vec![]) })
        }
        fn search<'a>(
            &'a self,
            _: SearchProvider,
            _: &'a str,
            _: &'a str,
        ) -> NetworkFuture<'a, Vec<u8>> {
            panic!("must use OpenAI")
        }
        fn fetch<'a>(&'a self, _: &'a str, _: usize) -> NetworkFuture<'a, Resource> {
            panic!("must not download previews")
        }
    }
    let (_dir, mut images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    images.transport = Arc::new(OpenAiOnly);
    images
        .set_api_key(Openai, "api-fixture".into())
        .await
        .unwrap();
    refresh(&images, OpenAiAuthMode::Api, None, &["chosen", "different"]).await;
    select(&images, "chosen").await;
    assert!(images.test_connection(Openai, None).await.is_err());
    assert!(
        images
            .test_connection(Openai, expected(Some(FIRST)))
            .await
            .is_err()
    );
    images
        .test_connection(Openai, expected(None))
        .await
        .unwrap();
    assert_eq!(verified(&images).await, [Openai]);
    select(&images, "different").await;
    assert!(
        images
            .test_connection(Openai, expected(None))
            .await
            .is_err()
    );
    assert!(verified(&images).await.is_empty());
    select(&images, "chosen").await;
    assert!(verified(&images).await.is_empty());
    images
        .test_connection(Openai, expected(None))
        .await
        .unwrap();
    images
        .save_openai_settings(None, OpenAiAuthMode::Chatgpt, None)
        .await
        .unwrap();
    assert!(
        images
            .test_connection(Openai, expected(Some(FIRST)))
            .await
            .is_err()
    );
    let profiles = [(FIRST, "first-token"), (SECOND, "second-token")].map(|(id, token)| serde_json::json!({
        "id": id, "subject": id, "issuer": "https://auth.openai.com", "client_id": format!("oaiapp_{id}"),
        "id_token": "fixture-id", "access_token": token, "scopes": ["chatgpt.tokens.use.direct"], "expires_at": u64::MAX,
    }));
    images
        .credentials
        .set(
            CredentialKind::ChatGptSession,
            &serde_json::json!({
                "version":1, "active_profile":FIRST, "profiles":profiles,
            })
            .to_string(),
        )
        .unwrap();
    assert!(verified(&images).await.is_empty());
    assert!(
        images
            .settings(true)
            .await
            .unwrap()
            .openai_models
            .is_empty()
    );
    assert_eq!(
        refresh_with_ids(
            &images,
            OpenAiAuthMode::Chatgpt,
            Some(FIRST),
            &["chosen", "tts-1", "another", "chosen"]
        )
        .await,
        ["another", "chosen"]
    );
    select(&images, "chosen").await;
    assert!(
        images
            .test_connection(Openai, expected(Some(SECOND)))
            .await
            .is_err()
    );
    images
        .test_connection(Openai, expected(Some(FIRST)))
        .await
        .unwrap();
    assert_eq!(verified(&images).await, [Openai]);
    images
        .chatgpt()
        .select_profile(SECOND.into())
        .await
        .unwrap();
    let second = images.settings(true).await.unwrap();
    assert!(second.openai_models.is_empty());
    assert!(second.openai_model.is_empty());
    refresh(
        &images,
        OpenAiAuthMode::Chatgpt,
        Some(SECOND),
        &["second-only"],
    )
    .await;
    select(&images, "second-only").await;
    images.chatgpt().select_profile(FIRST.into()).await.unwrap();
    let restored = images.settings(true).await.unwrap();
    assert_eq!(restored.openai_model, "chosen");
    assert_eq!(restored.openai_models, ["another", "chosen"]);
    assert!(verified(&images).await.is_empty());
    images
        .test_connection(Openai, expected(Some(FIRST)))
        .await
        .unwrap();
    images.chatgpt().disconnect().await.unwrap();
    assert!(verified(&images).await.is_empty());
    assert!(images.auto_import(Openai, "item".into()).await.is_err());
}

#[tokio::test]
async fn catalogs_restore_per_key_across_restarts_and_expire_missing_selections() {
    for windows in [false, true] {
        let store = crate::CredentialHarness::new(windows);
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
        let images = start();
        images
            .set_api_key(Openai, "first-secret".into())
            .await
            .unwrap();
        images
            .credentials
            .set(
                CredentialKind::OpenAiSettings,
                r#"{"model":"previous","auth_mode":"api"}"#,
            )
            .unwrap();
        let initial = images.settings(true).await.unwrap();
        assert!(initial.openai_models.is_empty() && initial.openai_model.is_empty());
        assert!(
            images
                .save_openai_settings(Some("previous".into()), OpenAiAuthMode::Api, None)
                .await
                .is_err()
        );
        let mut ids: Vec<_> = (0..500).map(|n| format!("model-{n}")).collect();
        let returned = refresh_with_ids(
            &images,
            OpenAiAuthMode::Api,
            None,
            &ids.iter().map(String::as_str).collect::<Vec<_>>(),
        )
        .await;
        ids.sort_unstable();
        assert_eq!(returned, ids);
        let first = images.settings(true).await.unwrap();
        assert!(first.openai_model.is_empty());
        assert!(
            images
                .save_openai_settings(
                    Some("unlisted".into()),
                    OpenAiAuthMode::Api,
                    first.openai_catalog_id.clone()
                )
                .await
                .is_err()
        );
        select(&images, "model-23").await;
        drop(images);
        let images = start();
        let restored = images.settings(true).await.unwrap();
        assert_eq!(restored.openai_models, ids);
        assert_eq!(restored.openai_model, "model-23");
        assert!(
            !serde_json::to_string(&restored)
                .unwrap()
                .contains("first-secret")
        );
        images
            .set_api_key(Openai, "second-secret".into())
            .await
            .unwrap();
        let second = images.settings(true).await.unwrap();
        assert!(second.openai_model.is_empty() && second.openai_models.is_empty());
        refresh(&images, OpenAiAuthMode::Api, None, &["model-23", "other"]).await;
        assert!(
            images
                .save_openai_settings(
                    Some("model-23".into()),
                    OpenAiAuthMode::Api,
                    first.openai_catalog_id
                )
                .await
                .is_err()
        );
        select(&images, "other").await;
        images
            .set_api_key(Openai, "first-secret".into())
            .await
            .unwrap();
        let first = images.settings(true).await.unwrap();
        assert_eq!(first.openai_model, "model-23");
        assert_eq!(first.openai_models, ids);
        images
            .save_openai_settings(None, OpenAiAuthMode::Chatgpt, None)
            .await
            .unwrap();
        let disconnected = images.settings(true).await.unwrap();
        assert!(disconnected.openai_models.is_empty() && disconnected.openai_model.is_empty());
        assert!(
            images
                .openai_models_with(OpenAiAuthMode::Chatgpt, None, None, async |_, _, _| panic!(
                    "no account"
                ))
                .await
                .is_err()
        );
        images
            .save_openai_settings(None, OpenAiAuthMode::Api, None)
            .await
            .unwrap();
        assert_eq!(
            images.settings(true).await.unwrap().openai_model,
            "model-23"
        );
        refresh(&images, OpenAiAuthMode::Api, None, &["model-23", "next"]).await;
        assert_eq!(
            images.settings(true).await.unwrap().openai_model,
            "model-23"
        );
        let failed = images
            .openai_models_with(OpenAiAuthMode::Api, None, None, async |_, _, _| {
                Err("temporary".into())
            })
            .await;
        assert!(failed.is_err());
        let unchanged = images.settings(true).await.unwrap();
        assert_eq!(unchanged.openai_model, "model-23");
        assert_eq!(unchanged.openai_models, ["model-23", "next"]);
        refresh(&images, OpenAiAuthMode::Api, None, &["next"]).await;
        drop(images);
        let removed = start().settings(true).await.unwrap();
        assert!(removed.openai_model.is_empty());
        assert_eq!(removed.openai_models, ["next"]);
    }
}

#[tokio::test]
async fn late_catalog_response_cannot_cross_accounts_or_restore_old_verification() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_openai(&images).await;
    let result = images
        .openai_models_with(OpenAiAuthMode::Api, None, None, async |_, _, key| {
            assert_eq!(key, "fixture");
            images.set_api_key(Openai, "other".into()).await.unwrap();
            Ok(vec!["late".into()])
        })
        .await;
    assert_eq!(result.unwrap_err(), CONNECTION_CHANGED);
    assert!(
        images
            .settings(true)
            .await
            .unwrap()
            .openai_models
            .is_empty()
    );
    images.set_api_key(Openai, "fixture".into()).await.unwrap();
    assert_eq!(images.settings(true).await.unwrap().openai_model, "chosen");
    assert!(verified(&images).await.is_empty());
    verified_openai(&images).await;
    refresh(&images, OpenAiAuthMode::Api, None, &["different"]).await;
    assert!(verified(&images).await.is_empty());
    assert!(
        images
            .test_connection(Openai, expected(None))
            .await
            .is_err()
    );
}
