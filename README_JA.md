<h1 align="center">LoliCode</h1>

<p align="center"><strong>デスクトップの相棒「小笨狗」と一緒にコーディング。</strong><br>
好きなモデルをつないでプロジェクトを開き、エージェントの変更やテスト結果を確認できます。</p>

<p align="center">
  <strong><a href="https://lolicode.com/#download">Windows x64 版をダウンロード</a></strong><br>
  <a href="https://github.com/treasureGrove/LoliCode-Releases/releases/latest">GitHub のインストーラーとポータブル版</a> ·
  <a href="https://lolicode.com/#film">デモを見る</a> ·
  <a href="docs/README.md">ドキュメント</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <a href="README_DE.md">Deutsch</a>
</p>

<p align="center">
  <a href="https://lolicode.com/#film"><img src="docs/images/lolicode/companion-tour-still.webp" width="760" alt="デスクトップの相棒「小笨狗」が登場する LoliCode のデモを見る"></a>
</p>

<p align="center">LoliCode が気に入ったら、リポジトリ上部の <strong>Star</strong> から保存できます。</p>

## 現在使える機能

GitHub の Issue を [Loli 秘書（中国語）](docs/guides/lolicode-secretary.md)に任せると、専用の Git ワークツリーで作業を進めます。必要な操作を承認し、差分を確認してから、ドラフトのプルリクエストを作成できます。

- **一つのメイン Agent**：ストリーミング会話、プロジェクト内のファイル操作、ターミナル、権限確認、質問・選択肢、停止、会話履歴、変更内容の確認。
- **モデルと接続先の共通管理**：API 接続先や対応するアカウント認証、モデル一覧、利用可能なモデル設定を管理。コンテキスト長や推論強度は上流サービスの情報と対応状況に依存します。
- **設定の集約**：WorkBuddy、DeepSeek Harness、ZCode、MiMoなどに共通モデルを設定。既存設定を保護し、ツールごとに結果を表示します。
- **メモリと繰り返しタスク**：個人・プロジェクト用のローカルメモリ、Markdownワークフロー、定期・アイドル時タスク、検証済みCLIスキルに対応。CLI本体とアカウントは別途設定し、汎用JS/MCPプラグインはまだ実行しません。
- **キャラクターのいるデスクトップ**：アニメ調テーマ、ピンク髪のちびマスコット、コンパクトなツール進捗、ファイルのサイドプレビュー。
- **使用量と更新**：記録された使用量と LoliCode 独自の更新を確認。コミュニティアカウントとモデル提供元のアカウントは別です。

エージェントの実行は、アプリに同梱された **DeepSeek Harness** が担います。**Tauri 2 と Rust** がツール呼び出しやモデルへの接続を仲介し、**React と TypeScript** が画面を構成します。[アーキテクチャ（中国語）](ARCHITECTURE.md)

Windows、macOS、Linux を対象としています。現在の公開パッケージは **Windows x64 の NSIS インストール版とポータブル ZIP** です。macOS と Linux のパッケージはまだ公開していません。検証範囲は各リリースを確認してください。

## インストールと使い始め方

1. [LoliCode ダウンロードページ](https://lolicode.com/)から環境に合うパッケージを取得します。
2. 接続先・モデル管理で接続先を追加し、モデルを選びます。
3. ワークベンチでプロジェクトフォルダーを開き、依頼を入力して権限や変更内容を確認します。

左下のアバターメニューまたは更新ボタンからソフトウェア更新を確認できます。インストール版は [LoliCode の署名付き更新マニフェスト](https://tools.treasuregrove.art/lolicode/updates/stable.json)を使用します。ポータブル版はダウンロードページとリリース手順に従って更新してください。

LoliCode は既存データとの互換性のため、保存先に歴史的な `~/.tai-switch` を引き続き使用します。[インストールガイド](docs/user-manual/ja/1-getting-started/1.2-installation.md)を参照してください。

## 今後の方向性

共通のメイン Agent を中心に、**UE ツール**と**Tavern 形式のキャラクター対話**を独立した業務アプリとして追加する予定です。高度なメモリプロバイダー、音声、マスコットとの豊かな対話、フロントエンド・3D 向け軽量モデル **sillyDog** も今後の構想です。

これらは開発計画であり、現在すべて利用できるわけではありません。参照元のアプリ全体を取り込むのではなく、必要な機能やコンポーネントを接続します。[製品構想](docs/guides/lolicode-product-vision.md)、[最初のマイルストーン](docs/guides/lolicode-phase-one-plan.md)、[機能と出典](docs/guides/lolicode-platform-capabilities.json)を参照してください。

## ローカル開発

コードの保守は[構成ガイド](ARCHITECTURE.md)から始めてください。[LoliCode.code-workspace](LoliCode.code-workspace) を開くと、依存関係・生成物・ログを非表示にできます。

`.node-version` 指定の Node.js（Harness の最低要件は 24.9.0）、pnpm 10.12.3、`rust-toolchain.toml` 指定の Rust を用意し、[Tauri の前提条件](https://v2.tauri.app/start/prerequisites/)を確認します。

```sh
git clone https://github.com/treasureGrove/LoliCode.git
cd LoliCode
pnpm install --frozen-lockfile
pnpm prepare:harness-runtime
pnpm dev
```

フロントエンドは Vite で更新されます。Rust の変更時は開発プロセスを再ビルド・再起動するため、インストーラーの作成は不要です。Agent crate も監視する場合：

```sh
pnpm dev --additional-watch-folders ../crates/lolicode-agent
```

検証手順は[貢献ガイド](CONTRIBUTING.md)、パッケージ作成と署名は[リリースガイド](docs/guides/lolicode-release.md)を参照してください。

## サポート・出典・ライセンス

[LoliCode Issues](https://github.com/treasureGrove/LoliCode/issues)、[サポート](SUPPORT.md)、[セキュリティ方針](SECURITY.md)、[行動規範](CODE_OF_CONDUCT.md)を利用してください。

[コミュニティ・アカウント](https://lolicode.com/all) · [更新履歴](CHANGELOG.md)

treasureGrove が権利を持つ独自コードのライセンスは [MIT + NO CLAUDE (MITNC-1.0)](LICENSE) です。

LoliCode は独立して保守しています。設定基盤は CC Switch に由来し、元の [MIT ライセンス](LICENSE)、著作権表示、[ベースライン記録](FORK_BASELINE.md)を保持しています。他の再利用コンポーネントは[第三者通知](THIRD_PARTY_NOTICES.md)に記載しています。参照プロジェクトの全機能やプラグイン互換性を約束するものではありません。
