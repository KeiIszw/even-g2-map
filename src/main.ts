/**
 * G2 Map Nav のメインエントリーポイント＆状態コントローラ。
 *
 * Even App WebView 上では `@evenrealities/even_hub_sdk` を初期化して G2 スマートグラスの
 * HUD（純正 Navigate 風マップ画面 / AI トークウィンドウ / ルート候補一覧画面）、マイク録音、位置情報、
 * コンテキストメニュー、ジェスチャーイベントを統合制御する。
 * PC ブラウザ単体で開いた場合は Even Bridge なしで安全にプレビュー起動する。
 *
 * 音声入力の行き先は、録音を始めた画面で決まる。
 * - マップ画面: AI バックエンドへは送らず、端末内で解釈して場所の検索結果を一覧表示する。
 * - トーク画面: 自動送信せず、「送信」か「破棄」を選ぶ確認状態を挟んでから AI へ送る。
 * ルートは複数候補を保持し、高速・有料道路の回避設定を検索へ反映する。
 *
 * 副作用: DOM 描画、位置情報購読、外部 API（地図・STT・AI）通信、G2 デバイス制御。
 */
import './styles.css'
import {
  AppLocationAccuracy,
  AudioInputSource,
  OsEventTypeList,
  waitForEvenAppBridge,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { PhoneCompassController } from './compass.ts'
import { mountCompanionUi, type CompanionUiHandle } from './companion-ui.ts'
import {
  backendLabel,
  hydrateConfigFromEvenStorage,
  isBackendConfigured,
  loadConfig,
  MAX_MAP_ZOOM,
  MIN_MAP_ZOOM,
  nextTravelMode,
  saveConfig,
  travelModeLabel,
} from './config.ts'
import { buildG2SettingsTexts, G2_SETTING_ITEMS } from './g2-settings.ts'
import {
  G2_MENU_ID,
  G2DisplayController,
  buildPlaceSelectTexts,
  GESTURE_ICONS,
  MAX_PLACE_LIST_ITEMS,
  MAX_ROUTE_LIST_ITEMS,
  MODE_SELECT_ORDER,
  resolveGestureEventType,
  resolveListSelectionIndex,
  type MapHudTexts,
  type TalkHudTexts,
} from './g2-ui.ts'
import {
  bearingDegrees,
  computeNavProgress,
  distanceMeters,
  formatDistance,
  formatDuration,
  formatEta,
  maneuverArrow,
} from './geo.ts'
import { parseDefaultNavFallback, parseDirectVoiceCommand, sendChatMessage } from './llm.ts'
import { G2MapRenderer } from './map-renderer.ts'
import {
  computeRoutes,
  mapProviderShortLabel,
  resolveEffectiveMapProvider,
  reverseGeocode,
  searchPlaces,
} from './maps.ts'
import { RerouteGate } from './reroute.ts'
import {
  effectiveSttLabel,
  isBrowserSpeechSupported,
  resolveEffectiveSttProvider,
  STT_UNAVAILABLE_MESSAGE,
  transcribePcm,
  startBrowserSpeech,
  type BrowserSpeechSession,
} from './stt.ts'
import type {
  AppConfig,
  BackendPreset,
  ChatMessage,
  GeoFix,
  LatLng,
  MapProvider,
  NavIntent,
  NavProgress,
  PlaceResult,
  RoutePlan,
  TravelMode,
} from './types.ts'
import { installKeyboardViewport } from './viewport.ts'
import { concatPcmChunks } from './wav.ts'

/** GPS 未取得時の既定プレビュー座標（東京駅）。 */
const FALLBACK_LOCATION: GeoFix = {
  lat: 35.681236,
  lng: 139.767125,
  timestamp: 0,
}

/** AI バックエンド未設定（ナビ専用デフォルトモード）で雑談・質問を受けたときの穏やかな案内文。 */
const NAV_ONLY_MODE_MESSAGE =
  '現在AIバックエンド未設定（ナビ専用デフォルトモード）です。場所名や『〇〇まで車で行きたい』で案内できます。汎用会話には設定タブで xangi または Muse を設定してください。'

/** トーク画面 1 ページあたりの目安文字数（576×204 の G2 テキスト領域向け）。 */
const TALK_PAGE_CHAR_BUDGET = 160

/** マップ画面に失敗理由を出しておく時間（ミリ秒）。読み終えたらターン案内へ戻す。 */
const MAP_NOTICE_MS = 8_000

/** 地図画面に出す目的地名の最大文字数。1 行（幅 388px）で折り返さない長さ。 */
const DESTINATION_NAME_MAX_CHARS = 16

/** マップ画面の左上（252×92）に収まるお知らせの最大文字数。 */
const MAP_NOTICE_MAX_CHARS = 30

/** 確認画面で G2 に表示する認識結果の最大文字数（本文領域に「操作ガイド」と併せて収まる量）。 */
const CONFIRM_DISPLAY_MAX_CHARS = 100

/** Even App WebView 環境かどうかを判定して安全に Bridge を取得する。 */
async function tryConnectEvenBridge(): Promise<EvenAppBridge | null> {
  const hasFlutterHost =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { flutter_inappwebview?: unknown }).flutter_inappwebview)
  if (!hasFlutterHost) return null
  try {
    return await Promise.race([
      waitForEvenAppBridge(),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2500)),
    ])
  } catch (error) {
    console.warn('EvenAppBridge 接続に失敗しました', error)
    return null
  }
}

/** 起動元（`appMenu` / `glassesMenu`）を短時間だけ待つ。 */
function waitForLaunchSource(bridge: EvenAppBridge, timeoutMs = 600): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    const unsubscribe = bridge.onLaunchSource((source) => {
      if (settled) return
      settled = true
      unsubscribe()
      resolve(source)
    })
    window.setTimeout(() => {
      if (settled) return
      settled = true
      unsubscribe()
      resolve('unknown')
    }, timeoutMs)
  })
}

async function bootstrap(): Promise<void> {
  const root = document.getElementById('app')
  if (!root) throw new Error('#app element not found')
  installKeyboardViewport()

  // 1. Even Bridge 接続と設定復元
  const bridge = await tryConnectEvenBridge()
  let launchSource = 'browser'
  let config: AppConfig = loadConfig()
  if (bridge) {
    launchSource = await waitForLaunchSource(bridge)
    config = await hydrateConfigFromEvenStorage(bridge)
  }

  // 2. アプリ実行状態
  let fix: GeoFix = { ...FALLBACK_LOCATION, timestamp: Date.now() }
  let hasRealGpsFix = false
  let prevFixForHeading: GeoFix | null = null
  let headingDeg = 0
  /** GPS が十分な速度で有効な進行方向を返している間は true（徒歩でもコンパスより GPS を優先する）。 */
  let gpsHeadingTrusted = false
  /** 取得済みの全候補ルート（先頭が推奨）。`route` は常に `routeCandidates[selectedRouteIndex]` と同期する。 */
  let routeCandidates: RoutePlan[] = []
  let selectedRouteIndex = 0
  let route: RoutePlan | null = null
  let progress: NavProgress | null = null
  let candidates: PlaceResult[] = []
  /** 検索時に指定された移動手段（例:「車で〇〇」）。結果を選んだ時のルート検索で使う。 */
  let candidateTravelMode: TravelMode | undefined
  /** G2 の検索結果画面で選択中の index。 */
  let placeCursor = 0
  /** G2 の設定画面で選択中の index。 */
  let settingsCursor = 0
  /** 設定画面を開いた時の設定。閉じる時に比べ、必要な場合だけルートを 1 回再検索する。 */
  let configAtSettingsOpen: AppConfig | null = null
  /** G2 にカーソル付き一覧を出した時刻(ms)。直前のタップで先頭項目が誤って選ばれるのを防ぐ。 */
  let cursorListShownAt = 0
  let chatHistory: ChatMessage[] = []
  let talkPageIndex = 0
  let voiceState: 'idle' | 'recording' | 'transcribing' | 'confirming' | 'thinking' = 'idle'
  /** 文字起こし完了後、送信/破棄の確定待ちになっている認識結果。 */
  let pendingTranscript = ''
  /** 録音を始めた画面。マップなら場所検索、トークなら AI への送信確認へ進む。 */
  let voiceOriginScreen: 'map' | 'talk' = 'map'
  /** 進行中のブラウザ音声認識。G2 の PCM 録音中や待機中は null。 */
  let browserSpeech: BrowserSpeechSession | null = null
  /** ブラウザ音声認識が聞き取り途中のテキスト。 */
  let partialTranscript = ''
  let pcmChunks: Uint8Array[] = []
  let statusLevel: 'ok' | 'busy' | 'err' = 'ok'
  let statusText = bridge ? 'G2接続済み' : 'ブラウザプレビュー'
  let bannerText = ''
  /** マップ画面の左上に、ターン案内の代わりに一時表示するお知らせ。空なら出さない。 */
  let mapNotice = ''
  let mapNoticeTimer: number | null = null
  let simTimer: number | null = null
  let simPolyIndex = 0
  let rerouting = false
  const rerouteGate = new RerouteGate()

  const display = new G2DisplayController(bridge)

  /** 歩行中に GPS 進行方向を電子コンパスより優先する速度しきい値（m/s）。約 5.4km/h で、ゆっくり歩く程度では GPS heading がふらつくため。 */
  const GPS_HEADING_PRIORITY_SPEED_MPS = 1.5

  let renderScheduled = false
  const scheduleMapRender = () => {
    if (renderScheduled) return
    renderScheduled = true
    window.setTimeout(() => {
      renderScheduled = false
      void refreshAllViews()
    }, 60)
  }

  const mapRenderer = new G2MapRenderer(scheduleMapRender)

  // 電子コンパス: 徒歩 + ヘディングアップ + GPS が低速/不明のときだけ方位へ反映する
  const compass = new PhoneCompassController((deg) => {
    if (config.travelMode !== 'walking' || config.orientation !== 'heading-up') return
    if (gpsHeadingTrusted) return
    headingDeg = deg
    scheduleMapRender()
  })
  compass.startAutoIfPermitted()

  // ---- HUD テキスト組み立て --------------------------------------------------
  const clockLabel = (): string =>
    new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })

  /**
   * マップ画面の 3 枠（右上ステータス / 左上ターン / 左下フッタ）を組み立てる。
   * 運転の邪魔にならないよう、各枠は最小限の短文だけにする（操作ガイドは載せない）。
   */
  const buildMapHudTexts = (): MapHudTexts => {
    const provider = mapProviderShortLabel(resolveEffectiveMapProvider(config))
    const modeLabel = travelModeLabel(config.travelMode)

    if (voiceState === 'recording') {
      return {
        status: `${clockLabel()} REC`,
        turn: `● 録音中…\n${partialTranscript ? truncate(partialTranscript, 24) : '話してください'}`,
        footer: `STT: ${effectiveSttLabel(resolveEffectiveSttProvider(config, isBrowserSpeechSupported()))}`,
      }
    }
    if (voiceState === 'transcribing') {
      return { status: `${clockLabel()} STT`, turn: '文字起こし中…', footer: ' ' }
    }
    if (voiceState === 'confirming') {
      return { status: `${clockLabel()} 確認`, turn: '認識結果の確認待ち\nトーク画面で送信/破棄', footer: ' ' }
    }
    if (voiceState === 'thinking') {
      return {
        status: `${clockLabel()} AI`,
        turn: `${backendLabel(config.activeBackend)} 応答中…`,
        footer: ' ',
      }
    }

    const status = `${clockLabel()} ${modeLabel} ${provider}`

    if (mapNotice) return { status, turn: mapNotice, footer: ' ' }

    if (!route) {
      // 操作ガイドやズーム/向きは運転視界の邪魔なので出さない（footer の空白は透過表示）
      return { status, turn: '目的地未設定', footer: ' ' }
    }

    if (progress?.arrived) {
      return {
        status,
        turn: `◎ 到着\n${truncate(route.destination.name, 16)}`,
        footer: ' ',
      }
    }

    const step = route.steps[progress?.currentStepIndex ?? 0] ?? route.steps[0]
    const arrow = step ? maneuverArrow(step.maneuver) : '↑'
    const nextDist = formatDistance(progress?.distanceToNextManeuverMeters ?? route.distanceMeters)
    const turnLines: string[] = []

    if (step?.transit) {
      turnLines.push(`■ ${step.transit.lineName}`)
      if (step.transit.departureStop && step.transit.arrivalStop) {
        const time = step.transit.departureTime ? ` (${step.transit.departureTime}発)` : ''
        turnLines.push(`${step.transit.departureStop}→${step.transit.arrivalStop}${time}`)
      } else if (step.transit.departureTime) {
        turnLines.push(`${step.transit.departureTime}発 (${nextDist})`)
      }
    } else if (step) {
      // 運転中に読ませないよう、案内文は出さず矢印と距離だけにする
      turnLines.push(`${arrow} ${nextDist}`)
    } else {
      turnLines.push(`↑ ${nextDist}`)
    }
    if (progress?.offRoute) {
      turnLines.push(rerouting ? '※ 再計算中…' : '※ ルート外')
    }

    const remDist = formatDistance(progress?.remainingDistanceMeters ?? route.distanceMeters)
    const remSec = progress?.remainingDurationSeconds ?? route.durationSeconds
    const footer = `残${remDist} ${formatDuration(remSec)} ${formatEta(remSec)}着`

    const destination = config.showDestinationName
      ? truncate(route.destination.name, DESTINATION_NAME_MAX_CHARS)
      : ''
    return { status, turn: turnLines.join('\n'), footer, destination }
  }

  const buildTalkPages = (): string[] => {
    if (voiceState === 'recording') {
      return [
        `● 録音中…\n${partialTranscript ? truncate(partialTranscript, CONFIRM_DISPLAY_MAX_CHARS) : '目的地や質問を話してください。'}`,
      ]
    }
    if (voiceState === 'transcribing') {
      return ['音声を文字起こししています…']
    }
    if (voiceState === 'confirming') {
      // G2 の本文領域（576×196）に収めるため、長い認識結果は表示だけ切り詰める（送信は全文）
      return [
        `認識結果の確認:\n「${truncate(pendingTranscript, CONFIRM_DISPLAY_MAX_CHARS)}」\n\n${GESTURE_ICONS.tap} 送信  ${GESTURE_ICONS.doubleTap} 破棄`,
      ]
    }
    if (voiceState === 'thinking') {
      return [`${backendLabel(config.activeBackend)} の応答を待っています…`]
    }
    if (chatHistory.length === 0) {
      return [
        `トークウィンドウ (${backendLabel(config.activeBackend)})\n\n` +
          `${GESTURE_ICONS.hold} で話しかけてください。\n` +
          '例:「東京駅まで車で行きたい」\n' +
          '例:「近くのカフェを教えて」',
      ]
    }

    const combined = chatHistory
      .slice(-6)
      .map((m) => `${m.role === 'user' ? 'あなた' : backendLabel(config.activeBackend)}: ${m.content}`)
      .join('\n\n')

    return splitTextIntoPages(combined, TALK_PAGE_CHAR_BUDGET)
  }

  const buildTalkHudTexts = (): TalkHudTexts => {
    const pages = buildTalkPages()
    talkPageIndex = Math.max(0, Math.min(talkPageIndex, pages.length - 1))
    const pageMeta = pages.length > 1 ? ` ${talkPageIndex + 1}/${pages.length}` : ''
    if (voiceState === 'confirming') {
      const engine = isBackendConfigured(config) ? backendLabel(config.activeBackend) : 'ローカル'
      return {
        header: `${clockLabel()} 確認 [${engine}]`,
        body: pages[0] ?? '',
        footer: `${GESTURE_ICONS.tap} 送信  ${GESTURE_ICONS.doubleTap} 破棄  ${GESTURE_ICONS.hold} 録り直し`,
      }
    }
    // AI の返答後も検索が続いていることを G2 で分かるようにする
    const isSearching = voiceState === 'idle' && statusLevel === 'busy' && simTimer === null
    const header = isSearching
      ? `${clockLabel()} ${truncate(statusText, 24)}`
      : `${clockLabel()} TALK [${backendLabel(config.activeBackend)}] ${travelModeLabel(config.travelMode)}${pageMeta}`
    const footer = `${GESTURE_ICONS.hold} 音声  ${GESTURE_ICONS.scroll} ページ  ${GESTURE_ICONS.doubleTap} 地図`
    return {
      header,
      body: pages[talkPageIndex] ?? '',
      footer,
    }
  }

  // ---- Companion UI マウント ------------------------------------------------
  let ui: CompanionUiHandle | null = null

  /**
   * G2 をトーク画面へ切り替える。確認中は「送信する/破棄する」入りメニューで構築する
   * （メニューはページ構築時にしか差し替えられないため、確認状態を必ず渡す）。
   */
  const showTalkOnG2 = () => display.showTalkScreen(buildTalkHudTexts(), voiceState === 'confirming')

  /** ルート検索・一覧表示に使う高速・有料の回避設定を現在の設定から作る。 */
  const currentRouteOptions = () => ({
    avoidHighways: config.avoidHighways,
    avoidTolls: config.avoidTolls,
  })

  /** G2 がルート一覧画面を表示中なら、最新の候補・選択・回避設定で一覧を作り直す。 */
  const refreshRouteSelectScreenIfShown = async () => {
    if (display.getScreenMode() !== 'route-select') return
    await display.showRouteSelectScreen(routeCandidates, selectedRouteIndex, currentRouteOptions())
  }

  /** 候補ルート群と選択位置を更新し、`route` を選択中ルートへ同期する。 */
  const applyRouteCandidates = (plans: RoutePlan[], selectedIndex = 0) => {
    routeCandidates = plans
    selectedRouteIndex = Math.max(0, Math.min(selectedIndex, plans.length - 1))
    route = plans[selectedRouteIndex] ?? null
  }

  /**
   * マップ画面のお知らせを差し替える。
   *
   * @param text 表示文。空文字なら消す
   * @param durationMs 自動で消すまでの時間。省略時は次に差し替えるまで残す
   */
  const setMapNotice = (text: string, durationMs?: number) => {
    if (mapNoticeTimer !== null) window.clearTimeout(mapNoticeTimer)
    mapNoticeTimer = null
    mapNotice = truncate(text, MAP_NOTICE_MAX_CHARS)
    if (durationMs === undefined) return
    mapNoticeTimer = window.setTimeout(() => {
      setMapNotice('')
      scheduleMapRender()
    }, durationMs)
  }

  /** スマホの状態欄を更新する。失敗は G2 のマップ画面にも一時表示する。 */
  const setStatus = (level: 'ok' | 'busy' | 'err', text: string, banner = '') => {
    statusLevel = level
    statusText = text
    bannerText = banner
    if (level === 'err') setMapNotice(`⚠ ${banner || text}`, MAP_NOTICE_MS)
    else if (mapNotice) setMapNotice('')
  }

  const refreshAllViews = async () => {
    if (route) {
      progress = computeNavProgress(fix, route)
      // 実 GPS でルートから外れ続けたら自動で再検索する（API の使いすぎを防ぐため間隔を空ける）
      if (
        hasRealGpsFix &&
        !rerouting &&
        simTimer === null &&
        rerouteGate.shouldReroute(progress.offRoute, Date.now())
      ) {
        void rerouteCurrentDestination()
      }
    } else {
      progress = null
    }

    const mapTexts = buildMapHudTexts()
    const talkTexts = buildTalkHudTexts()

    ui?.syncState({
      statusLevel,
      statusText,
      bannerText,
      config,
      hudTexts: mapTexts,
      fix,
      hasRealGpsFix,
      candidates,
      route,
      routeCandidates,
      selectedRouteIndex,
      pendingTranscript,
      chatHistory,
      isRecording: voiceState === 'recording',
      isSimulating: simTimer !== null,
      g2Connected: Boolean(bridge),
      browserSpeechSupported: isBrowserSpeechSupported(),
      compassState: compass.state,
    })

    // 地図フレーム描画（ブラウザプレビューでも常時描画する）
    try {
      const frame = await mapRenderer.render(
        { fix, headingDeg, route, progress, config },
        ui?.previewCanvas,
      )
      if (display.getScreenMode() === 'map') {
        await display.updateMapTexts(mapTexts)
        display.pushMapFrame(frame)
      } else {
        await display.updateTalkTexts(talkTexts)
      }
    } catch (error) {
      console.warn('Map render failed', error)
    }
  }

  // ---- ナビゲーション操作 ---------------------------------------------------
  /**
   * 場所へのルートを検索して案内を始め、G2 を地図画面にする。
   *
   * @returns 案内を始められたら true。失敗時は状態欄に理由を出して false
   */
  const startRouteTo = async (place: PlaceResult, modeOverride?: TravelMode): Promise<boolean> => {
    stopSimulation()
    if (modeOverride && modeOverride !== config.travelMode) {
      config = { ...config, travelMode: modeOverride }
      await saveConfig(config, bridge)
      ui?.syncSettingsForm(config)
    }

    setStatus('busy', 'ルート検索中…')
    await refreshAllViews()
    try {
      const plans = await computeRoutes(fix, place, config.travelMode, config)
      const plan = plans[0]
      if (!plan) throw new Error('ルートが見つかりませんでした。')
      applyRouteCandidates(plans)
      rerouteGate.reset()
      candidates = []
      // 静止中でも出発方向を向くように初期ヘディングをルート先方向へ合わせる
      if (plan.polyline.length >= 2) {
        headingDeg = bearingDegrees(plan.polyline[0], plan.polyline[Math.min(3, plan.polyline.length - 1)])
      }
      setStatus(
        'ok',
        `${place.name} (${formatDuration(plan.durationSeconds)})`,
        plan.notice ?? '',
      )
      await display.showMapScreen(buildMapHudTexts())
      await refreshAllViews()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setStatus('err', 'ルート失敗', message)
      await refreshAllViews()
      return false
    }
  }

  const rerouteCurrentDestination = async (reportErrors = false) => {
    if (!route || rerouting) return
    rerouting = true
    try {
      const plans = await computeRoutes(fix, route.destination, config.travelMode, config)
      if (plans.length === 0) throw new Error('ルートが見つかりませんでした。')
      applyRouteCandidates(plans)
      setStatus('ok', 'ルート再計算完了', plans[0]?.notice ?? '')
      await refreshRouteSelectScreenIfShown()
    } catch (error) {
      console.warn('自動リルート失敗', error)
      // 設定変更（高速・有料の切替等）による再検索の失敗は、ユーザーが気づけるよう表示する
      if (reportErrors) {
        setStatus('err', 'ルート再検索失敗', error instanceof Error ? error.message : String(error))
      }
    } finally {
      rerouting = false
      scheduleMapRender()
    }
  }

  /**
   * 候補ルートのうち index のルートを選択し、地図・HUD・スマホ一覧を即更新する。
   * 走行デモ中は元ルートの座標列を辿っているため停止する。
   */
  const selectRouteIndex = (index: number) => {
    if (index < 0 || index >= routeCandidates.length) return
    stopSimulation()
    applyRouteCandidates(routeCandidates, index)
    if (route && route.polyline.length >= 2) {
      headingDeg = bearingDegrees(route.polyline[0], route.polyline[Math.min(3, route.polyline.length - 1)])
    }
    setStatus('ok', `ルート${index + 1}を選択`, route?.notice ?? '')
    void refreshRouteSelectScreenIfShown().then(() => refreshAllViews())
  }

  /**
   * 高速/有料の回避設定を 1 つ反転して保存し、車モードで案内中なら即座に再検索する。
   * OSM の Valhalla / Google の routeModifiers は車ルートにのみ有効なため、他モードでは再検索しない。
   */
  const toggleRoadOption = async (key: 'avoidHighways' | 'avoidTolls') => {
    config = { ...config, [key]: !config[key] }
    await saveConfig(config, bridge)
    ui?.syncSettingsForm(config)
    const label = key === 'avoidHighways' ? '高速道路' : '有料道路'
    setStatus('ok', `${label}: ${config[key] ? '使わない' : '使う'}`)
    if (route && config.travelMode === 'driving') {
      await rerouteCurrentDestination(true)
    } else {
      await refreshRouteSelectScreenIfShown()
    }
    await refreshAllViews()
  }

  /** 現在の検索結果とカーソル位置を G2 に表示する。 */
  const showPlaceSelectOnG2 = () =>
    display.showCursorListScreen(
      'place-select',
      buildPlaceSelectTexts(candidates, placeCursor, hasRealGpsFix ? fix : null),
    )

  /**
   * 検索結果をスマホと G2 の両方に一覧表示し、ユーザーの選択を待つ。
   *
   * @param found 1 件以上の検索結果
   * @param mode 選択後のルート検索で使う移動手段。省略時は現在の設定
   */
  const presentCandidates = async (found: PlaceResult[], mode?: TravelMode) => {
    candidates = found
    candidateTravelMode = mode
    setStatus('ok', `検索結果 ${found.length}件`, '検索結果から目的地を選んでください。')
    ui?.setActiveTab('nav')
    placeCursor = 0
    await showPlaceSelectOnG2()
    cursorListShownAt = Date.now()
    await refreshAllViews()
  }

  const handleSearchPlaces = async (query: string) => {
    setStatus('busy', '場所を検索中…')
    await refreshAllViews()
    try {
      const found = await searchPlaces(query, fix, config)
      if (found.length === 0) {
        candidates = []
        setStatus('err', '場所未検出', `「${query}」が見つかりませんでした。`)
        await refreshAllViews()
        return
      }
      await presentCandidates(found)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setStatus('err', '検索エラー', message)
      await refreshAllViews()
    }
  }

  /**
   * 会話からのナビ設定に失敗したことを、スマホの状態欄と会話の両方に出す。
   * G2 のトーク画面には状態欄が無く、会話に書かないと失敗に気づけないため。
   */
  const reportNavFailure = async (title: string, detail: string) => {
    setStatus('err', title, detail)
    appendMessage('assistant', `⚠ ${detail || title}`)
    await refreshAllViews()
  }

  /**
   * 解析済みのナビ指示を実行する。
   *
   * @param intent 目的地設定・移動手段変更・案内終了のいずれか
   * @param source 指示の出どころ。`talk` は候補 1 件なら即案内し、失敗を会話にも書く。
   *   `map` は 1 件でも必ず検索結果を表示し、会話には何も書かない
   */
  const applyNavIntent = async (intent: NavIntent, source: 'talk' | 'map' = 'talk') => {
    const reportFailure = async (title: string, detail: string) => {
      if (source === 'talk') {
        await reportNavFailure(title, detail)
        return
      }
      setStatus('err', title, detail)
      await refreshAllViews()
    }
    if (intent.action === 'stop') {
      stopNavigation()
      return
    }
    if (intent.action === 'change_mode' && intent.mode) {
      await handleChangeTravelMode(intent.mode)
      return
    }
    if (intent.action === 'navigate' && intent.destination) {
      const nextMode = intent.mode ?? config.travelMode
      // 「高速なしで」等の指定は、検索前に設定へ反映して今回のルート検索から効かせる
      if (
        (intent.avoidHighways !== undefined && intent.avoidHighways !== config.avoidHighways) ||
        (intent.avoidTolls !== undefined && intent.avoidTolls !== config.avoidTolls)
      ) {
        config = {
          ...config,
          avoidHighways: intent.avoidHighways ?? config.avoidHighways,
          avoidTolls: intent.avoidTolls ?? config.avoidTolls,
        }
        await saveConfig(config, bridge)
        ui?.syncSettingsForm(config)
      }
      setStatus('busy', `「${intent.destination}」を検索中…`)
      if (source === 'map') setMapNotice(`検索中…\n${intent.destination}`)
      await refreshAllViews()
      try {
        const found = await searchPlaces(intent.destination, fix, config)
        if (found.length === 0) {
          await reportFailure('目的地未検出', `「${intent.destination}」が見つかりませんでした。`)
          return
        }
        // 会話からの指示で候補が 1 件なら選ぶ余地がないので、そのまま案内を始める
        if (source === 'talk' && found.length === 1) {
          candidates = found
          if (await startRouteTo(found[0], nextMode)) ui?.setActiveTab('nav')
          else await reportNavFailure(statusText, bannerText)
          return
        }
        await presentCandidates(found, nextMode)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await reportFailure('目的地検索失敗', `目的地を検索できませんでした: ${message}`)
      }
    }
  }

  const handleChangeTravelMode = async (mode: TravelMode) => {
    // 検索後に手動で選んだ移動手段を、検索時の指定より優先する
    candidateTravelMode = undefined
    config = { ...config, travelMode: mode }
    await saveConfig(config, bridge)
    ui?.syncSettingsForm(config)
    if (route) {
      await startRouteTo(route.destination, mode)
    } else {
      setStatus('ok', `移動手段: ${travelModeLabel(mode)}`)
      await refreshAllViews()
    }
  }

  const handleChangeMapProvider = async (provider: MapProvider) => {
    if (provider === 'google' && !config.googleMapsApiKey.trim()) {
      setStatus(
        'err',
        'Google APIキー未設定',
        'Google Maps を使うには設定タブで Google Maps API Key を入力して保存してください。',
      )
      ui?.setActiveTab('settings')
      await refreshAllViews()
      return
    }
    config = { ...config, mapProvider: provider }
    await saveConfig(config, bridge)
    ui?.syncSettingsForm(config)
    if (route) {
      await startRouteTo(route.destination)
    } else {
      setStatus('ok', `地図: ${mapProviderShortLabel(resolveEffectiveMapProvider(config))}`)
      await refreshAllViews()
    }
  }

  const stopNavigation = () => {
    stopSimulation()
    applyRouteCandidates([])
    progress = null
    candidates = []
    setStatus('ok', '案内終了')
    // 検索結果を消したので、G2 に一覧が残っていれば地図へ戻す
    if (display.getScreenMode() === 'place-select') void returnToMapScreen()
    else void refreshRouteSelectScreenIfShown().then(() => refreshAllViews())
  }

  // ---- ルート走行シミュレーション（GPS なし環境での動作確認用） ----------------
  const stopSimulation = () => {
    if (simTimer !== null) {
      window.clearInterval(simTimer)
      simTimer = null
    }
  }

  const toggleSimulation = () => {
    if (simTimer !== null) {
      stopSimulation()
      setStatus('ok', '走行デモ停止')
      void refreshAllViews()
      return
    }
    if (!route || route.polyline.length < 2) return
    simPolyIndex = 0
    setStatus('busy', '走行デモ中')
    simTimer = window.setInterval(() => {
      if (!route || route.polyline.length < 2) {
        stopSimulation()
        return
      }
      const nextIdx = Math.min(route.polyline.length - 1, simPolyIndex + 1)
      const curPt = route.polyline[simPolyIndex]
      const nextPt = route.polyline[nextIdx]
      if (nextIdx > simPolyIndex) {
        headingDeg = bearingDegrees(curPt, nextPt)
      }
      fix = { lat: nextPt.lat, lng: nextPt.lng, heading: headingDeg, speed: 3, timestamp: Date.now() }
      simPolyIndex = nextIdx
      if (simPolyIndex >= route.polyline.length - 1) {
        stopSimulation()
        setStatus('ok', '走行デモ到着')
      }
      scheduleMapRender()
    }, 1200)
    void refreshAllViews()
  }

  // ---- トーク & 音声入力 ----------------------------------------------------
  const appendMessage = (role: 'user' | 'assistant', content: string, navIntent?: NavIntent) => {
    chatHistory = [
      ...chatHistory,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role,
        content,
        timestamp: Date.now(),
        navIntent,
      },
    ].slice(-30)
    // 最新ページへ自動フォーカス
    const pages = buildTalkPages()
    talkPageIndex = Math.max(0, pages.length - 1)
  }

  /** ローカル解析で得た NavIntent を、トークに表示する短い確認文へ変換する。 */
  const describeLocalIntent = (intent: NavIntent): string => {
    if (intent.action === 'stop') return '案内を終了します。'
    if (intent.action === 'change_mode' && intent.mode) {
      return `移動手段を${travelModeLabel(intent.mode)}に変更します。`
    }
    return `「${intent.destination ?? ''}」を検索します。`
  }

  const handleSendTalkText = async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return

    const priorHistory = [...chatHistory]
    appendMessage('user', trimmed)

    // AI バックエンド未設定時はエラーにせず、ナビ専用のデフォルトモードで処理する
    if (!isBackendConfigured(config)) {
      const localIntent = parseDefaultNavFallback(trimmed)
      if (localIntent) {
        appendMessage('assistant', describeLocalIntent(localIntent), localIntent)
        await refreshAllViews()
        await applyNavIntent(localIntent)
        return
      }
      appendMessage('assistant', NAV_ONLY_MODE_MESSAGE)
      setStatus('ok', 'ナビ専用モード')
      await refreshAllViews()
      return
    }

    voiceState = 'thinking'
    setStatus('busy', `${backendLabel(config.activeBackend)} 応答待ち…`)
    await refreshAllViews()

    try {
      const result = await sendChatMessage(
        trimmed,
        priorHistory,
        { fix, route, travelMode: config.travelMode },
        config,
      )
      voiceState = 'idle'
      appendMessage('assistant', result.replyText, result.navIntent)
      setStatus('ok', '応答受信')
      await refreshAllViews()

      if (result.navIntent && config.autoStartNavigationFromTalk) {
        await applyNavIntent(result.navIntent)
      } else if (result.navIntent) {
        appendMessage('assistant', '自動ナビがオフです。スマホの「案内開始」を押すか、設定タブでオンにしてください。')
        await refreshAllViews()
      }
    } catch (error) {
      voiceState = 'idle'
      const message = error instanceof Error ? error.message : String(error)
      appendMessage('assistant', `エラー: ${message}`)
      setStatus('err', 'AI通信エラー', message)
      await refreshAllViews()
    }
  }

  /** 録音開始時点の画面（トークなら 'talk'、それ以外は地図扱い）を返す。 */
  const currentVoiceOrigin = (): 'map' | 'talk' =>
    display.getScreenMode() === 'talk' ? 'talk' : 'map'

  /**
   * マップ画面での発話を、AI バックエンドを使わずに処理する。
   * 「〇〇まで車で」「徒歩に変更」「案内終了」は端末内で解釈し、それ以外は全文を場所名として検索する。
   */
  const handleMapVoice = async (transcript: string) => {
    const placeName = transcript.replace(/[。、！!？?\s]+$/g, '')
    const intent = parseDirectVoiceCommand(transcript) ?? {
      action: 'navigate' as const,
      destination: placeName,
    }
    await applyNavIntent(intent, 'map')
  }

  /**
   * 文字起こし結果を次の処理へ渡す。
   * マップ画面で録音したものは、結果の一覧で選ぶこと自体が確認になるので、すぐ場所を検索する。
   * トーク画面のものは、誤認識がそのまま AI へ流れないよう「送信/破棄」の選択を挟む。
   */
  const handleTranscript = async (transcript: string) => {
    const text = transcript.trim()
    if (!text) {
      voiceState = 'idle'
      setStatus('err', '認識結果が空です', '音声を認識できませんでした。もう一度話してください。')
      await refreshAllViews()
      return
    }
    if (voiceOriginScreen === 'map') {
      voiceState = 'idle'
      await handleMapVoice(text)
      return
    }
    pendingTranscript = text
    voiceState = 'confirming'
    setStatus(
      'ok',
      '認識結果を確認してください',
      `${GESTURE_ICONS.tap} 送信 / ${GESTURE_ICONS.doubleTap} 破棄 / ${GESTURE_ICONS.hold} 録り直し`,
    )
    await showTalkOnG2()
    ui?.setActiveTab('talk')
    await refreshAllViews()
  }

  /**
   * 確認中の認識結果を送信する。
   *
   * @param editedText スマホ画面で編集された最終テキスト。省略時は認識結果そのまま
   */
  const confirmPendingTranscript = async (editedText?: string) => {
    if (voiceState !== 'confirming') return
    const finalText = (editedText ?? pendingTranscript).trim()
    if (!finalText) {
      setStatus('err', '送信する文字がありません', '認識結果が空です。破棄するか録り直してください。')
      await refreshAllViews()
      return
    }
    pendingTranscript = ''
    voiceState = 'idle'
    // 確認用メニューを通常のトークメニューへ戻すため、画面を再構築してから送る
    await showTalkOnG2()
    ui?.setActiveTab('talk')
    await handleSendTalkText(finalText)
  }

  /** 確認中の認識結果を破棄し、G2 を通常のトーク画面へ戻す。 */
  const discardPendingTranscript = async () => {
    if (voiceState !== 'confirming') return
    pendingTranscript = ''
    voiceState = 'idle'
    setStatus('ok', '破棄しました')
    await showTalkOnG2()
    await refreshAllViews()
  }

  /** 確認中の認識結果を捨てて録り直す（録音開始元の画面は引き継ぐ）。 */
  const rerecordFromConfirmation = async () => {
    if (voiceState !== 'confirming') return
    const origin = voiceOriginScreen
    pendingTranscript = ''
    voiceState = 'idle'
    await startVoiceRecording(origin)
  }

  /**
   * ブラウザ音声認識（API キー不要）で 1 回聞き取り、認識文を確認状態へ渡す。
   * G2 未接続のスマホ/PC ブラウザでも使える。
   */
  const runBrowserSpeechInput = async (origin: 'map' | 'talk' = currentVoiceOrigin()) => {
    if (voiceState !== 'idle') return
    voiceOriginScreen = origin
    partialTranscript = ''
    voiceState = 'recording'
    setStatus('busy', '音声認識中…（話してください）')
    // 画面更新を待つ間に離されても停止できるよう、また iOS がタップ操作として扱うよう、先に開始する
    const session = startBrowserSpeech(config.sttLanguage, (text) => {
      partialTranscript = text
      setStatus('busy', '音声認識中…', `聞き取り中: ${text}`)
      scheduleMapRender()
    })
    browserSpeech = session
    void refreshAllViews()
    try {
      const transcript = await session.result
      browserSpeech = null
      partialTranscript = ''
      await handleTranscript(transcript)
    } catch (error) {
      voiceState = 'idle'
      browserSpeech = null
      partialTranscript = ''
      const message = error instanceof Error ? error.message : String(error)
      setStatus('err', 'STTエラー', message)
      await refreshAllViews()
    }
  }

  const startVoiceRecording = async (origin: 'map' | 'talk' = currentVoiceOrigin()) => {
    if (!bridge || voiceState !== 'idle') return
    voiceOriginScreen = origin
    // 実効 STT が browser / none のときは G2 PCM を使えないため、ブラウザ音声認識か案内に切り替える
    const sttProvider = resolveEffectiveSttProvider(config, isBrowserSpeechSupported())
    if (sttProvider === 'browser') {
      await runBrowserSpeechInput(origin)
      return
    }
    if (sttProvider === 'none') {
      appendMessage('assistant', STT_UNAVAILABLE_MESSAGE)
      setStatus('err', 'STT未設定', STT_UNAVAILABLE_MESSAGE)
      await refreshAllViews()
      return
    }
    pcmChunks = []
    voiceState = 'recording'
    setStatus('busy', '音声録音中…')
    await refreshAllViews()
    try {
      const source =
        config.micSource === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses
      const started = await bridge.audioControl(true, source)
      if (!started) {
        voiceState = 'idle'
        setStatus('err', 'マイク開始失敗', 'G2 マイクを起動できませんでした。')
        await refreshAllViews()
      }
    } catch (error) {
      voiceState = 'idle'
      setStatus('err', 'マイク例外', error instanceof Error ? error.message : String(error))
      await refreshAllViews()
    }
  }

  const stopVoiceRecordingAndSubmit = async () => {
    if (browserSpeech) {
      browserSpeech.stop()
      return
    }
    if (!bridge || voiceState !== 'recording') return
    try {
      await bridge.audioControl(false)
    } catch {
      // 停止失敗時も収集済み PCM の文字起こしは試みる
    }

    const pcm = concatPcmChunks(pcmChunks)
    pcmChunks = []
    voiceState = 'transcribing'
    setStatus('busy', '文字起こし中…')
    await refreshAllViews()

    try {
      const transcript = await transcribePcm(pcm, config)
      await handleTranscript(transcript)
    } catch (error) {
      voiceState = 'idle'
      const message = error instanceof Error ? error.message : String(error)
      setStatus('err', 'STTエラー', message)
      await refreshAllViews()
    }
  }

  /** 録音の開始/停止を切り替える。トーク（スマホのトークタブ・G2 のトークメニュー）専用。 */
  const toggleVoiceRecording = async () => {
    // 確認中にもう一度押したら、認識結果を捨てて録り直す
    if (voiceState === 'confirming') {
      await rerecordFromConfirmation()
      return
    }
    if (voiceState === 'idle' && !bridge) {
      // G2 未接続: ブラウザ音声認識が使えるときだけ音声入力できる
      if (resolveEffectiveSttProvider(config, isBrowserSpeechSupported()) === 'browser') {
        await runBrowserSpeechInput('talk')
      }
      return
    }
    if (voiceState === 'recording') {
      await stopVoiceRecordingAndSubmit()
    } else if (voiceState === 'idle') {
      await startVoiceRecording('talk')
    }
  }

  /**
   * スマホ地図の長押し地点を逆ジオコーディングし、そのままルート案内を開始する。
   * 逆引きに失敗しても座標フォールバック地点で案内できる（例外にならない）。
   */
  const handlePickDestinationOnMap = async (coord: LatLng) => {
    setStatus('busy', '地点を確認中…')
    await refreshAllViews()
    const place = await reverseGeocode(coord, config)
    await startRouteTo(place)
  }

  const cycleBackendPreset = async () => {
    const order: BackendPreset[] = ['xangi', 'muse', 'custom']
    const next = order[(order.indexOf(config.activeBackend) + 1) % order.length]
    config = { ...config, activeBackend: next }
    await saveConfig(config, bridge)
    ui?.syncSettingsForm(config)
    setStatus('ok', `AI切替: ${backendLabel(next)}`)
    await refreshAllViews()
  }

  // ---- Companion UI 初期化 --------------------------------------------------
  ui = mountCompanionUi(root, config, {
    onSearchPlaces: handleSearchPlaces,
    onSelectDestination: async (place) => {
      await startRouteTo(place, candidateTravelMode)
    },
    onPickDestinationOnMap: handlePickDestinationOnMap,
    onChangeTravelMode: handleChangeTravelMode,
    onChangeMapProvider: handleChangeMapProvider,
    onToggleOrientation: () => {
      config = {
        ...config,
        orientation: config.orientation === 'heading-up' ? 'north-up' : 'heading-up',
      }
      void saveConfig(config, bridge)
      scheduleMapRender()
    },
    onChangeZoom: (delta) => {
      const nextZoom = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, config.zoom + delta))
      if (nextZoom === config.zoom) return
      config = { ...config, zoom: nextZoom }
      void saveConfig(config, bridge)
      scheduleMapRender()
    },
    onStopNavigation: stopNavigation,
    onToggleSimulation: toggleSimulation,
    onOpenTalkOnG2: () => {
      void showTalkOnG2().then(() => refreshAllViews())
    },
    onBackToMapOnG2: () => {
      void display.showMapScreen(buildMapHudTexts()).then(() => refreshAllViews())
    },
    onSendTalkText: handleSendTalkText,
    onConfirmTranscript: confirmPendingTranscript,
    onDiscardTranscript: () => void discardPendingTranscript(),
    onToggleAvoidHighways: () => toggleRoadOption('avoidHighways'),
    onToggleAvoidTolls: () => toggleRoadOption('avoidTolls'),
    onSelectRoute: selectRouteIndex,
    onToggleVoiceRecording: toggleVoiceRecording,
    onApplyNavIntent: applyNavIntent,
    onClearChat: () => {
      chatHistory = []
      talkPageIndex = 0
      void refreshAllViews()
    },
    onEnableCompass: async () => {
      await compass.requestPermissionAndStart()
      await refreshAllViews()
    },
    onSaveConfig: async (next, options) => {
      const prev = config
      config = next
      await saveConfig(config, bridge)
      ui?.syncSettingsForm(config)

      // Google キーが入った場合は「キー未設定」エラーを残さない
      if (statusText === 'Google APIキー未設定' && config.googleMapsApiKey.trim()) {
        setStatus('ok', '設定を保存しました')
      } else if (!options?.silent) {
        setStatus('ok', '設定を保存しました')
      }

      // 地図プロバイダ/キーの実効値が変わったら、案内中ルートを新プロバイダで再計算する
      const mapChanged =
        resolveEffectiveMapProvider(prev) !== resolveEffectiveMapProvider(config) ||
        (resolveEffectiveMapProvider(config) === 'google' &&
          prev.googleMapsApiKey !== config.googleMapsApiKey)
      // 高速・有料の回避設定が変わったら、車ルートで案内中の場合だけ再検索する
      const roadOptionsChanged =
        prev.avoidHighways !== config.avoidHighways || prev.avoidTolls !== config.avoidTolls
      if (route && (mapChanged || (roadOptionsChanged && config.travelMode === 'driving'))) {
        void rerouteCurrentDestination(roadOptionsChanged)
      }
      await refreshAllViews()
    },
  })

  if (launchSource === 'appMenu') {
    ui.setActiveTab('settings')
  }

  // ---- G2 初期画面構築 & イベント購読 ----------------------------------------
  await display.initMapScreen(buildMapHudTexts())

  if (bridge) {
    bridge.onEvenHubEvent((event: EvenHubEvent) => {
      // 1. マイク PCM フレーム蓄積
      if (event.audioEvent && voiceState === 'recording' && !browserSpeech) {
        pcmChunks.push(event.audioEvent.audioPcm)
        return
      }

      // 2. コンテキストメニュー選択
      if (event.menuItemClickEvent) {
        void handleMenuClick(event.menuItemClickEvent.itemID)
        return
      }

      // 3. ジェスチャー（長押し・タップ・ダブルタップ・上下スワイプ）
      // 移動方法選択リストは選択確定をスクロールと区別して index 付きで処理する
      if (display.getScreenMode() === 'mode-select') {
        void handleModeSelectEvent(event)
        return
      }

      // ルート一覧も同様に、選択確定を index 付きで処理する
      if (display.getScreenMode() === 'route-select') {
        void handleRouteSelectEvent(event)
        return
      }

      // 場所の検索結果一覧
      if (display.getScreenMode() === 'place-select') {
        void handlePlaceSelectEvent(event)
        return
      }

      if (display.getScreenMode() === 'settings') {
        void handleSettingsEvent(event)
        return
      }

      const eventType = resolveGestureEventType(event)
      if (eventType === undefined) return
      void handleGestureEvent(eventType)
    })
  }

  /** 移動方法選択画面を開く直前の画面（確定・戻る操作でここへ戻る）。 */
  let modeSelectReturnScreen: 'map' | 'talk' = 'map'

  /** 移動方法選択画面を閉じ、開く前の画面（地図またはトーク）へ戻る。 */
  const returnFromModeSelect = async () => {
    if (modeSelectReturnScreen === 'talk') {
      await showTalkOnG2()
      ui?.setActiveTab('talk')
    } else {
      await display.showMapScreen(buildMapHudTexts())
      ui?.setActiveTab('nav')
    }
    await refreshAllViews()
  }

  /**
   * 移動方法選択画面でのイベント処理。
   * リストの選択確定（resolveListSelectionIndex）だけを採用し、
   * SCROLL_TOP/BOTTOM はリスト内カーソル移動なので無視する。ダブルタップは変更せず戻る。
   */
  const handleModeSelectEvent = async (event: EvenHubEvent) => {
    const eventType =
      event.listEvent?.eventType ?? event.sysEvent?.eventType ?? event.textEvent?.eventType
    if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await returnFromModeSelect()
      return
    }
    const index = resolveListSelectionIndex(event)
    if (index === undefined) return
    const selected = MODE_SELECT_ORDER[index]
    if (!selected) return
    await returnFromModeSelect()
    await handleChangeTravelMode(selected)
  }

  /** 一覧画面（ルート候補・検索結果）を閉じて地図画面へ戻る。 */
  const returnToMapScreen = async () => {
    // 戻る操作の直後に届く単発クリックで、トーク画面が開くのを防ぐ
    ignoreSingleClickUntil = Date.now() + GESTURE_CLICK_GUARD_MS
    await display.showMapScreen(buildMapHudTexts())
    ui?.setActiveTab('nav')
    await refreshAllViews()
  }

  /**
   * ルート一覧画面でのイベント処理。リストの選択確定でそのルートを採用して地図へ戻り、
   * ダブルタップは変更せず地図へ戻る（スクロールはリスト内カーソル移動なので無視）。
   */
  const handleRouteSelectEvent = async (event: EvenHubEvent) => {
    const eventType =
      event.listEvent?.eventType ?? event.sysEvent?.eventType ?? event.textEvent?.eventType
    if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await returnToMapScreen()
      return
    }
    const index = resolveListSelectionIndex(event)
    if (index === undefined) return
    // 0 件時の案内行（目的地を設定してください）や表示上限外は選択扱いにしない
    if (index >= Math.min(routeCandidates.length, MAX_ROUTE_LIST_ITEMS)) return
    await returnToMapScreen()
    selectRouteIndex(index)
  }

  /**
   * 検索結果画面でのイベント処理。上下スワイプで選び、タップでその場所への案内を始める。
   * ダブルタップは何も選ばず地図へ戻る（検索結果はスマホ側に残る）。
   */
  const handlePlaceSelectEvent = async (event: EvenHubEvent) => {
    const eventType = resolveGestureEventType(event)
    if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await returnToMapScreen()
      return
    }
    if (
      eventType === OsEventTypeList.SCROLL_TOP_EVENT ||
      eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT
    ) {
      const lastIndex = Math.min(candidates.length, MAX_PLACE_LIST_ITEMS) - 1
      const step = eventType === OsEventTypeList.SCROLL_TOP_EVENT ? -1 : 1
      placeCursor = Math.max(0, Math.min(lastIndex, placeCursor + step))
      await showPlaceSelectOnG2()
      return
    }
    if (eventType !== OsEventTypeList.CLICK_EVENT) return
    if (Date.now() - cursorListShownAt < GESTURE_CLICK_GUARD_MS) return
    const place = candidates[placeCursor]
    if (!place) return
    // ルート検索の進行や失敗が見えるよう、先に地図画面へ戻す
    await returnToMapScreen()
    await startRouteTo(place, candidateTravelMode)
  }

  /** 設定画面を今の設定とカーソル位置で表示する。 */
  const showSettingsOnG2 = (message = '') =>
    display.showCursorListScreen('settings', buildG2SettingsTexts(config, settingsCursor, message))

  const openSettingsScreen = async () => {
    settingsCursor = 0
    configAtSettingsOpen = config
    await showSettingsOnG2()
    cursorListShownAt = Date.now()
  }

  /**
   * 設定画面を閉じて地図へ戻る。
   * 検索条件が変わっていれば、ここで 1 回だけ再検索する（項目ごとに検索すると API の回数が増えるため）。
   */
  const closeSettingsScreen = async () => {
    const before = configAtSettingsOpen
    configAtSettingsOpen = null
    await returnToMapScreen()
    if (!before || !route) return
    const providerChanged =
      resolveEffectiveMapProvider(before) !== resolveEffectiveMapProvider(config)
    const roadsChanged =
      config.travelMode === 'driving' &&
      (before.avoidHighways !== config.avoidHighways || before.avoidTolls !== config.avoidTolls)
    if (!providerChanged && !roadsChanged) return
    stopSimulation()
    setMapNotice('ルート再検索中…', MAP_NOTICE_MS)
    scheduleMapRender()
    await rerouteCurrentDestination(true)
  }

  /** 設定画面のイベント処理。上下スワイプで選び、タップで切り替えて保存し、ダブルタップで地図へ戻る。 */
  const handleSettingsEvent = async (event: EvenHubEvent) => {
    const eventType = resolveGestureEventType(event)
    if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await closeSettingsScreen()
      return
    }
    if (
      eventType === OsEventTypeList.SCROLL_TOP_EVENT ||
      eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT
    ) {
      const step = eventType === OsEventTypeList.SCROLL_TOP_EVENT ? -1 : 1
      settingsCursor = Math.max(0, Math.min(G2_SETTING_ITEMS.length - 1, settingsCursor + step))
      await showSettingsOnG2()
      return
    }
    if (eventType !== OsEventTypeList.CLICK_EVENT) return
    if (Date.now() - cursorListShownAt < GESTURE_CLICK_GUARD_MS) return

    const next: AppConfig = { ...config, ...G2_SETTING_ITEMS[settingsCursor]?.toggle(config) }
    if (next.mapProvider === 'google' && !next.googleMapsApiKey.trim()) {
      await showSettingsOnG2('スマホの設定で Google APIキーを入力')
      return
    }
    config = next
    // 保存の完了を待つと表示の切り替わりが遅れるため、先に表示する
    await showSettingsOnG2()
    ui?.syncSettingsForm(config)
    await saveConfig(config, bridge)
    scheduleMapRender()
  }

  const handleMenuClick = async (itemID?: number) => {
    switch (itemID) {
      case G2_MENU_ID.CONFIRM_SEND:
        await confirmPendingTranscript()
        break
      case G2_MENU_ID.DISCARD_TRANSCRIPT:
        await discardPendingTranscript()
        break
      case G2_MENU_ID.OPEN_ROUTE_SELECT:
        await display.showRouteSelectScreen(routeCandidates, selectedRouteIndex, currentRouteOptions())
        break
      case G2_MENU_ID.BACK_FROM_ROUTE:
        await returnToMapScreen()
        break
      case G2_MENU_ID.BACK_FROM_CURSOR_LIST:
        if (display.getScreenMode() === 'settings') await closeSettingsScreen()
        else await returnToMapScreen()
        break
      case G2_MENU_ID.OPEN_SETTINGS:
        await openSettingsScreen()
        break
      case G2_MENU_ID.TOGGLE_HIGHWAY:
        await toggleRoadOption('avoidHighways')
        break
      case G2_MENU_ID.TOGGLE_TOLL:
        await toggleRoadOption('avoidTolls')
        break
      case G2_MENU_ID.OPEN_TALK:
        await showTalkOnG2()
        ui?.setActiveTab('talk')
        await refreshAllViews()
        break
      case G2_MENU_ID.BACK_TO_MAP:
        await display.showMapScreen(buildMapHudTexts())
        ui?.setActiveTab('nav')
        await refreshAllViews()
        break
      case G2_MENU_ID.OPEN_MODE_SELECT: {
        const current = display.getScreenMode()
        if (current === 'map' || current === 'talk') modeSelectReturnScreen = current
        await display.showModeSelectScreen(config.travelMode)
        break
      }
      case G2_MENU_ID.BACK_FROM_MODE:
        await returnFromModeSelect()
        break
      case G2_MENU_ID.STOP_NAVIGATION:
        stopNavigation()
        break
      case G2_MENU_ID.TOGGLE_RECORDING:
        await toggleVoiceRecording()
        break
      case G2_MENU_ID.CYCLE_BACKEND:
        await cycleBackendPreset()
        break
      case G2_MENU_ID.CLEAR_CHAT:
        chatHistory = []
        talkPageIndex = 0
        await refreshAllViews()
        break
    }
  }

  /** ダブルタップや長押し解除の直後に届くゴースト単発クリックを無視するためのガード期限(ms)。 */
  let ignoreSingleClickUntil = 0
  const GESTURE_CLICK_GUARD_MS = 450

  const handleGestureEvent = async (eventType: OsEventTypeList) => {
    const now = Date.now()
    // 長押し開始→録音、離す→文字起こし→確認画面（マップ/トーク両画面共通）。
    // 確認中の長押しは認識結果を捨てた録り直し。
    if (eventType === OsEventTypeList.LONG_PRESS_EVENT) {
      ignoreSingleClickUntil = now + GESTURE_CLICK_GUARD_MS
      if (voiceState === 'confirming') await rerecordFromConfirmation()
      else await startVoiceRecording()
      return
    }
    if (eventType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) {
      ignoreSingleClickUntil = now + GESTURE_CLICK_GUARD_MS
      if (voiceState === 'recording') {
        await stopVoiceRecordingAndSubmit()
      }
      return
    }

    if (
      eventType === OsEventTypeList.DOUBLE_CLICK_EVENT ||
      eventType === OsEventTypeList.SCROLL_TOP_EVENT ||
      eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT
    ) {
      ignoreSingleClickUntil = now + GESTURE_CLICK_GUARD_MS
    }

    if (eventType === OsEventTypeList.CLICK_EVENT && now < ignoreSingleClickUntil) {
      return
    }

    // ブラウザ音声認識の聞き取り中は、タップで話し終わりにできる
    if (browserSpeech && eventType === OsEventTypeList.CLICK_EVENT) {
      browserSpeech.stop()
      return
    }

    // 確認中のトーク画面: タップ=送信 / ダブルタップ=破棄
    if (voiceState === 'confirming' && display.getScreenMode() === 'talk') {
      if (eventType === OsEventTypeList.CLICK_EVENT) {
        await confirmPendingTranscript()
      } else if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
        await discardPendingTranscript()
      }
      return
    }

    if (display.getScreenMode() === 'map') {
      if (eventType === OsEventTypeList.SCROLL_TOP_EVENT) {
        const nextZoom = Math.min(MAX_MAP_ZOOM, config.zoom + 1)
        if (nextZoom !== config.zoom) {
          config = { ...config, zoom: nextZoom }
          void saveConfig(config, bridge)
          scheduleMapRender()
        }
      } else if (eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
        const nextZoom = Math.max(MIN_MAP_ZOOM, config.zoom - 1)
        if (nextZoom !== config.zoom) {
          config = { ...config, zoom: nextZoom }
          void saveConfig(config, bridge)
          scheduleMapRender()
        }
      } else if (eventType === OsEventTypeList.CLICK_EVENT) {
        await showTalkOnG2()
        ui?.setActiveTab('talk')
        await refreshAllViews()
      } else if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
        await handleChangeTravelMode(nextTravelMode(config.travelMode))
      }
      return
    }

    // トーク画面でのジェスチャー
    if (eventType === OsEventTypeList.SCROLL_TOP_EVENT) {
      talkPageIndex = Math.max(0, talkPageIndex - 1)
      await display.updateTalkTexts(buildTalkHudTexts())
    } else if (eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      const pages = buildTalkPages()
      talkPageIndex = Math.min(pages.length - 1, talkPageIndex + 1)
      await display.updateTalkTexts(buildTalkHudTexts())
    } else if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await display.showMapScreen(buildMapHudTexts())
      ui?.setActiveTab('nav')
      await refreshAllViews()
    }
  }

  // ---- 位置情報（GPS）購読 ---------------------------------------------------
  const applyLocationUpdate = (next: {
    lat: number
    lng: number
    heading?: number
    speed?: number
    accuracy?: number
  }) => {
    if (simTimer !== null) return
    const updated: GeoFix = {
      lat: next.lat,
      lng: next.lng,
      heading: next.heading,
      speed: next.speed,
      accuracy: next.accuracy,
      timestamp: Date.now(),
    }

    // 進行方向は有効な GPS heading を優先し、無ければ 3m 以上動いた軌跡から算出する。
    // 徒歩で低速・停止中かつコンパス稼働中は、GPS の不安定な方位でコンパスを上書きしない
    const hasValidGpsHeading =
      typeof updated.heading === 'number' && Number.isFinite(updated.heading) && updated.heading >= 0
    gpsHeadingTrusted =
      hasValidGpsHeading &&
      typeof updated.speed === 'number' &&
      updated.speed >= GPS_HEADING_PRIORITY_SPEED_MPS
    const compassOwnsHeading =
      config.travelMode === 'walking' &&
      config.orientation === 'heading-up' &&
      compass.state === 'active' &&
      !gpsHeadingTrusted
    if (compassOwnsHeading) {
      // 方位はコンパスのコールバックが更新する
    } else if (
      hasValidGpsHeading &&
      (updated.speed === undefined || updated.speed >= 0.4)
    ) {
      headingDeg = updated.heading as number
    } else if (prevFixForHeading && distanceMeters(prevFixForHeading, updated) >= 3) {
      headingDeg = bearingDegrees(prevFixForHeading, updated)
    }

    prevFixForHeading = updated
    fix = updated
    hasRealGpsFix = true
    scheduleMapRender()
  }

  if (bridge) {
    try {
      const initialLoc = await bridge.getAppLocation({
        accuracy: AppLocationAccuracy.High,
        timeoutMs: 5000,
      })
      if (initialLoc) {
        applyLocationUpdate({
          lat: initialLoc.latitude,
          lng: initialLoc.longitude,
          heading: initialLoc.heading,
          speed: initialLoc.speed,
          accuracy: initialLoc.accuracy,
        })
      }
      await bridge.startAppLocationUpdates({
        accuracy: AppLocationAccuracy.High,
        intervalMs: 1500,
        distanceFilter: 3,
      })
      bridge.onAppLocationChanged((loc) => {
        applyLocationUpdate({
          lat: loc.latitude,
          lng: loc.longitude,
          heading: loc.heading,
          speed: loc.speed,
          accuracy: loc.accuracy,
        })
      })
    } catch (error) {
      console.warn('Even App Location 初期化失敗', error)
    }
  } else if (typeof navigator !== 'undefined' && 'geolocation' in navigator) {
    navigator.geolocation.watchPosition(
      (pos) => {
        applyLocationUpdate({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          heading: pos.coords.heading ?? undefined,
          speed: pos.coords.speed ?? undefined,
          accuracy: pos.coords.accuracy,
        })
      },
      () => {
        // ブラウザの位置拒否時は東京駅仮座標のまま継続
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 8000 },
    )
  }

  // 時計更新タイマー（15 秒ごと）
  window.setInterval(() => {
    void refreshAllViews()
  }, 15_000)

  await refreshAllViews()
}

/** テキストを指定文字数上限で自然な改行位置ごとにページ分割する。 */
function splitTextIntoPages(text: string, maxChars: number): string[] {
  const lines = text.split('\n')
  const pages: string[] = []
  let current = ''

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line
    if (candidate.length <= maxChars) {
      current = candidate
      continue
    }
    if (current) pages.push(current)
    if (line.length <= maxChars) {
      current = line
    } else {
      for (let i = 0; i < line.length; i += maxChars) {
        pages.push(line.slice(i, i + maxChars))
      }
      current = ''
    }
  }
  if (current) pages.push(current)
  return pages.length > 0 ? pages : [' ']
}

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

void bootstrap()
