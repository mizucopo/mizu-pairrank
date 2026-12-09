//! Resolve a saved image-search key without substituting another source.
pub(crate) fn require_api_key(value: Result<Option<String>, String>) -> Result<String, String> {
    value?.ok_or_else(|| "選択した検索サービスのAPIキーを設定してください。".to_owned())
}
