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

**6.0.0 より前の版からは初回に手動更新が必要です。** ZIP を GitHub Releases から入手するか、Homebrew で導入した場合は Cask を更新します。作業前に OS 別の導入ガイドから旧版の移行手順を確認してください。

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
- [利用ガイド](docs/user-guide.md)
- [アプリの仕組み](docs/architecture.md)
- [開発環境と品質チェック](docs/development.md)
- [変更管理とリリース](docs/change-management.md)
