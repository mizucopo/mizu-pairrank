# Mizu Pairrank

ふたつの項目を比べて、自分の好みのランキングを作るデスクトップアプリです。
好きな作品や食べ物などを登録し、「どちらが好き？」に答えるだけで、ランキングと Tier 表を作れます。

![比較画面：ふたつの項目を見比べ、5段階の好みで回答](docs/images/comparison.png)

## ダウンロード

6.0.0 より前の版をお使いの方は、更新前に[旧版からの移行ガイド](docs/migration.md)をご覧ください。

macOS 版は Homebrew、ZIP ともにアドホック署名で、Apple の公証を受けていません。初めて開くときに Gatekeeper が起動を止めた場合は、配布元を確認し、[Apple の案内](https://support.apple.com/ja-jp/102445)に従ってください。「ドキュメント」フォルダーへのアクセスを求められたら、リストや画像の保存に必要なため許可してください。

### Homebrew（Apple Silicon Mac）

[Homebrew](https://brew.sh/ja/) をインストールした Mac で、ターミナルを開いて次のコマンドを実行します。

```bash
brew install --cask mizucopo/tap/mizu-pairrank
```

Tap の追加が必要な場合は `brew tap mizucopo/tap` を実行してから再試行します。信頼の確認を求められたら、[配布元の Cask](https://github.com/mizucopo/homebrew-tap/blob/main/Casks/mizu-pairrank.rb) を確認し、表示された `brew trust` の案内に従ってください。

Finder の「アプリケーション」フォルダーから `Mizu Pairrank.app` を開き、[使い方](#使い方)に沿って最初のリストを作成します。

#### Homebrew で更新する

アプリを終了してから次のコマンドを実行し、更新後にもう一度開きます。アプリの更新画面から ZIP をダウンロードする必要はありません。

```bash
brew update
brew upgrade --cask mizucopo/tap/mizu-pairrank
```

### GitHub Releases の ZIP

[最新の安定版](https://github.com/mizucopo/mizu-pairrank/releases/latest)の「Assets」から、お使いのパソコンに合う ZIP をダウンロードしてください。「Source code」にはアプリが入っていません。

- **Windows**: 通常は `-windows-x64.zip` で終わる ZIP、ARM搭載PCは `-windows-arm64.zip` で終わる ZIP を選び、展開したフォルダー内のアプリ（`.exe`）を起動します。
- **macOS（Apple Silicon）**: `-macos-arm64.zip` で終わる ZIP を選び、展開した `Mizu Pairrank.app` を「アプリケーション」フォルダーに移して起動します。
- **Linux（x86_64）**: `-linux-x86_64.zip` で終わる ZIP を展開し、[下の手順](#linux-での起動)で AppImage を起動します。

### Linux での起動

Linux 版は Ubuntu 22.04 x64 でビルドしています。Ubuntu 22.04 のデスクトップ環境で、WebKitGTK 4.1、GTK 3 と FUSE 2 のランタイムをインストールしてください。

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 xdg-user-dirs libfuse2
```

AppImage を自分が書き込めるフォルダーに保存し、`mizu-pairrank.AppImage` に名前を変えてから、そのフォルダーで実行してください。

```bash
chmod +x mizu-pairrank.AppImage
./mizu-pairrank.AppImage
```

データは XDG のドキュメントフォルダー内の `mizu-pairrank` に保存します。ドキュメントフォルダーが未設定の場合は、起動前に `xdg-user-dirs-update` を実行してください。

## 使い方

### 1. 比べたい項目を登録

「最初のリストを作成」を選び、リスト名を入力して「作成」を押します。比べたい項目名を改行で区切って2つ以上入力し、「項目を追加」を押します。あとから画像やタグも付けられます。

[画像検索の設定](docs/user-guide.md#画像検索)は任意です。画像なしでも、手元の画像を登録しても使えます。OpenAI で検索する場合は、初回に「モデル一覧を取得」を押し、モデルを選んで「疎通テスト」を実行してください。テストにも利用料金や利用制限が適用されます。

![項目画面：リスト内の項目を画像やタグと一緒に管理](docs/images/items.png)

### 2. ふたつずつ比較

「比較する」を開き、**Aが大好き / Aが好き / 同じ / Bが好き / Bが大好き**から回答します。キーボードの **1〜5** でも操作できます。

判断できないペアはスキップでき、押し間違えたときは直前の回答を取り消せます。

### 3. ランキングを確認

回答を重ねると順位が更新されます。タグで絞り込み、ジャンルごとのランキングも確認できます。「順位ほぼ確定」になった後も、比較を再開できます。

![ランキング画面：比較結果を順位順に表示し、タグで絞り込み](docs/images/ranking.png)

### 4. Tier 表で一覧・出力

評価に応じて **S・A・B・C・D** に自動で分類します。ランキングと Tier 表は PDF／HTML／Markdown で保存でき、リストの書き出し・取り込みもできます。

![Tier 表：項目をSからDまでの5段階に分類して表示](docs/images/tier.png)

画面はサンプルデータでの操作例です。

## 表示言語

右上の歯車を押し、「設定」で、日本語・English・システム設定に合わせる、を選べます。
切替はすぐに反映され、次回起動時も保持されます。初期設定は日本語です。
システム設定では優先言語のうち日本語または英語を使用し、どちらもなければ英語になります。
リスト名・項目名・タグ名は変更しません。PDF／HTML／Markdown の表も選択中の言語で出力します。

## 詳しく知る

- [利用ガイド](docs/user-guide.md): 操作の詳細、画像検索、リストの共有、保存とバックアップ
- [開発・技術情報](docs/development.md): 開発環境、品質チェック、評価・保存・ファイル形式の仕様
- [不具合報告・機能の提案](https://github.com/mizucopo/mizu-pairrank/issues)
