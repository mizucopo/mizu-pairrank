# OS 別の導入ガイド

[GitHub Releases の最新安定版](https://github.com/mizucopo/mizu-pairrank/releases/latest)の「Assets」から、使う OS と CPU に合った ZIP を選びます。「Source code」はソースのアーカイブです。6.0.0 より前の版から更新する場合は、先に[旧版からの移行ガイド](migration.md)をご覧ください。

## Windows

x64 の PC は `-windows-x64.zip`、ARM 搭載 PC は `-windows-arm64.zip` を選びます。ZIP を展開し、フォルダー内のアプリ（`.exe`）を起動します。

## macOS（Apple Silicon）

`-macos-arm64.zip` を展開し、`Mizu Pairrank.app` を Finder の「アプリケーション」フォルダーに移して開きます。

Homebrew で導入する場合は、[Homebrew](https://brew.sh/ja/) を準備し、ターミナルで実行します。

```bash
brew install --cask mizucopo/tap/mizu-pairrank
```

Tap の追加が必要なら `brew tap mizucopo/tap` を実行してから再試行します。信頼の確認を求められたら、[配布元の Cask](https://github.com/mizucopo/homebrew-tap/blob/main/Casks/mizu-pairrank.rb)を読み、表示された `brew trust` の案内に従ってください。インストール後は Finder から起動します。

ZIP と Homebrew のどちらもアドホック署名で、Apple の公証を受けていません。初回起動を Gatekeeper に止められた場合は配布元を確認し、[Apple の案内](https://support.apple.com/ja-jp/102445)に従ってください。「ドキュメント」へのアクセスを求められたら、リストと画像の保存に必要なため許可してください。

## Linux（x86_64）

`-linux-x86_64.zip` を選びます。Linux 版は Ubuntu 22.04 x64 でビルドしています。Ubuntu 22.04 のデスクトップ環境では、必要なランタイムをインストールします。

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0 xdg-user-dirs libfuse2
```

データは XDG ドキュメントフォルダー内の `mizu-pairrank` に保存します。ドキュメントフォルダーが未設定なら、起動前に `xdg-user-dirs-update` を実行します。

ZIP 内の AppImage を書き込めるフォルダーに展開し、`mizu-pairrank.AppImage` に名前を変え、そのフォルダーで次のコマンドを実行します。

```bash
chmod +x mizu-pairrank.AppImage
./mizu-pairrank.AppImage
```

起動後は[利用ガイド](user-guide.md)に沿って最初のリストを作成できます。

## 関連文書

- [旧版からの移行ガイド](migration.md)
- [通常の更新とバックアップ](data-maintenance.md)
- [共通アップデーターの操作](tauri-updater.md)
