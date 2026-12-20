# G2 Map Nav (`even-g2-map`)

Even Realities G2（Even Hub SDK v0.0.16）向けのマップ＆AI ナビゲーションアプリ。

## 主な機能

- **純正 Navigate 風の黒背景 HUD 地図表示**
  - 左半分 `288×288 px`（`ImageContainerProperty` 上下 2 枚 288×144 に分割＋4bit グレースケール最適化）に黒背景・道路強調のミニマップ、高輝度ルート線、次ターン強調、現在地ナビ矢印、コンパス、スケールバーを描画。
  - 右半分 `278×288 px` に次の右左折矢印・距離・道路名（公共交通機関時は路線名・乗降駅・発車時刻）・残り時間・ETA を表示。
  - 進行方向上向き（ヘディングアップ）と北上固定（ノースアップ）を切替可能。
- **地図 API（OpenStreetMap 既定 / Google Maps 切替）**
  - **デフォルト（API キー不要）**: CartoDB Dark Matter No Labels（OSM ベース黒背景道路タイル）＋ Photon / Nominatim 場所検索 ＋ OSRM（車・徒歩・自転車）。
  - **Google Maps 切替**: Google Places API (New) ＋ Google Routes API v2（車・徒歩・自転車・**公共交通機関**対応）＋ 任意で Google Static Maps ダークタイル。
- **移動手段切替**: 徒歩 / 車 / 自転車 / 公共交通機関（G2 メニュー、ダブルタップ、スマホ画面、音声のすべてから切替可能）。
- **AI トークウィンドウ & 音声目的地設定（xangi / Muse / カスタム + Groq STT）**
  - G2 長押し（またはメニュー/スマホボタン）で録音し、**Groq Whisper API**（`whisper-large-v3-turbo`）で文字起こし（オプションで `xangi-even-g2` の `/stt` も選択可）。
  - **xangi**（`xangi-even-g2` `/v1/chat/completions`）、**Muse**（OpenAI 互換エンドポイント）、または任意の OpenAI 互換 API（Groq LLM 等）へ接続。
  - 通常の雑談・相談をしながら、「新宿駅まで電車で行きたい」「車に変更」などでそのまま目的地設定・ルート案内開始が可能。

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
