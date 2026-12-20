# G2 Map Nav (`even-g2-map`)

Even Realities G2（Even Hub SDK v0.0.16）向けのマップ＆AI ナビゲーションアプリ。

## 主な機能

- **運転視界を空ける四隅 HUD（純正 Navigate を参考にコンパクト化）**
  - **右下** `160×124 px`（`map-mini`, x:408 y:156。`ImageContainerProperty` 1 枚、旧 288×288 の 1/4 以下）に黒背景・道路強調のミニマップ、高輝度ルート線、次ターン強調、現在地シェブロン、極小コンパス、スケールバー、四隅の L 字マークを描画（4bit グレースケール）。
  - **左上** `nav-turn`: 次の右左折矢印・距離・道路名の 2〜3 行のみ（公共交通は `■ 山手線` / `東京→渋谷 (12:45発)`。未設定時は `目的地未設定 / 長押し: 音声`）。
  - **右上** `nav-status`: 低輝度の 1 行（例 `12:40 車 OSM`）。**左下** `nav-footer`: 低輝度で `残1.2km 15分 12:55着 / 東京駅`（未設定時は `Z16 進行上`）。
  - 中央（x:260〜408）と左中段（y:100〜236）は何も置かず前方視界を確保。スマホのプレビューも同じ比率の 2:1 黒枠で確認できる。
  - 進行方向上向き（ヘディングアップ）と北上固定（ノースアップ）を切替可能。
- **地図 API（OpenStreetMap 既定 / Google Maps 切替）**
  - **デフォルト（API キー不要）**: OpenStreetMap Japan タイル（`tile.openstreetmap.jp`、フォールバック `tile.openstreetmap.org`）から道路色抽出で黒背景 HUD 化 ＋ Photon / Nominatim 場所検索 ＋ OSRM（車・徒歩・自転車）。
  - **Google Maps 切替**: Google Places API (New) ＋ Google Routes API v2（車・徒歩・自転車・**公共交通機関**対応）＋ 任意で Google Static Maps ダークタイル。
- **移動手段切替**: 徒歩 / 車 / 自転車 / 公共交通機関（G2 メニュー、ダブルタップ、スマホ画面、音声のすべてから切替可能）。
- **AI トークウィンドウ & 音声目的地設定（xangi / Muse / カスタム + Groq STT）**
  - G2 長押し（またはメニュー/スマホボタン）で録音して文字起こし。STT は既定の **自動**（Groq キーがあれば Groq Whisper `whisper-large-v3-turbo` → `xangi-even-g2` の `/stt` → ブラウザ音声認識の順）。
  - **xangi**（`xangi-even-g2` `/v1/chat/completions`）、**Muse**（OpenAI 互換エンドポイント）、または任意の OpenAI 互換 API（Groq LLM 等）へ接続。
  - 通常の雑談・相談をしながら、「新宿駅まで電車で行きたい」「車に変更」などでそのまま目的地設定・ルート案内開始が可能。

## API 未設定時のデフォルト動作

API キー・URL が一切未設定の初期状態でもエラーで止まらず、基本機能が動く。設定タブの各カードに現在の実効動作を表示する。

| 項目 | 未設定時の動作 |
| --- | --- |
| 地図・ルート | OpenStreetMap（無料）。Google Maps を選んでも API キーが空なら自動で OSM へフォールバック |
| AI バックエンド | **ナビ専用ローカルモード**。「東京駅」「近くのコンビニ」「渋谷駅まで車で行きたい」「ナビ終了」を直接解析して案内。雑談・質問には「AIバックエンド未設定（ナビ専用デフォルトモード）」と穏やかに返答（赤エラーにしない） |
| 音声認識 (STT) | 既定 `auto`。Groq キー → Bridge URL → **ブラウザ音声認識**（キー不要）の順に選択。G2 未接続でも、スマホ/ブラウザの「音声入力」ボタンで目的地を話せる。G2 長押しもブラウザ音声認識へ切替。どれも使えない場合は「STT未設定: 設定タブで Groq API キーを入力してください」と案内 |

## G2 操作一覧

### マップ画面
- **長押し → 離す**: 音声録音 → 文字起こし → AI 送信（目的地指定なら自動で案内開始）
- **タップ**: トークウィンドウを開く
- **上下スワイプ**: 地図ズームイン / アウト（Z13〜Z18）
- **ダブルタップ**: 移動手段切替（徒歩 → 車 → 自転車 → 公共交通）
- **コンテキストメニュー**: トーク画面 / 各移動手段 / 地図切替 / 向き切替 / 案内終了

### トーク画面
- **長押し → 離す**: 音声録音して送信
- **上下スワイプ**: 会話履歴・長文のページ送り
- **ダブルタップ**: マップ画面へ戻る
- **コンテキストメニュー**: 地図に戻る / 音声 開始・停止 / AI 切替 / 移動手段 / 会話クリア

## 開発・テスト・ビルド

```bash
npm install
npm test
npm run build
npm run pack:check
```

ブラウザ単体プレビュー（PC でも走行デモでヘディングアップ地図を確認可能）:

```bash
npm run dev
```

## 個人環境向け `.ehpk` ビルド（xangi / Muse の URL を whitelist へ追加）

Even Hub の仕様上、WebView から接続する xangi / Muse のオリジンは `app.json` の `network.whitelist` に含まれている必要があります。元の `app.json` を汚さずに組み込むには `pack:configured` を使用します。

```bash
XANGI_CHAT_URL="https://<your-host>/eveng2/v1/chat/completions" \
MUSE_CHAT_URL="https://<your-muse-endpoint>/v1/chat/completions" \
npm run pack:configured -- --output /tmp/g2-map-nav-kei.ehpk
```

`XANGI_TOKEN` / `MUSE_TOKEN` / `GROQ_API_KEY` / `GOOGLE_MAPS_API_KEY` も環境変数で初期値埋め込み可能ですが、生成した `.ehpk` は秘密情報を含むものとして管理し、Git へコミットしないでください。
