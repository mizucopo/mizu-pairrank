use super::*;
use SearchProvider::{Brave, Ollama, Openai};

async fn verified(images: &ImageService) -> Vec<SearchProvider> {
    images.settings().await.unwrap().verified_providers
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
        for provider in [Brave, Ollama] {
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
        let settings = images.settings().await.unwrap();
        assert!(settings.brave_configured && settings.ollama_configured);
        assert_eq!(settings.verified_providers, [Brave]);
        let json = serde_json::to_string(&settings).unwrap();
        assert!(!json.contains("private-fixture"));
        assert!(images.search(Brave, "item".into()).await.is_ok());
        assert!(images.auto_import(Brave, "item".into()).await.is_ok());
        assert!(images.search(Ollama, "item".into()).await.is_err());
        assert!(images.auto_import(Ollama, "item".into()).await.is_err());
        images.test_connection(Ollama, None).await.unwrap();
        images.set_api_key(Brave, "changed".into()).await.unwrap();
        assert_eq!(verified(&images).await, [Ollama]);
        images.set_api_key(Ollama, "".into()).await.unwrap();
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
        for provider in [Brave, Ollama] {
            verified_test_key(&images, provider).await;
        }
        let error = images.test_connection(Ollama, None).await.unwrap_err();
        assert!(!error.contains("private-test-key"));
        assert_eq!(verified(&images).await, [Brave]);
        assert!(
            images
                .credentials
                .get(CredentialKind::SearchVerification(Ollama))
                .unwrap()
                .is_none()
        );
        assert!(images.auto_import(Ollama, "item".into()).await.is_err());
        assert_eq!(
            *transport.searches.lock().unwrap(),
            [(Ollama, "猫".to_owned())]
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
        verified_test_key(&images, Ollama).await;
        let failure = images.search(Brave, "item".into()).await.unwrap_err();
        let response = serde_json::to_value(crate::SearchCommandError::from(failure)).unwrap();
        assert_eq!(response["connectionInvalid"], rejected);
        let remaining = verified(&images).await;
        assert_eq!(remaining.contains(&Brave), !rejected);
        assert!(remaining.contains(&Ollama));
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

#[tokio::test]
async fn optional_catalog_revokes_only_the_rejected_openai_verification() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    verified_test_key(&images, Brave).await;
    images.set_api_key(Openai, "fixture".into()).await.unwrap();
    images
        .save_openai_settings(Some("chosen".into()), Some(OpenAiAuthMode::Api))
        .await
        .unwrap();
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
            .openai_models_with(async |_| Err(error.to_owned()))
            .await;
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(verified(&images).await, [Brave, Openai]);
    }
    let denied =
        "OpenAIのAPIキーを認証できませんでした。APIキーを確認して保存し直してください。 (HTTP 401)";
    let late = images
        .openai_models_with(async |_| {
            verify();
            Err(denied.to_owned())
        })
        .await;
    assert_eq!(late.unwrap_err(), denied);
    assert_eq!(verified(&images).await, [Brave, Openai]);
    let current = images
        .openai_models_with(async |_| Err(denied.to_owned()))
        .await;
    assert_eq!(current.unwrap_err(), denied);
    assert_eq!(verified(&images).await, [Brave]);
    assert!(images.settings().await.unwrap().openai_configured);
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
    images
        .save_openai_settings(Some("chosen".into()), Some(OpenAiAuthMode::Api))
        .await
        .unwrap();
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
    images
        .save_openai_settings(Some("different".into()), Some(OpenAiAuthMode::Api))
        .await
        .unwrap();
    assert!(
        images
            .test_connection(Openai, expected(None))
            .await
            .is_err()
    );
    assert!(verified(&images).await.is_empty());
    images
        .save_openai_settings(Some("chosen".into()), Some(OpenAiAuthMode::Api))
        .await
        .unwrap();
    assert!(verified(&images).await.is_empty());
    images
        .test_connection(Openai, expected(None))
        .await
        .unwrap();
    images
        .save_openai_settings(Some("chosen".into()), Some(OpenAiAuthMode::Chatgpt))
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
    images.chatgpt().select_profile(FIRST.into()).await.unwrap();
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
async fn a_partial_openai_edit_keeps_the_other_stored_field() {
    let (_dir, images, _) = service(Ok(EMPTY.to_vec()), vec![]);
    images
        .save_openai_settings(Some("old".into()), Some(OpenAiAuthMode::Chatgpt))
        .await
        .unwrap();
    assert_eq!(
        images
            .save_openai_settings(Some("new".into()), None)
            .await
            .unwrap(),
        ("new".to_owned(), OpenAiAuthMode::Chatgpt)
    );
    assert_eq!(
        images
            .save_openai_settings(None, Some(OpenAiAuthMode::Api))
            .await
            .unwrap(),
        ("new".to_owned(), OpenAiAuthMode::Api)
    );
    let current = images.settings().await.unwrap();
    assert_eq!(current.openai_model, "new");
    assert_eq!(current.openai_auth_mode, OpenAiAuthMode::Api);
}
