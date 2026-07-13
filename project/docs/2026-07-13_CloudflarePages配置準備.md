# Cloudflare Pages 配置準備メモ（Phase 5に向けて）

作成日: 2026-07-13
状態: **準備のみ完了（実デプロイはPhase 5で実施）**

## 今回行ったこと（HTML分割）

メンテナンス性とCDN配信効率のため、単一HTMLを次の3ファイルに分割した（見た目・機能の変更なし）。

| ファイル | 内容 |
|---|---|
| `index.html` | HTML骨格＋pdf.js worker のfile://用読込スクリプト（インラインのまま） |
| `assets/app.css` | 全スタイル（旧`<style>`ブロック） |
| `assets/app.js` | 全ロジック（旧メイン`<script>`ブロック・`'use strict'`維持） |
| `lib/` | 同梱ライブラリ（従来どおり・バージョン固定） |

**技術上の注意（変更禁止事項）**:
- `assets/app.js` は **ES module にしない**（`type="module"` は file:// で動かない。PCダブルクリック起動の要件を守るため従来型scriptのまま）
- pdf.js worker の `document.write` 分岐（file://判定）は `index.html` のインラインscriptに残す
- qpdf（発行版機能）は実行時に `lib/qpdf.js` を相対パスで動的読込するため、配置構成を変えないこと

## 検証結果（2026-07-13・分割後）

- file://（ヘッドレスChrome）: app.js実行を確認（プリセットchip描画・スライダー値表示・アイコン注入）。JSエラーなし
- http（ローカルサーバー＋Playwright）: PDF読込→サムネイル→ライブプレビュー→書き出し→結果表示まで正常。consoleエラーはfavicon 404のみ（下記）

## Phase 5（実デプロイ）でやること

1. **公開ファイルの絞り込み**: リポジトリ直下には `project/`・`tools/`・`sample/`・`mocks/` など公開不要なフォルダがある。
   そのままPagesにディレクトリごとアップロードすると全部公開されるため、**デプロイ用フォルダを組み立ててからアップロードする**方式を推奨:
   - 含める: `index.html` / `assets/` / `lib/`
   - 方法: wrangler なら `wrangler pages deploy <組み立てたフォルダ>`、またはダッシュボードのダイレクトアップロード
2. **favicon の追加**（任意・推奨）: 現在 `favicon.ico` が無く404になる。小さなSVG/ICOを `assets/` に置き `<link rel="icon">` を追加する
3. ビルドコマンドは**不要**（静的ファイルのみ。フレームワーク・ビルドツール不使用の方針どおり）
4. デプロイ後の確認: https配信でも pdf.js worker が実ワーカーで動くこと（workerSrc分岐）・発行版（qpdf-wasm読込）が動くこと・スマホ実機（Phase 4と合流）
