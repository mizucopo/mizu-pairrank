# 開発・技術情報

アプリの紹介と画面は [README](../README.md)、詳しい操作とバックアップは[利用ガイド](user-guide.md)を参照してください。

## 開発環境

- Node.js: [`.node-version`](../.node-version) のバージョンを使用します。
- Rust: [`rust-toolchain.toml`](../rust-toolchain.toml) に従います（stable、rustfmt、Clippy）。
- OSごとのネイティブ開発依存は [Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)を準備します。

フロントエンドは `src/`、Rust のアプリ本体は `src-tauri/` にあります。`dist/` と `src-tauri/target/` は生成物です。

## 起動と品質チェック

```bash
npm ci
npm run tauri dev
```

`npm run dev` 単体ではViteのみが起動するため、保存・比較にはTauriから起動してください。

全品質チェック:

```bash
npm run check
```

TypeScript 7・type-aware Oxlint・Prettier・Vitest・Viteビルドと、Rustのfmt・Clippy・テストを実行します。画像検索のテストはモックを利用し、実APIキーやOSの資格情報ストアにはアクセスしません。

Rust依存の更新時も、テスト専用APIの互換性を含めて `npm run check` で確認し、PRのTauri Quality ChecksでLinuxの品質ゲートと全OSのネイティブ回帰（`native-pr-checks`）が成功したことを確認してください。特に0.xのminor更新ではAPI変更があり得るため、変更履歴と利用箇所を確認します。SQLトレースを使うテストは、登録・解除とエラー処理を `src-tauri/src/database.rs` の `set_profile_trace` に集約しています。

ネイティブ回帰は [repo-template の共通プロファイル](native-pr-checks.md)で macOS ARM64／Windows x64／Windows ARM64 に対して実行します。資材のビルド、Clippy、全機能のRustテストを維持し、Rustの依存はロックファイルに固定します。アプリ内のサードパーティー通知と配布ZIPの検証は引き続き既存の品質ゲート・リリースフローで行います。

Rust依存の脆弱性は、[Security Checks](security-checks.md#rust-cargo-audit) の手順で `src-tauri/Cargo.lock` 全体を監査し、PRのSecurity Checksも成功したことを確認します。現在のビルドで選択していない任意依存や他OS向け依存も監査対象です。検出された場合は依存経路と修正版の互換性を調べ、`cargo update --manifest-path src-tauri/Cargo.toml -p <crate> --precise <修正版>` でlockfileを更新して再監査し、品質チェックを実行してください。監査の除外や失敗の無視で通さず、既存のDependabot更新と定期監査を継続します。

## 画像検索の認証情報の確認

`python3 .github/scripts/check-credential-contract.py` は、3 OS 共通の[認証情報の保管テスト](tauri-credentials.md)を実行します。OS ストアをメモリ上のテスト用ストアに置き換え、アプリの保存処理とファイルロックを使います。`npm run check` では ChatGPT の切断、疎通テストの結果を含む 8 用途の個別削除、Windows の 128 KiB セッションの分割保存と復元も確認します。

配布前は各 OS でテスト専用の OS ユーザーとダミーキーを使います。次のように Tauri の識別子を変更すると、認証情報を配布版から分離できます。リストと画像の保存先は識別子を変更しても同じドキュメントフォルダー内です。

```bash
npm run tauri -- dev --config '{"identifier":"dev.mizu.mizu-pairrank.dev"}'
```

1. 未使用の識別子で Brave と OpenAI のキーを保存し、片方を差し替えます。アプリを終了して同じ識別子で起動し、設定画面を開くと両方のキー欄が自動で伏せ字になり、まだ検索に使えないことを確認します。ダミーキーで実サービスへの疎通テストは実行しません。
2. 片方のキー欄で Backspace または Delete を押して削除し、再起動してもう片方が残ることを確認します。最後のキーを削除して再起動し、両方が未設定で現行項目が 0 件であることを確認します。この確認ではモデル一覧を取得せず、取得方法を変更せず、ChatGPT の登録も作りません。ChatGPT の切断はトークンを消し、再接続に使う登録とホスト ID を保持します。
3. macOS のキーチェーンと Linux の Secret Service では、上記の識別子とアカウント `credentials-v1` の組み合わせが保存中は 1 件であることを確認します。Linux ではストアが利用できない間は変更に失敗し、復旧後に元の値が残ることも確認します。
4. Windows の資格情報マネージャーでは `brave-image-search` と `openai-image-search` がそれぞれ同じ識別子の下で 1 件ずつになり、差し替えても増えないことを確認します。通常のキーの上限は UTF-16 で 2,560 バイトです。ChatGPT セッションと OpenAI のモデル一覧はそれぞれ別のマニフェストと分割したバイト列で保存します。

### 配布版の識別子と切り替えの検証

`.copier-answers.yml` の `tauri_identifier` と `src-tauri/tauri.conf.json` の `identifier` は `dev.mizu.mizu-pairrank` です。OS 別の上書きはありません。4.0.0 の識別子は `dev.mizu.pairrank` です。

- Windows x64／ARM64 は ZIP から展開した実行ファイルを、Linux x86_64 は ZIP から展開した AppImage を起動します。`tests/gui-smoke.sh` は標準の起動確認後、WebView 用ディレクトリがそれぞれ `%LOCALAPPDATA%`、`$XDG_DATA_HOME`（既定は `~/.local/share`）の下に新識別子で作られたことを確認します。言語設定は新しい領域では日本語から始まります。
- macOS ARM64 は展開したアプリの `Info.plist` の `CFBundleIdentifier` を照合します。表示言語は WKWebView の既定ストアに依存し、引き継ぎを保証しません。Homebrew も同じ ZIP を使います。[Tap の識別子検証](https://github.com/mizucopo/homebrew-tap/issues/31)と公開順を調整し、更新後の Cask でも確認してください。
- ネイティブの Rust テストでは、一時ドキュメント内で旧識別子で比較と画像を保存し、新識別子で再度開いてリストの内容と画像のバイト列を照合します。資格情報は OS ストアをテスト用に置き換え、旧識別子の全 8 用途が新版では未設定になり、新版で保存・再起動・削除しても旧版の内容が変わらないことを検証します。

実機ではテスト専用ユーザーで、配布経路ごとに新規起動と[旧版からの切り替え](user-guide.md#アプリ識別子が変わる更新)を分けて確認します。新規ではリストと画像検索の設定が空であること、切り替えでは旧版で作ったリスト・順位・画像が残り、旧版で保存したダミーキーを新版で読み込めないことを確認します。OS ストアで旧識別子の項目が残ることも確認してください。

### 疎通テストと旧版への復旧

以下の復旧操作は両方の版が**同じ識別子**を使う場合に限ります。識別子が変わった場合、新版で再入力しても旧識別子の保存内容は変わりません。

疎通テストはサービスごとに実行します。テスト中は試行IDを、成功後は接続条件のダイジェストと識別子をOSの資格情報ストアに保存します。APIキーやChatGPTトークンはフロントエンドに読み戻しません。Windowsではサービス別の確認結果を個別の項目に保存し、キーやセッションの形式は変わりません。

OpenAI のモデル一覧と選択は、OS ストア内で取得方法と API キーのダイジェストまたは ChatGPT の登録 ID に対応付けます。旧版の手入力モデルは利用しません。モデル一覧取得中に認証先が変わった場合は結果を破棄します。macOS と Linux では旧版で廃止済みの検索元を保存した場合も、共有レコード内のその値を変更しません。新しい用途を知らない旧版では共有レコードを読み込めない場合があります。ストア全体を削除せず、新版に戻して設定を読み込んでください。

## Dependabot の更新確認

### Rust 依存監査

Dependabot PR の Rust 依存監査が失敗したら、Security Checks のサマリーで各検出の分類を確認します。

- **ベースにも存在**する場合は、`main` の依存関係を別の PR で先に修正します。取り込み後、Dependabot PR を最新の `main` に同期し、新しいコミットで Security Checks と品質チェックが成功したことを確認します。
- **PRで新規**の場合は、Dependabot PR で検出された依存経路と修正版の互換性を確認し、依存関係を修正して再検証します。
- **未確認**の場合は、ログからベースや監査結果を取得・照合できなかった原因を調べ、比較できる状態で再実行します。判定できるまでマージを保留します。

### pdfmake の配布用 NOTICE

pdfmake の更新候補が出たら、保守担当が採用中の版と候補版の npm 配布物を比較します。`build/pdfmake.js` と `build/pdfmake.js.map` の差分、ソースマップが示す内包コードの一覧、該当するライセンス原文と出典を確認します。確認できない内包コードやライセンスがあれば、マージを保留します。

確認結果を [`scripts/third-party-license-inputs.json`](../scripts/third-party-license-inputs.json) に反映し、`npm run notices:generate` で [`src/assets/THIRD_PARTY_NOTICES.txt`](../src/assets/THIRD_PARTY_NOTICES.txt) を再生成します。依存更新と同じ PR で両ファイルの差分をレビューし、`npm run check` が成功したことを確認してからマージを判断します。

## 評価と順位判定

「大好き」は相手との好みの差が大きいことを意味します。5段階へ拡張したTrueSkillで評価と不確実性σを更新し、期待情報量の大きいペアを自動選択します。順位は推定評価μの順です。

Tier はリスト内の最高μから最低μまでを5等分して自動で決まり、境界上の値は下位の Tier に入ります。同じμの項目は同じ Tier に入り、全項目が同点なら C に入ります。比較で評価が変わると Tier も更新されます。

終了条件は、全項目のσが2.5以下、かつ直近max(20,項目数)回答の間に各項目の順位幅が1位以内になることです。新しい項目の追加・削除・比較再開で終了判定の履歴窓をリセットし、既存の評価は保持します。項目数に固定上限はありません。通常500項目未満を想定しています。

モデルのパラメーター・ペア選択・取り消しの実装は[評価と比較](rating.md)を参照してください。

## リスト共有のファイル形式

リストのエクスポートは `*.pairrank.zip` として保存し、ZIP内に `list.json` を1つ格納します。リスト名・登録順の項目・タグを含み、画像は明示的に選択した場合だけ含みます。比較履歴・評価・順位・内部ID・画像の保存パスや取得元URL・検索用APIキーは含みません。

JSONの形式名は `mizu-pairrank-list`、バージョンは `1` です。ZIP・展開後のJSONとも50MiB・5,000項目・1,000タグ・タグ割り当て合計50,000件まで、リスト名と項目名は1,000文字・タグ名は30文字まで対応します。任意の画像は1枚20MiB以下のBase64 PNGです。画像は通常の登録と同じサイズ・画素数制限で再保存し、埋め込まれたメタデータを引き継ぎません。未知のフィールド・バージョンや不正なタグ参照は取り込みません。ZIPは非暗号化・分割なし・ZIP64なし・コメントなしの形式に対応し、他のファイルや不正なパスは取り込みません。

画像を含める場合は500枚・合計1億画素までです。利用者向けの操作と再配布時の注意は[リストの共有](user-guide.md#リストの共有)を参照してください。

## 保存とスキーマ更新

DBのスキーマバージョンを保持し、起動時に必要なマイグレーションを順番に自動適用します。変更はまとめて確定し、失敗した場合は更新前のスキーマ・データ・バージョンを維持します。新しいDBを古いアプリで開いた場合は、アプリの更新を案内して操作を停止します。

保存先・バックアップ手順は[利用ガイド](user-guide.md#保存とアップデート)、スキーマ変更の手順と保証範囲は[保存・移行・画像管理](storage.md)を参照してください。

## 開発・リリース関連文書

- [コントリビューションとリリース分類](../CONTRIBUTING.md)
- [リリースの設定と復旧](release.md)
- [Homebrew Tap への通知](homebrew-tap-notification.md)
- [ドメイン用語](../CONTEXT.md)
- [紹介画像の撮影方法](screenshots.md)

## 翻訳の追加

表示文言は `src/lib/i18n.ts` の `t()` を通し、日本語の原文と英語辞書
（`src/lib/locales/`）で管理します。動的な値には `{name}` のような名前付き
プレースホルダーを使い、HTML に入れる利用者の入力は描画時にエスケープします。
リスト名・項目名・タグ名や保存データ、バックエンドのエラー判定用文字列は翻訳しません。
言語設定は `pairrank.language` として端末の WebView のローカルストレージに保存します。
