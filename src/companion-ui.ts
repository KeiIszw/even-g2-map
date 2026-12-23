/**
 * スマホ Companion 画面（Even App WebView / ブラウザ単体プレビュー）の UI 構築・更新モジュール。
 *
 * 3 タブ構成（ナビ / トーク / 設定）を描画し、ユーザー操作をコールバック経由で
 * `src/main.ts` のアプリコントローラへ通知する。
 *
 * ナビタブの HUD プレビューは G2 実機（576×288）と同じ 2:1 の黒枠に、実機座標の比率で
 * 各領域を配置する。設定タブの各カードには、API 未設定時に実際に使われる既定動作を表示する。
 *
 * 追加機能:
 * - トークタブの「文字起こし確認カード」: 認識結果を編集して「送信する / 破棄する」を選ぶ。
 * - ナビタブの「高速/有料」チップと「ルート候補（文字一覧）」カード: 候補ルートを文字で
 *   一覧し、タップで即切替する（G2 のルート一覧画面と同じ文字列を使う）。
 *
 * 設定タブの入力は変更のたびに自動保存（テキストは 300ms デバウンス）し、保存ボタン押し忘れや
 * 他ボタン操作による入力消失を防ぐ。
 *
 * 副作用: 指定ルート要素配下の DOM 構築とイベントリスナー登録を行う。
 */
import { backendLabel, isBackendConfigured } from './config.ts'
import type { CompassState } from './compass.ts'
import { distanceMeters, formatDistance } from './geo.ts'
import { formatRouteOptionLabel, MAP_HUD_LAYOUT, roadOptionLabel, type MapHudTexts } from './g2-ui.ts'
import { resolveEffectiveMapProvider } from './maps.ts'
import { PhoneMapController } from './phone-map.ts'
import { effectiveSttLabel, resolveEffectiveSttProvider, type EffectiveSttProvider } from './stt.ts'
import type {
  AppConfig,
  BackendPreset,
  ChatMessage,
  GeoFix,
  LatLng,
  MapProvider,
  NavIntent,
  PlaceResult,
  RoutePlan,
  SttProvider,
  TravelMode,
} from './types.ts'
import { APP_BUILD_LABEL } from './version.ts'

export type CompanionTab = 'nav' | 'talk' | 'settings'

/** 「貼り付け」ボタンに結果を表示しておく時間（ミリ秒）。 */
const PASTE_FEEDBACK_MS = 2_500

/** 検索結果を表示してからスクロールするまでの待ち時間（ミリ秒）。キーボードが閉じる時間に合わせる。 */
const CANDIDATE_SCROLL_DELAY_MS = 400

/** Companion UI からアプリコントローラへ渡す操作ハンドラ群。 */
export interface CompanionHandlers {
  onSearchPlaces: (query: string) => Promise<void>
  onSelectDestination: (place: PlaceResult) => Promise<void>
  /** スマホ地図の長押し地点を目的地としてルート案内を開始する。 */
  onPickDestinationOnMap: (coord: LatLng) => Promise<void>
  onChangeTravelMode: (mode: TravelMode) => Promise<void>
  onChangeMapProvider: (provider: MapProvider) => Promise<void>
  onToggleOrientation: () => void
  onChangeZoom: (delta: number) => void
  onStopNavigation: () => void
  onToggleSimulation: () => void
  onOpenTalkOnG2: () => void
  onBackToMapOnG2: () => void
  onSendTalkText: (text: string) => Promise<void>
  /** 文字起こし確認カードの「送信する」。引数はスマホ側で編集された最終テキスト。 */
  onConfirmTranscript: (text: string) => Promise<void>
  /** 文字起こし確認カードの「破棄する」。 */
  onDiscardTranscript: () => void
  /** 高速道路の回避あり/なしを切り替える。 */
  onToggleAvoidHighways: () => Promise<void>
  /** 有料道路の回避あり/なしを切り替える。 */
  onToggleAvoidTolls: () => Promise<void>
  /** 候補ルート一覧から index のルートを選択する。 */
  onSelectRoute: (index: number) => void
  onToggleVoiceRecording: () => Promise<void>
  onApplyNavIntent: (intent: NavIntent) => Promise<void>
  onClearChat: () => void
  /**
   * 設定を保存して即反映する。`silent` は自動保存（ステータス文言を出さない）を表す。
   */
  onSaveConfig: (next: AppConfig, options?: { silent?: boolean }) => Promise<void>
  /** 電子コンパスの許可取得・開始（iOS はボタン押下内で呼ぶ必要がある）。 */
  onEnableCompass: () => Promise<void>
}

/** UI へ反映する現在状態スナップショット。 */
export interface CompanionViewState {
  statusLevel: 'ok' | 'busy' | 'err'
  statusText: string
  bannerText: string
  config: AppConfig
  hudTexts: MapHudTexts
  /** 現在地（スマホ地図の現在地マーカー用）。 */
  fix: GeoFix
  /** 実 GPS 座標を 1 回以上受信済みか（初回受信時にスマホ地図を自動センタリングする）。 */
  hasRealGpsFix: boolean
  candidates: PlaceResult[]
  route: RoutePlan | null
  /** 取得済みの全候補ルート（先頭が推奨）。 */
  routeCandidates: readonly RoutePlan[]
  /** `routeCandidates` のうち選択中の index。 */
  selectedRouteIndex: number
  /** 確認待ちの文字起こし結果。空文字なら確認カードを隠す。 */
  pendingTranscript: string
  chatHistory: ChatMessage[]
  isRecording: boolean
  isSimulating: boolean
  g2Connected: boolean
  /** ブラウザ音声認識（Web Speech API）が使えるか。 */
  browserSpeechSupported: boolean
  /** 電子コンパスの状態。徒歩かつ `needs-permission` のときだけ許可ボタンを出す。 */
  compassState: CompassState
}

/** Companion UI の操作参照ハンドル。 */
export interface CompanionUiHandle {
  previewCanvas: HTMLCanvasElement
  setActiveTab: (tab: CompanionTab) => void
  syncState: (state: CompanionViewState) => void
  syncSettingsForm: (config: AppConfig) => void
}

/**
 * Companion UI を DOM にマウントし、状態同期用のハンドルを返す。
 *
 * @param root マウント先要素（通常 `#app`）
 * @param initialConfig 初期設定値
 * @param handlers ユーザー操作コールバック
 * @returns UI 更新ハンドル
 */
export function mountCompanionUi(
  root: HTMLElement,
  initialConfig: AppConfig,
  handlers: CompanionHandlers,
): CompanionUiHandle {
  root.innerHTML = `
    <div class="app-shell">
      <div class="topbar">
        <h1>${APP_BUILD_LABEL}</h1>
        <span id="status-pill" class="status-pill">起動中</span>
      </div>
      <div id="banner" class="banner" style="display:none;"></div>

      <div class="tabs">
        <button type="button" class="tab-btn active" data-tab="nav">ナビ / 地図</button>
        <button type="button" class="tab-btn" data-tab="talk">トーク (AI)</button>
        <button type="button" class="tab-btn" data-tab="settings">設定</button>
      </div>

      <!-- ナビ / 地図タブ -->
      <section id="panel-nav" class="panel active">
        <div class="card map-card">
          <div class="card-title">地図</div>
          <p class="hint">地図を長押しすると、その地点を目的地に設定します</p>
          <div id="phone-map" class="phone-map"></div>
          <div class="row-wrap" style="margin-top:8px;">
            <button type="button" id="btn-recenter">現在地へ</button>
          </div>
        </div>

        <details open class="hud-details">
        <summary>G2 HUD プレビュー</summary>
        <div class="hud-preview" aria-label="G2 HUD プレビュー（576×288）">
          <div id="hud-turn" class="hud-zone hud-turn" style="${hudZoneStyle(MAP_HUD_LAYOUT.turn)}"></div>
          <div id="hud-status" class="hud-zone hud-status" style="${hudZoneStyle(MAP_HUD_LAYOUT.status)}"></div>
          <div id="hud-destination" class="hud-zone hud-footer" style="${hudZoneStyle(MAP_HUD_LAYOUT.destination)}"></div>
          <div id="hud-footer" class="hud-zone hud-footer" style="${hudZoneStyle(MAP_HUD_LAYOUT.footer)}"></div>
          <canvas id="map-preview" class="hud-zone hud-map" width="160" height="124" style="${hudZoneStyle(MAP_HUD_LAYOUT.map)}"></canvas>
        </div>
        </details>

        <div class="card">
          <div class="card-title">目的地を検索</div>
          <form id="search-form" class="row">
            <input id="search-input" type="text" placeholder="駅名・施設名・住所（例: 東京駅）" />
            <button type="submit" class="primary">検索</button>
          </form>
          <div id="candidate-list" class="candidate-list"></div>
          <div id="route-notice" class="notice-box" style="display:none;"></div>
        </div>

        <div id="route-list-card" class="card" style="display:none;">
          <div class="card-title">ルート候補（文字一覧）</div>
          <p class="hint">タップでそのルートに切り替えます（G2 のルート一覧と連動）</p>
          <div id="route-list" class="candidate-list"></div>
        </div>

        <div class="card">
          <div class="card-title">移動手段・地図コントロール</div>
          <div class="mode-grid">
            <button type="button" data-mode="walking">徒歩</button>
            <button type="button" data-mode="driving">車</button>
            <button type="button" data-mode="cycling">自転車</button>
            <button type="button" data-mode="transit">公共交通</button>
          </div>
          <div class="row-wrap" style="margin-top:8px;">
            <button type="button" id="btn-toggle-highway" title="車ルートで高速道路を使うか">高速: 使う</button>
            <button type="button" id="btn-toggle-toll" title="車ルートで有料道路を使うか">有料: 使う</button>
          </div>
          <p id="road-option-hint" class="hint" style="display:none;">高速・有料の指定は車モードのルートにのみ反映されます。</p>
          <div class="row-wrap" style="margin-top:8px;">
            <button type="button" id="btn-provider-osm">OSM (既定)</button>
            <button type="button" id="btn-provider-google">Google Maps</button>
            <button type="button" id="btn-orientation">向き切替</button>
            <button type="button" id="btn-zoom-in">ズーム +</button>
            <button type="button" id="btn-zoom-out">ズーム -</button>
            <button type="button" id="btn-enable-compass" style="display:none;">コンパス許可</button>
            <button type="button" id="btn-sim">走行デモ</button>
            <button type="button" id="btn-open-talk">G2トーク画面</button>
            <button type="button" id="btn-stop-nav" class="danger">案内終了</button>
          </div>
        </div>
      </section>

      <!-- トークタブ -->
      <section id="panel-talk" class="panel">
        <div class="card">
          <div class="row" style="justify-content:space-between; margin-bottom:8px;">
            <div class="card-title" style="margin:0;">AIトーク & 音声目的地設定 (<span id="talk-backend-label"></span>)</div>
            <div class="row">
              <button type="button" id="btn-talk-to-map">G2地図へ</button>
              <button type="button" id="btn-clear-chat">クリア</button>
            </div>
          </div>
          <div id="transcript-confirm-card" class="notice-box" style="display:none;">
            <div class="card-title" style="margin-bottom:6px;">認識結果の確認</div>
            <textarea id="pending-transcript-input" rows="3" style="width:100%;" aria-label="認識結果（編集できます）"></textarea>
            <div class="row-wrap" style="margin-top:8px;">
              <button type="button" id="btn-transcript-send" class="primary">送信する</button>
              <button type="button" id="btn-transcript-discard" class="danger">破棄する</button>
            </div>
          </div>
          <div id="chat-log" class="chat-log"></div>
          <form id="talk-form" class="row">
            <input id="talk-input" type="text" placeholder="例: 新宿駅まで電車で行きたい / 近くの美味しいカフェは？" />
            <button type="submit" class="primary">送信</button>
          </form>
          <div class="row-wrap" style="margin-top:8px;">
            <button type="button" id="btn-voice-rec" class="primary">音声録音を開始</button>
          </div>
          <p class="hint">G2 実機操作: ↕ スクロール ／ ○ タップ（送信） ／ ◎ ダブルタップ（破棄・戻る） ／ ○━ 長押し（音声）</p>
        </div>
      </section>

      <!-- 設定タブ -->
      <section id="panel-settings" class="panel">
        <form id="settings-form" novalidate>
          <div class="row" style="justify-content:space-between; margin-bottom:8px;">
            <button type="submit" id="btn-save-settings" class="primary">設定を保存</button>
            <span id="settings-save-feedback" class="hint" role="status" aria-live="polite"></span>
          </div>
          <p class="hint">入力内容は変更すると自動で保存・反映されます。</p>
          <div class="card">
            <div class="card-title">AI バックエンド設定 (xangi / Muse / カスタム)</div>
            <p id="effective-backend" class="effective-badge"></p>
            <div class="field">
              <label for="cfg-active-backend">使用するバックエンド</label>
              <select id="cfg-active-backend">
                <option value="xangi">xangi (Even G2 Bridge /v1/chat/completions)</option>
                <option value="muse">Muse (OpenAI互換エンドポイント)</option>
                <option value="custom">カスタム (OpenAI互換 / Groq LLM 等)</option>
              </select>
            </div>

            <div class="field">
              <label for="cfg-backend-url">チャット Endpoint URL</label>
              <input id="cfg-backend-url" type="text" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="https://.../v1/chat/completions" />
              <p class="hint" id="cfg-backend-hint"></p>
            </div>

            <div class="field">
              <label for="cfg-backend-key">Bearer Token / API Key</label>
              <input id="cfg-backend-key" type="password" placeholder="トークンまたは API キー" autocomplete="off" />
            </div>

            <div class="field">
              <label for="cfg-backend-model">Model 名（任意）</label>
              <input id="cfg-backend-model" type="text" placeholder="例: xangi / muse / llama-3.3-70b-versatile" />
            </div>

            <label class="checkbox-row">
              <input id="cfg-backend-inline" type="checkbox" />
              <span>最終 user メッセージへナビ文脈を同梱（xangi-even-g2 bridge 向け）</span>
            </label>

            <label class="checkbox-row">
              <input id="cfg-auto-nav" type="checkbox" />
              <span>トークで目的地が設定されたら自動でナビ画面へ移行</span>
            </label>
          </div>

          <div class="card">
            <div class="card-title">音声認識 (STT) 設定</div>
            <p id="effective-stt" class="effective-badge"></p>
            <div class="field">
              <label for="cfg-stt-provider">STT プロバイダ</label>
              <select id="cfg-stt-provider">
                <option value="auto">自動 (既定: Groq → Bridge → ブラウザ音声認識)</option>
                <option value="groq">Groq Whisper API (推奨)</option>
                <option value="bridge">xangi-even-g2 Bridge (/stt)</option>
                <option value="browser">ブラウザ音声認識 (APIキー不要)</option>
              </select>
            </div>

            <div id="stt-groq-group">
              <div class="field">
                <label for="cfg-groq-key">Groq API Key</label>
                <input id="cfg-groq-key" type="password" placeholder="gsk_..." autocomplete="off" />
              </div>
              <div class="field">
                <label for="cfg-groq-model">Groq Whisper モデル</label>
                <select id="cfg-groq-model">
                  <option value="whisper-large-v3-turbo">whisper-large-v3-turbo (高速・推奨)</option>
                  <option value="whisper-large-v3">whisper-large-v3 (高精度)</option>
                </select>
              </div>
            </div>

            <div id="stt-bridge-group" style="display:none;">
              <div class="field">
                <label for="cfg-bridge-stt-url">Bridge STT URL</label>
                <input id="cfg-bridge-stt-url" type="text" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="http://100.x.y.z:18888/api/devices/xangi-even-g2/stt" />
              </div>
              <div class="field">
                <label for="cfg-bridge-stt-token">Bridge Token</label>
                <input id="cfg-bridge-stt-token" type="password" autocomplete="off" />
              </div>
            </div>

            <div class="field">
              <label for="cfg-mic-source">音声入力マイク</label>
              <select id="cfg-mic-source">
                <option value="glasses">Even G2 マイク (既定)</option>
                <option value="phone">スマホマイク</option>
              </select>
            </div>
          </div>

          <div class="card">
            <div class="card-title">地図 API 設定</div>
            <p id="effective-map" class="effective-badge"></p>
            <div class="field">
              <label for="cfg-map-provider">地図・ルートプロバイダ</label>
              <select id="cfg-map-provider">
                <option value="osm">OpenStreetMap (デフォルト・APIキー不要)</option>
                <option value="google">Google Maps (車・徒歩・自転車・公共交通対応)</option>
              </select>
            </div>

            <div class="field">
              <label for="cfg-google-key">Google Maps API Key（Google 選択時に使用）</label>
              <input id="cfg-google-key" type="password" placeholder="AIza..." autocomplete="off" />
              <p class="hint">Google Cloud で Routes API と Places API (New) を有効にしてください。</p>
            </div>

            <label class="checkbox-row">
              <input id="cfg-avoid-highways" type="checkbox" />
              <span>高速道路を使わない（車ルート）</span>
            </label>
            <label class="checkbox-row">
              <input id="cfg-avoid-tolls" type="checkbox" />
              <span>有料道路を使わない（車ルート）</span>
            </label>
            <label class="checkbox-row">
              <input id="cfg-show-destination" type="checkbox" />
              <span>G2 の地図画面に目的地名を表示</span>
            </label>

            <label class="checkbox-row">
              <input id="cfg-google-static" type="checkbox" />
              <span>背景道路タイルにも Google Static Maps を使用（OFF なら無料 OSM ダークタイルで節約）</span>
            </label>
          </div>

          <button type="submit" class="primary" style="width:100%; padding:11px;">設定を保存</button>
        </form>
      </section>
    </div>
  `

  const q = <T extends HTMLElement>(sel: string): T => {
    const el = root.querySelector<T>(sel)
    if (!el) throw new Error(`Missing UI element: ${sel}`)
    return el
  }

  const previewCanvas = q<HTMLCanvasElement>('#map-preview')
  const statusPill = q<HTMLSpanElement>('#status-pill')
  const bannerEl = q<HTMLDivElement>('#banner')
  const hudStatus = q<HTMLDivElement>('#hud-status')
  const effectiveBackendEl = q<HTMLParagraphElement>('#effective-backend')
  const effectiveSttEl = q<HTMLParagraphElement>('#effective-stt')
  const effectiveMapEl = q<HTMLParagraphElement>('#effective-map')
  const hudTurn = q<HTMLDivElement>('#hud-turn')
  const hudFooter = q<HTMLDivElement>('#hud-footer')
  const hudDestination = q<HTMLDivElement>('#hud-destination')
  const searchForm = q<HTMLFormElement>('#search-form')
  const searchInput = q<HTMLInputElement>('#search-input')
  const candidateList = q<HTMLDivElement>('#candidate-list')
  const routeNotice = q<HTMLDivElement>('#route-notice')
  const talkBackendLabel = q<HTMLSpanElement>('#talk-backend-label')
  const chatLog = q<HTMLDivElement>('#chat-log')
  const talkForm = q<HTMLFormElement>('#talk-form')
  const talkInput = q<HTMLInputElement>('#talk-input')
  const voiceRecBtn = q<HTMLButtonElement>('#btn-voice-rec')
  const simBtn = q<HTMLButtonElement>('#btn-sim')
  const btnOsm = q<HTMLButtonElement>('#btn-provider-osm')
  const btnGoogle = q<HTMLButtonElement>('#btn-provider-google')
  const compassBtn = q<HTMLButtonElement>('#btn-enable-compass')
  const btnToggleHighway = q<HTMLButtonElement>('#btn-toggle-highway')
  const btnToggleToll = q<HTMLButtonElement>('#btn-toggle-toll')
  const roadOptionHint = q<HTMLParagraphElement>('#road-option-hint')
  const routeListCard = q<HTMLDivElement>('#route-list-card')
  const routeListEl = q<HTMLDivElement>('#route-list')
  const transcriptCard = q<HTMLDivElement>('#transcript-confirm-card')
  const pendingTranscriptInput = q<HTMLTextAreaElement>('#pending-transcript-input')
  /** 確認カードの textarea へ最後に反映した認識結果（編集中の入力を上書きしない判定に使う）。 */
  let lastSyncedPendingTranscript = ''
  const saveFeedbackEl = q<HTMLSpanElement>('#settings-save-feedback')
  /** 一覧へ描画済みの検索結果（同じ結果なら DOM を作り直さない判定に使う）。 */
  let renderedCandidates: PlaceResult[] | null = null
  /** 直近の電子コンパス状態（徒歩ボタン押下時に許可要求するか判断する）。 */
  let latestCompassState: CompassState = 'idle'

  // 設定フォーム要素
  const settingsForm = q<HTMLFormElement>('#settings-form')
  const cfgActiveBackend = q<HTMLSelectElement>('#cfg-active-backend')
  const cfgBackendUrl = q<HTMLInputElement>('#cfg-backend-url')
  const cfgBackendHint = q<HTMLParagraphElement>('#cfg-backend-hint')
  const cfgBackendKey = q<HTMLInputElement>('#cfg-backend-key')
  const cfgBackendModel = q<HTMLInputElement>('#cfg-backend-model')
  const cfgBackendInline = q<HTMLInputElement>('#cfg-backend-inline')
  const cfgAutoNav = q<HTMLInputElement>('#cfg-auto-nav')
  const cfgSttProvider = q<HTMLSelectElement>('#cfg-stt-provider')
  const sttGroqGroup = q<HTMLDivElement>('#stt-groq-group')
  const sttBridgeGroup = q<HTMLDivElement>('#stt-bridge-group')
  const cfgGroqKey = q<HTMLInputElement>('#cfg-groq-key')
  const cfgGroqModel = q<HTMLSelectElement>('#cfg-groq-model')
  const cfgBridgeSttUrl = q<HTMLInputElement>('#cfg-bridge-stt-url')
  const cfgBridgeSttToken = q<HTMLInputElement>('#cfg-bridge-stt-token')
  const cfgMicSource = q<HTMLSelectElement>('#cfg-mic-source')
  const cfgMapProvider = q<HTMLSelectElement>('#cfg-map-provider')
  const cfgGoogleKey = q<HTMLInputElement>('#cfg-google-key')
  const cfgGoogleStatic = q<HTMLInputElement>('#cfg-google-static')
  const cfgAvoidHighways = q<HTMLInputElement>('#cfg-avoid-highways')
  const cfgAvoidTolls = q<HTMLInputElement>('#cfg-avoid-tolls')
  const cfgShowDestination = q<HTMLInputElement>('#cfg-show-destination')

  // 設定フォーム編集中のドラフト（バックエンド切替時に各プロファイルの入力内容を保持するため）
  let draftConfig: AppConfig = structuredClone(initialConfig)
  /** 最後に main から受け取った保存済み設定（フォーム外の項目を保つ土台）。 */
  let latestConfig: AppConfig = initialConfig
  let editingPreset: BackendPreset = draftConfig.activeBackend

  // スマホ用インタラクティブ地図（長押しで目的地設定）
  const phoneMap = new PhoneMapController(q<HTMLDivElement>('#phone-map'), {
    onLongPressLocation: (coord) => void handlers.onPickDestinationOnMap(coord),
  })
  q<HTMLButtonElement>('#btn-recenter').addEventListener('click', () => phoneMap.recenter())

  const setActiveTab = (tab: CompanionTab) => {
    root.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab)
    })
    root.querySelectorAll<HTMLElement>('.panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tab}`)
    })
    // 非表示中は Leaflet がサイズ 0 で初期化されタイルが欠けるため、表示切替後に再計測する
    if (tab === 'nav') window.setTimeout(() => phoneMap.invalidateSize(), 0)
  }

  root.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as CompanionTab
      if (tab) setActiveTab(tab)
    })
  })

  // ---- ナビタブ配線 ---------------------------------------------------------
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const query = searchInput.value.trim()
    if (!query) return
    // キーボードを閉じ、下に出る検索結果が隠れないようにする
    searchInput.blur()
    void handlers.onSearchPlaces(query)
  })

  root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as TravelMode
      if (!mode) return
      // iOS の許可ダイアログはタップと同一イベント内で要求する必要がある（失敗しても切替は続行）
      if (mode === 'walking' && latestCompassState === 'needs-permission') {
        void handlers.onEnableCompass().catch(() => undefined)
      }
      void handlers.onChangeTravelMode(mode)
    })
  })

  compassBtn.addEventListener('click', () => void handlers.onEnableCompass())
  btnOsm.addEventListener('click', () => void handlers.onChangeMapProvider('osm'))
  btnGoogle.addEventListener('click', () => void handlers.onChangeMapProvider('google'))
  q('#btn-orientation').addEventListener('click', () => handlers.onToggleOrientation())
  q('#btn-zoom-in').addEventListener('click', () => handlers.onChangeZoom(1))
  q('#btn-zoom-out').addEventListener('click', () => handlers.onChangeZoom(-1))
  simBtn.addEventListener('click', () => handlers.onToggleSimulation())
  q('#btn-open-talk').addEventListener('click', () => {
    handlers.onOpenTalkOnG2()
    setActiveTab('talk')
  })
  q('#btn-stop-nav').addEventListener('click', () => handlers.onStopNavigation())
  btnToggleHighway.addEventListener('click', () => void handlers.onToggleAvoidHighways())
  btnToggleToll.addEventListener('click', () => void handlers.onToggleAvoidTolls())

  // ---- トークタブ配線 -------------------------------------------------------
  talkForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const text = talkInput.value.trim()
    if (!text) return
    talkInput.value = ''
    void handlers.onSendTalkText(text)
  })
  q('#btn-transcript-send').addEventListener('click', () => {
    void handlers.onConfirmTranscript(pendingTranscriptInput.value)
  })
  q('#btn-transcript-discard').addEventListener('click', () => handlers.onDiscardTranscript())
  voiceRecBtn.addEventListener('click', () => void handlers.onToggleVoiceRecording())
  q('#btn-talk-to-map').addEventListener('click', () => {
    handlers.onBackToMapOnG2()
    setActiveTab('nav')
  })
  q('#btn-clear-chat').addEventListener('click', () => handlers.onClearChat())

  // ---- 設定タブ配線 ---------------------------------------------------------
  const stashCurrentBackendInputs = () => {
    draftConfig.backends[editingPreset] = {
      endpointUrl: cfgBackendUrl.value.trim(),
      apiKey: cfgBackendKey.value.trim(),
      model: cfgBackendModel.value.trim(),
      inlineSystemContext: cfgBackendInline.checked,
    }
  }

  const populateBackendInputs = (preset: BackendPreset, focused: Element | null = null) => {
    editingPreset = preset
    const p = draftConfig.backends[preset]
    if (focused !== cfgBackendUrl) cfgBackendUrl.value = p.endpointUrl
    if (focused !== cfgBackendKey) cfgBackendKey.value = p.apiKey
    if (focused !== cfgBackendModel) cfgBackendModel.value = p.model
    cfgBackendInline.checked = p.inlineSystemContext
    if (preset === 'xangi') {
      cfgBackendHint.textContent =
        '例: https://<Tailscaleホスト>/eveng2/v1/chat/completions または http://<TailscaleIP>:18888/api/devices/xangi-even-g2'
    } else if (preset === 'muse') {
      cfgBackendHint.textContent =
        'Muse の OpenAI 互換エンドポイント（/v1/chat/completions）または Muse Relay の URL を入力してください。'
    } else {
      cfgBackendHint.textContent =
        'Groq LLM（既定 URL）や任意の OpenAI 互換 API エンドポイントを設定できます。'
    }
  }

  const syncSttVisibility = (provider: SttProvider) => {
    // auto では Groq キーと Bridge URL の両方を入力できるよう、両グループを出す
    sttGroqGroup.style.display = provider === 'groq' || provider === 'auto' ? 'block' : 'none'
    sttBridgeGroup.style.display = provider === 'bridge' || provider === 'auto' ? 'block' : 'none'
  }

  /** 現在の入力欄の内容から保存対象の設定を組み立てる。 */
  const collectSettings = (): AppConfig => {
    stashCurrentBackendInputs()
    // フォーム外の項目（移動手段・向き・ズーム）は他操作で変わるため、常に最新の保存済み設定を土台にする
    return {
      ...latestConfig,
      backends: draftConfig.backends,
      activeBackend: cfgActiveBackend.value as BackendPreset,
      autoStartNavigationFromTalk: cfgAutoNav.checked,
      sttProvider: cfgSttProvider.value as SttProvider,
      groqApiKey: cfgGroqKey.value.trim(),
      groqSttModel: cfgGroqModel.value,
      bridgeSttUrl: cfgBridgeSttUrl.value.trim(),
      bridgeSttToken: cfgBridgeSttToken.value.trim(),
      micSource: cfgMicSource.value as 'glasses' | 'phone',
      mapProvider: cfgMapProvider.value as MapProvider,
      googleMapsApiKey: cfgGoogleKey.value.trim(),
      useGoogleStaticMapTiles: cfgGoogleStatic.checked,
      avoidHighways: cfgAvoidHighways.checked,
      avoidTolls: cfgAvoidTolls.checked,
      showDestinationName: cfgShowDestination.checked,
    }
  }

  /** 自動保存のデバウンスタイマー（保留中は syncSettingsForm が入力欄を上書きしない）。 */
  let autosaveTimer: number | null = null
  /** テキスト入力の自動保存待ち時間（ミリ秒）。1 文字ごとの保存・再描画を避けつつ即反映に近づける値。 */
  const AUTOSAVE_DEBOUNCE_MS = 300

  const formatClock = (): string => new Date().toLocaleTimeString('ja-JP', { hour12: false })

  /** 保存を実行する。explicit のときは「保存しました」を、自動のときは「自動保存」を表示する。 */
  const saveSettingsNow = async (explicit: boolean) => {
    if (autosaveTimer !== null) {
      window.clearTimeout(autosaveTimer)
      autosaveTimer = null
    }
    const next = collectSettings()
    try {
      await handlers.onSaveConfig(next, { silent: !explicit })
      saveFeedbackEl.textContent = explicit
        ? `保存しました（${formatClock()}）`
        : `自動保存しました（${formatClock()}）`
    } catch (error) {
      console.warn('設定の保存に失敗しました', error)
      saveFeedbackEl.textContent = '保存に失敗しました'
    }
  }

  const scheduleAutosave = () => {
    if (autosaveTimer !== null) window.clearTimeout(autosaveTimer)
    autosaveTimer = window.setTimeout(() => {
      autosaveTimer = null
      void saveSettingsNow(false)
    }, AUTOSAVE_DEBOUNCE_MS)
  }

  cfgActiveBackend.addEventListener('change', () => {
    stashCurrentBackendInputs()
    const nextPreset = cfgActiveBackend.value as BackendPreset
    draftConfig.activeBackend = nextPreset
    populateBackendInputs(nextPreset)
    void saveSettingsNow(false)
  })

  cfgSttProvider.addEventListener('change', () => {
    syncSttVisibility(cfgSttProvider.value as SttProvider)
  })

  // API キー・トークン欄に「貼り付け」ボタンを付ける。キーボードを開かずに入力できる
  settingsForm.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => {
    const row = document.createElement('div')
    row.className = 'row'
    const pasteBtn = document.createElement('button')
    pasteBtn.type = 'button'
    pasteBtn.textContent = '貼り付け'
    input.replaceWith(row)
    row.append(input, pasteBtn)

    pasteBtn.addEventListener('click', async () => {
      try {
        const text = (await navigator.clipboard.readText()).trim()
        if (!text) {
          pasteBtn.textContent = 'コピーなし'
        } else {
          input.value = text
          pasteBtn.textContent = '貼り付け済'
          await saveSettingsNow(false)
        }
      } catch {
        // アプリ内 WebView がクリップボードの読み取りを許可しない場合は、手動の貼り付けへ誘導する
        pasteBtn.textContent = '欄を長押し'
        input.focus()
      }
      window.setTimeout(() => {
        pasteBtn.textContent = '貼り付け'
      }, PASTE_FEEDBACK_MS)
    })
  })

  // 全入力欄の変更を自動保存へ配線する（select / checkbox は即時、テキスト系は入力中デバウンス）
  settingsForm
    .querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')
    .forEach((el) => {
      if (el === cfgActiveBackend) return
      el.addEventListener('change', () => void saveSettingsNow(false))
      const isTextual = el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'password')
      if (isTextual) el.addEventListener('input', scheduleAutosave)
    })

  /**
   * 保存済み設定を入力欄へ反映する。
   *
   * why: 徒歩/車ボタンなど他操作からも呼ばれるため、編集中の入力を旧値で消さないよう
   * 自動保存が保留中の間と、フォーカス中の入力欄は上書きしない。
   */
  const syncSettingsForm = (config: AppConfig) => {
    latestConfig = config
    const focused = document.activeElement
    // 自動保存待ちの間は、入力途中のテキストを旧値で消さない
    const textLocked = autosaveTimer !== null
    const setValue = (el: HTMLInputElement | HTMLSelectElement, value: string, isText = false) => {
      if (el === focused || (isText && textLocked)) return
      el.value = value
    }
    if (!textLocked) draftConfig = structuredClone(config)
    else draftConfig = { ...structuredClone(config), backends: draftConfig.backends }
    setValue(cfgActiveBackend, config.activeBackend)
    if (!textLocked) populateBackendInputs(config.activeBackend, focused)
    cfgAutoNav.checked = config.autoStartNavigationFromTalk
    setValue(cfgSttProvider, config.sttProvider)
    syncSttVisibility(config.sttProvider)
    setValue(cfgGroqKey, config.groqApiKey, true)
    setValue(cfgGroqModel, config.groqSttModel)
    setValue(cfgBridgeSttUrl, config.bridgeSttUrl, true)
    setValue(cfgBridgeSttToken, config.bridgeSttToken, true)
    setValue(cfgMicSource, config.micSource)
    setValue(cfgMapProvider, config.mapProvider)
    setValue(cfgGoogleKey, config.googleMapsApiKey, true)
    cfgGoogleStatic.checked = config.useGoogleStaticMapTiles
    cfgAvoidHighways.checked = config.avoidHighways
    cfgAvoidTolls.checked = config.avoidTolls
    cfgShowDestination.checked = config.showDestinationName
  }

  // 明示的な保存ボタン: デバウンスをフラッシュして即保存する
  settingsForm.addEventListener('submit', (e) => {
    e.preventDefault()
    void saveSettingsNow(true)
  })

  syncSettingsForm(initialConfig)

  /**
   * 検索結果の一覧を描画し、見える位置までスクロールする。
   *
   * @param places 検索結果（空なら一覧を消す）
   * @param origin 距離表示の起点となる現在地。GPS 未取得なら null
   */
  const renderCandidateList = (places: readonly PlaceResult[], origin: LatLng | null) => {
    candidateList.innerHTML = ''
    if (places.length === 0) return

    const heading = document.createElement('div')
    heading.className = 'card-title'
    heading.textContent = `検索結果 ${places.length}件（タップで案内開始）`
    candidateList.appendChild(heading)

    for (const place of places) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'candidate-item'
      const title = document.createElement('span')
      title.textContent = place.name
      const sub = document.createElement('span')
      sub.className = 'candidate-sub'
      const where =
        place.address || `${place.location.lat.toFixed(4)}, ${place.location.lng.toFixed(4)}`
      const distance = origin ? `${formatDistance(distanceMeters(origin, place.location))}・` : ''
      sub.textContent = `${distance}${where}`
      btn.append(title, sub)
      btn.addEventListener('click', () => void handlers.onSelectDestination(place))
      candidateList.appendChild(btn)
    }

    // キーボードが閉じて表示領域が戻ってから動かす（閉じる途中だと位置の計算がずれる）
    window.setTimeout(
      () => candidateList.scrollIntoView?.({ block: 'center', behavior: 'smooth' }),
      CANDIDATE_SCROLL_DELAY_MS,
    )
  }

  // ---- 状態反映 -------------------------------------------------------------
  const syncState = (state: CompanionViewState) => {
    latestConfig = state.config
    statusPill.textContent = state.statusText
    statusPill.className = `status-pill ${state.statusLevel}`

    if (state.bannerText) {
      bannerEl.textContent = state.bannerText
      bannerEl.style.display = 'block'
    } else {
      bannerEl.style.display = 'none'
    }

    phoneMap.sync({ fix: state.fix, hasRealGpsFix: state.hasRealGpsFix, route: state.route })
    hudStatus.textContent = state.hudTexts.status
    hudTurn.textContent = state.hudTexts.turn
    hudFooter.textContent = state.hudTexts.footer
    hudDestination.textContent = state.hudTexts.destination ?? ''

    root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.classList.toggle('active-chip', btn.dataset.mode === state.config.travelMode)
    })

    btnOsm.classList.toggle('active-chip', state.config.mapProvider === 'osm')
    btnGoogle.classList.toggle('active-chip', state.config.mapProvider === 'google')
    simBtn.textContent = state.isSimulating ? 'デモ停止' : '走行デモ'
    simBtn.disabled = !state.route
    latestCompassState = state.compassState
    compassBtn.style.display =
      state.config.travelMode === 'walking' && state.compassState === 'needs-permission'
        ? ''
        : 'none'

    // 高速/有料チップ: 他のチップと同じく「使う」を緑、「使わない」を取り消し線付きの暗色で示す
    const { avoidHighways, avoidTolls } = state.config
    btnToggleHighway.textContent = roadOptionLabel('高速', avoidHighways)
    btnToggleToll.textContent = roadOptionLabel('有料', avoidTolls)
    for (const [btn, isAvoided] of [
      [btnToggleHighway, avoidHighways],
      [btnToggleToll, avoidTolls],
    ] as const) {
      btn.classList.toggle('active-chip', !isAvoided)
      btn.classList.toggle('avoided-chip', isAvoided)
    }
    roadOptionHint.style.display = state.config.travelMode === 'driving' ? 'none' : 'block'

    // ルート候補の文字一覧（1 件以上あるときだけカードを出す）
    routeListEl.innerHTML = ''
    routeListCard.style.display = state.routeCandidates.length > 0 ? '' : 'none'
    state.routeCandidates.forEach((plan, index) => {
      const selected = index === state.selectedRouteIndex
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `candidate-item${selected ? ' active-chip' : ''}`
      btn.setAttribute('aria-pressed', String(selected))
      btn.textContent = formatRouteOptionLabel(plan, index, selected)
      btn.addEventListener('click', () => handlers.onSelectRoute(index))
      routeListEl.appendChild(btn)
    })

    // 文字起こし確認カード: 入力中（フォーカス中）の編集内容は新しい認識結果で上書きしない
    const hasPending = state.pendingTranscript.length > 0
    transcriptCard.style.display = hasPending ? 'block' : 'none'
    if (hasPending) {
      const isNewResult = state.pendingTranscript !== lastSyncedPendingTranscript
      if (isNewResult && document.activeElement !== pendingTranscriptInput) {
        pendingTranscriptInput.value = state.pendingTranscript
        lastSyncedPendingTranscript = state.pendingTranscript
        transcriptCard.scrollIntoView?.({ block: 'nearest' })
      }
    } else {
      lastSyncedPendingTranscript = ''
      pendingTranscriptInput.value = ''
    }

    if (state.route?.notice) {
      routeNotice.textContent = state.route.notice
      routeNotice.style.display = 'block'
    } else {
      routeNotice.style.display = 'none'
    }

    // 検索結果リスト。位置更新のたびに作り直すと、タップ中のボタンが消えて選べないことがあるため、
    // 結果が変わった時だけ作り直す
    if (state.candidates !== renderedCandidates) {
      renderedCandidates = state.candidates
      renderCandidateList(state.candidates, state.hasRealGpsFix ? state.fix : null)
    }

    // トーク画面
    talkBackendLabel.textContent = backendLabel(state.config.activeBackend)
    const sttProvider = resolveEffectiveSttProvider(state.config, state.browserSpeechSupported)
    // G2 未接続でもブラウザ音声認識が実効 STT なら、スマホ/ブラウザのマイクで音声入力できる
    const canUseVoice = state.g2Connected || sttProvider === 'browser'
    voiceRecBtn.textContent = state.isRecording
      ? sttProvider === 'browser'
        ? '聞き取りを終える'
        : '録音を停止して送信'
      : sttProvider === 'browser'
        ? '音声入力 (ブラウザ音声認識)'
        : state.g2Connected
          ? '音声録音を開始 (G2/Phone)'
          : '音声入力 (G2接続 または STT設定が必要)'
    voiceRecBtn.disabled = !canUseVoice && !state.isRecording

    // 設定カードの実効動作バッジ（未設定でも何が使われるかを示す）
    effectiveBackendEl.textContent = isBackendConfigured(state.config)
      ? `使用中: ${backendLabel(state.config.activeBackend)}`
      : 'デフォルト: ナビ専用ローカル（場所名・「〇〇まで車で」で案内。雑談は xangi / Muse 設定後）'
    effectiveSttEl.textContent = describeEffectiveStt(state.config.sttProvider, sttProvider)
    effectiveMapEl.textContent =
      resolveEffectiveMapProvider(state.config) === 'google'
        ? '使用中: Google Maps'
        : state.config.mapProvider === 'google'
          ? 'デフォルト: OpenStreetMap (無料) — Google API キー未入力のため自動フォールバック中'
          : 'デフォルト: OpenStreetMap (無料・APIキー不要)'

    chatLog.innerHTML = ''
    if (state.chatHistory.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'hint'
      empty.textContent =
        'まだ会話はありません。「東京駅まで徒歩で案内して」や「おすすめのラーメン屋は？」のように話しかけてみてください。'
      chatLog.appendChild(empty)
    } else {
      for (const msg of state.chatHistory) {
        const box = document.createElement('div')
        box.className = `chat-msg ${msg.role}`
        const role = document.createElement('div')
        role.className = 'chat-role'
        role.textContent =
          msg.role === 'user' ? 'あなた' : backendLabel(state.config.activeBackend)
        const body = document.createElement('div')
        body.textContent = msg.content
        box.append(role, body)

        if (msg.navIntent?.action === 'navigate' && msg.navIntent.destination) {
          const actionBtn = document.createElement('button')
          actionBtn.type = 'button'
          actionBtn.className = 'primary'
          actionBtn.style.marginTop = '6px'
          actionBtn.textContent = `「${msg.navIntent.destination}」へ案内開始`
          const intent = msg.navIntent
          actionBtn.addEventListener('click', () => void handlers.onApplyNavIntent(intent))
          box.appendChild(actionBtn)
        }
        chatLog.appendChild(box)
      }
      chatLog.scrollTop = chatLog.scrollHeight
    }
  }

  return {
    previewCanvas,
    setActiveTab,
    syncState,
    syncSettingsForm,
  }
}

/**
 * G2 実機座標（576×288）の領域を、プレビュー枠に対する % 指定の絶対配置スタイルへ変換する。
 * 実機と同じ比率で並べることで、中央の前方視界が空いていることを画面上で確認できる。
 */
function hudZoneStyle(rect: { x: number; y: number; width: number; height: number }): string {
  const pct = (value: number, total: number) => `${((value / total) * 100).toFixed(3)}%`
  return `left:${pct(rect.x, 576)};top:${pct(rect.y, 288)};width:${pct(rect.width, 576)};height:${pct(rect.height, 288)};`
}

/** 設定カードに出す実効 STT の説明文。auto 選択時の自動解決結果もここで明示する。 */
function describeEffectiveStt(configured: SttProvider, effective: EffectiveSttProvider): string {
  if (effective === 'none') {
    return '未設定: このブラウザは音声認識に非対応です。Groq API キーを入力してください'
  }
  if (effective === 'browser') {
    return configured === 'auto'
      ? 'デフォルト: ブラウザ音声認識（APIキー不要）'
      : '使用中: ブラウザ音声認識'
  }
  return `使用中: ${effectiveSttLabel(effective)}${configured === 'auto' ? ' (自動選択)' : ''}`
}
