# 開発環境と品質チェック

アプリの紹介と画面は [README](../README.md)、詳しい操作とバックアップは[利用ガイド](user-guide.md)を参照してください。

## 開発環境

- Node.js: [`.node-version`](../.node-version) のバージョンを使用します。
- Rust: [`rust-toolchain.toml`](../rust-toolchain.toml) に従います（stable、rustfmt、Clippy）。
- OSごとのネイティブ開発依存は [Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)を準備します。

フロントエンドは `src/`、Rust のアプリ本体は `src-tauri/` にあります。`dist/` と `src-tauri/target/` は生成物です。

## 起動と品質チェック

```bash
npm ci
npm run tauri -- dev
```

`npm run dev` 単体ではViteのみが起動するため、保存・比較にはTauriから起動してください。

全品質チェックを実行します。

```bash
npm run check
```

TypeScript 7・type-aware Oxlint・Prettier・Vitest・Viteビルドと、Rustのfmt・Clippy・テストを実行します。画像検索のテストはモックを利用し、実APIキーやOSの資格情報ストアにはアクセスしません。

Rust の依存更新時は、特に 0.x の minor 更新で API が変わる場合があるため、変更履歴と利用箇所を確認します。SQL トレースを使うテストの登録・解除とエラー処理は `src-tauri/src/database.rs` の `set_profile_trace` に集約しています。PR では [Tauri のネイティブ検証](native-pr-checks.md)で Linux x86_64・macOS ARM64・Windows x64／ARM64 の配布 ZIP の起動を確認します。認証情報の動作を確認する場合は[製品の検証手順](credential-verification.md)を使います。

## 依存更新の検証

### Rust 依存監査

[Security Checks](security-checks.md) は `src-tauri/Cargo.lock` 全体を監査します。他 OS 向けや、現在のビルドで選択していない任意依存も対象です。Dependabot PR の監査が失敗したら、サマリーで検出の分類を確認します。

- **ベースにも存在**する場合は、`main` の依存関係を別の PR で先に修正します。取り込み後、Dependabot PR を最新の `main` に同期し、新しいコミットで Security Checks と品質チェックが成功したことを確認します。
- **PRで新規**の場合は、Dependabot PR で検出された依存経路と修正版の互換性を確認し、依存関係を修正して再検証します。
- **未確認**の場合は、ログからベースや監査結果を取得・照合できなかった原因を調べ、比較できる状態で再実行します。判定できるまでマージを保留します。

互換性を確認した修正版を `cargo update --manifest-path src-tauri/Cargo.toml -p <crate> --precise <修正版>` でロックファイルに反映し、再監査と品質チェックを実行します。監査の除外や失敗の無視で通さず、既存の Dependabot 更新と定期監査を続けます。

### pdfmake の配布用 NOTICE

pdfmake の更新候補が出たら、保守担当が採用中の版と候補版の npm 配布物を比較します。`build/pdfmake.js` と `build/pdfmake.js.map` の差分、ソースマップが示す内包コードの一覧、該当するライセンス原文と出典を確認します。確認できない内包コードやライセンスがあれば、マージを保留します。

確認結果を [`scripts/third-party-license-inputs.json`](../scripts/third-party-license-inputs.json) に反映し、`npm run notices:generate` で [`src/assets/THIRD_PARTY_NOTICES.txt`](../src/assets/THIRD_PARTY_NOTICES.txt) を再生成します。依存更新と同じ PR で両ファイルの差分をレビューし、`npm run check` が成功したことを確認してからマージを判断します。

## 翻訳の追加

表示文言は `src/lib/i18n.ts` の `t()` を通し、日本語の原文と英語辞書
（`src/lib/locales/`）で管理します。動的な値には `{name}` のような名前付き
プレースホルダーを使い、HTML に入れる利用者の入力は描画時にエスケープします。
リスト名・項目名・タグ名や保存データ、バックエンドのエラー判定用文字列は翻訳しません。
言語設定は `pairrank.language` として端末の WebView のローカルストレージに保存します。

## 関連文書

- [言語の共通設定](language-configuration.md)
  - [TypeScript と Tauri のチェック](../.codex/languages/typescript.md)
  - [Rust のセットアップ](../.codex/languages/rust.md)
- [Tauri GUI の組み込み](tauri-gui.md)
- [認証情報の保管](tauri-credentials.md)
- [ネイティブ PR 検証](native-pr-checks.md)
  - [依存関係のセキュリティ検査](security-checks.md)
- [画像検索の認証情報の検証](credential-verification.md)
- [紹介画像の撮影手順](screenshots.md)
  - [サンプル写真の出典とライセンス](screenshots/assets/CREDITS.md)
