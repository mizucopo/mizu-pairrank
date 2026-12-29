# Mizu Pairrank

好きな作品や食べ物をふたつずつ比べて、自分の好みのランキングを作るデスクトップアプリです。5 段階の回答から順位と Tier 表を作り、タグで絞り込んだ結果を PDF・HTML・Markdown に保存できます。

![比較画面でふたつの項目を見比べ、5 段階の好みで回答する](docs/images/comparison.png)

## ダウンロード

[最新の安定版](https://github.com/mizucopo/mizu-pairrank/releases/latest)の「Assets」から対応する ZIP を選びます。アプリは「Source code」の ZIP には入っていません。

| 対応環境                              | ZIP の末尾                               | 展開後の起動                                                              |
| ------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------- |
| Windows x64／ARM64                    | `-windows-x64.zip`／`-windows-arm64.zip` | フォルダー内の `.exe` を開く                                              |
| macOS Apple Silicon                   | `-macos-arm64.zip`                       | `Mizu Pairrank.app` を「アプリケーション」へ移して開く                    |
| Linux x86_64（Ubuntu 22.04 でビルド） | `-linux-x86_64.zip`                      | WebKitGTK 4.1・GTK 3・FUSE 2 を用意し、導入ガイドに沿って AppImage を開く |

Apple Silicon Mac は [Homebrew](https://brew.sh/ja/) でも導入できます。

```bash
brew install --cask mizucopo/tap/mizu-pairrank
```

macOS 版はアドホック署名で Apple の公証を受けていません。起動が止まった場合は導入ガイドを確認してください。ドキュメントフォルダーへのアクセスはリストや画像の保存に必要です。

**6.0.0 より前の版からは初回に手動更新が必要です。** ZIP を GitHub Releases から入手するか、Homebrew で導入した場合は Cask を更新します。作業前に旧版からの移行ガイドを確認してください。

## 使い方

1. 「最初のリストを作成」で名前を付け、比べたい項目を改行区切りで 2 つ以上入力して「項目を追加」を押します。画像やタグは後から付けられます。
2. 「比較する」で好みを回答します。キーボードの **1〜5** でも回答でき、判断できないペアのスキップや直前の回答の取り消しもできます。
3. 「ランキング」で順位を確認します。「Tier 表」では評価に応じて S・A・B・C・D に分類します。「順位ほぼ確定」になった後も比較を再開できます。

![項目画面で名前・画像・タグを管理する](docs/images/items.png)

![ランキング画面で順位を確認し、タグで絞り込む](docs/images/ranking.png)

![Tier 表に項目を S から D までの 5 段階で表示する](docs/images/tier.png)

画面は実際のアプリの表示にサンプルデータを入れた撮影時の例です。現行版では「マイリスト」の対象行を右クリックするか Shift+F10 でリスト操作を開きます。Tier 表のカードは表示幅に合わせて折り返します。

歯車の設定では表示言語を選べます。画像検索を使う場合は、利用ガイドから設定手順を確認してください。

## ドキュメント

- [OS 別の導入ガイド](docs/installation.md)
  - [旧版からの移行ガイド](docs/migration.md)
  - [通常の更新とバックアップ](docs/data-maintenance.md)
- [利用ガイド](docs/user-guide.md)
  - [画像の登録と検索設定](docs/image-search.md)
  - [リスト共有ファイルの仕様](docs/list-format.md)
- アプリの仕組み
  - [ドメイン用語](CONTEXT.md)
    - [ドメインモデルを扱う手順](docs/agents/domain.md)
  - [評価と比較](docs/rating.md)
  - [保存・スキーマ移行・管理画像](docs/storage.md)
- [開発環境と品質チェック](docs/development.md)
  - [TypeScript と Tauri のチェック](.codex/languages/typescript.md)
  - [Rust のセットアップ](.codex/languages/rust.md)
  - [言語別の共通設定](docs/language-configuration.md)
  - [Tauri GUI の組み込み](docs/tauri-gui.md)
  - [画像検索の認証情報を検証する](docs/credential-verification.md)
    - [Tauri 認証情報の保管契約](docs/tauri-credentials.md)
  - [ネイティブ PR 検証](docs/native-pr-checks.md)
    - [依存関係のセキュリティ検査](docs/security-checks.md)
  - [紹介画像の撮影手順](docs/screenshots.md)
    - [サンプル写真の出典とライセンス](docs/screenshots/assets/CREDITS.md)
- [変更管理とリリース分類](CONTRIBUTING.md)
  - [エージェント向けのプロジェクト指示](AGENTS.md)
    - [作業に合った開発スキルの選び方](docs/agents/skills.md)
    - [README と詳細文書の書き方](docs/agents/readme.md)
  - [Issue の扱い方](docs/agents/issue-tracker.md)
    - [Issue と PR のラベルの用途](docs/agents/triage-labels.md)
      - [共通ラベルの定義](docs/agents/labels.tsv)
  - [コミット手順](docs/agents/commits.md)
  - [PR の作成手順](docs/agents/create-pr.md)
    - [PR 本文のひな形](.github/pull_request_template.md)
    - [必須 CI と Codex レビューの確認](docs/agents/codex-review.md)
  - [リリースの設定と復旧](docs/release.md)
    - [ネイティブ配布物の構成](docs/native-distribution-configuration.md)
    - [Tauri 共通アップデーター](docs/tauri-updater.md)
    - [Homebrew Tap への公開通知](docs/homebrew-tap-notification.md)
