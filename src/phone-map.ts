/**
 * スマホ Companion 画面用のインタラクティブ地図（Leaflet）コントローラ。
 *
 * - OSM 日本語タイルのカラー地図をパン/ズーム操作できる。
 * - 地図の任意地点を長押し（550ms 静止）すると `onLongPressLocation` を呼び、目的地設定に使う。
 *   PC 向けに右クリック（contextmenu）も同じ経路へ接続する。
 * - 現在地・ルート・目的地ピンを `sync()` で反映する。
 *
 * Even Hub の WebView はバンドル外の画像を読み込むと権限エラーになり得るため、マーカーは
 * Leaflet 既定の PNG アイコンを使わず、`circleMarker` / `divIcon`（CSS）だけで描画する。
 * Leaflet 本体と CSS は Vite でローカルバンドルし、外部 CDN は使わない。
 *
 * 副作用: 指定コンテナ要素配下に地図 DOM を構築し、タイルを OSM 公開サーバーから取得する。
 */
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import type { GeoFix, LatLng, RoutePlan } from './types.ts'

/** 長押しとみなす静止時間（ミリ秒）。短すぎるとパン操作と誤判定し、長すぎると遅く感じる。 */
const LONG_PRESS_MS = 550

/** 長押し中にこの距離（px）を超えて動いたらパン操作とみなして長押しをキャンセルする。 */
const LONG_PRESS_MOVE_TOLERANCE_PX = 10

/** 現在地へ戻る・初期表示時のズーム。徒歩〜車で周辺が把握できる市街地スケール。 */
const DEFAULT_ZOOM = 15

/** 主タイル（OSM Japan のカラー日本語地図。app.json の network whitelist 済み）。 */
const PRIMARY_TILE_URL = 'https://tile.openstreetmap.jp/styles/osm-bright-ja/{z}/{x}/{y}.png'

/** 主タイルが取得できない時のフォールバック（app.json whitelist 済み）。 */
const FALLBACK_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'

/** 主タイルのエラーがこの回数に達したらフォールバックタイルへ切り替える。 */
const TILE_ERROR_FALLBACK_THRESHOLD = 4

/** `PhoneMapController` の生成オプション。 */
export interface PhoneMapOptions {
  /** 長押し（または右クリック）された地点の通知先。 */
  onLongPressLocation: (coord: LatLng) => void
}

/** `sync()` に渡す表示状態。 */
export interface PhoneMapState {
  fix: GeoFix
  hasRealGpsFix: boolean
  route: RoutePlan | null
}

/** Leaflet 地図 1 枚のライフサイクルを包むコントローラ。 */
export class PhoneMapController {
  private readonly map: L.Map
  private readonly options: PhoneMapOptions
  private readonly container: HTMLElement
  private readonly meMarker: L.CircleMarker
  private routeLine: L.Polyline | null = null
  /** ルート線の下に敷く太い縁取り。道路の色と混ざらないようにする。 */
  private routeCasing: L.Polyline | null = null
  private destMarker: L.Marker | null = null
  private pressMarker: L.Marker | null = null
  private pressMarkerTimer: number | null = null
  private longPressTimer: number | null = null
  private pressStart: { x: number; y: number } | null = null
  private tileErrors = 0
  private tileLayer: L.TileLayer
  private lastFix: GeoFix | null = null
  private centeredOnRealFix = false
  /** 直近にビューを合わせたルート（同じルートでは再フィットしてパン操作を邪魔しない）。 */
  private fittedRoute: RoutePlan | null = null

  /**
   * @param container 地図を描画する要素（高さが CSS で確定していること）
   * @param options 長押しコールバック
   */
  constructor(container: HTMLElement, options: PhoneMapOptions) {
    this.container = container
    this.options = options
    this.map = L.map(container, { zoomControl: true, attributionControl: true }).setView(
      [35.6812, 139.7671],
      DEFAULT_ZOOM,
    )

    this.tileLayer = this.createTileLayer(PRIMARY_TILE_URL)
    this.tileLayer.addTo(this.map)

    this.meMarker = L.circleMarker([35.6812, 139.7671], {
      radius: 8,
      color: '#ffffff',
      weight: 3,
      fillColor: '#1a73e8',
      fillOpacity: 1,
    }).addTo(this.map)

    this.attachLongPress()
    // PC: 右クリックも目的地設定として扱い、ブラウザ標準メニューを抑止する
    this.map.on('contextmenu', (event: L.LeafletMouseEvent) => {
      L.DomEvent.preventDefault(event.originalEvent)
      this.fireLongPress({ lat: event.latlng.lat, lng: event.latlng.lng })
    })
  }

  /** 現在地・ルート・目的地ピンを最新状態へ更新する。 */
  sync(state: PhoneMapState): void {
    this.lastFix = state.fix
    const here: L.LatLngExpression = [state.fix.lat, state.fix.lng]
    this.meMarker.setLatLng(here)

    // 初回の実 GPS 取得時のみ現在地へ自動移動する（仮座標では消費せず、取得後はパン操作を尊重する）
    if (state.hasRealGpsFix && !this.centeredOnRealFix) {
      this.centeredOnRealFix = true
      this.map.setView(here, DEFAULT_ZOOM)
    }

    this.syncRoute(state.route)
  }

  /** 現在地へ地図を戻す（「現在地へ」ボタン用）。 */
  recenter(): void {
    if (!this.lastFix) return
    this.map.setView([this.lastFix.lat, this.lastFix.lng], Math.max(this.map.getZoom(), DEFAULT_ZOOM))
  }

  /** タブ切替などで要素サイズが変わった後に呼び、タイルの欠けを防ぐ。 */
  invalidateSize(): void {
    this.map.invalidateSize()
  }

  /** ルートと目的地ピンを差し替える。新しいルートが確定した時だけ範囲に合わせる。 */
  private syncRoute(route: RoutePlan | null): void {
    if (route === null) {
      this.routeLine?.remove()
      this.routeLine = null
      this.routeCasing?.remove()
      this.routeCasing = null
      this.destMarker?.remove()
      this.destMarker = null
      this.fittedRoute = null
      return
    }
    // 位置更新のたびに同一ルートを再描画しない
    if (this.fittedRoute === route) return
    this.fittedRoute = route

    this.routeLine?.remove()
    this.routeCasing?.remove()
    const points = route.polyline.map((p): L.LatLngTuple => [p.lat, p.lng])
    this.routeCasing = L.polyline(points, { color: '#0b2f6b', weight: 10, opacity: 1 }).addTo(this.map)
    this.routeLine = L.polyline(points, { color: '#2f8bff', weight: 6, opacity: 1 }).addTo(this.map)

    this.destMarker?.remove()
    this.destMarker = L.marker([route.destination.location.lat, route.destination.location.lng], {
      icon: pinIcon('dest'),
      interactive: false,
    }).addTo(this.map)

    if (points.length >= 2) {
      this.map.fitBounds(this.routeLine.getBounds(), { padding: [24, 24], maxZoom: 17 })
    }
  }

  /** 主タイルレイヤを作る。エラーが続いたら OSM 本家タイルへ切り替える。 */
  private createTileLayer(url: string): L.TileLayer {
    const layer = L.tileLayer(url, {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    })
    if (url === PRIMARY_TILE_URL) {
      layer.on('tileerror', () => {
        this.tileErrors += 1
        if (this.tileErrors === TILE_ERROR_FALLBACK_THRESHOLD) {
          this.tileLayer.remove()
          this.tileLayer = this.createTileLayer(FALLBACK_TILE_URL)
          this.tileLayer.addTo(this.map)
        }
      })
    }
    return layer
  }

  /**
   * コンテナへ長押し検出を仕込む。
   * pointer 系と touch 系の両方を監視する（WebView によって pointer が発火しないため）。
   * どちらでも 1 回の押下につき 1 回だけ発火するよう、タイマーは共有する。
   */
  private attachLongPress(): void {
    const el = this.container
    const start = (x: number, y: number, touches: number) => {
      this.cancelLongPress()
      if (touches > 1) return
      this.pressStart = { x, y }
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null
        if (!this.pressStart) return
        const rect = el.getBoundingClientRect()
        const point = L.point(this.pressStart.x - rect.left, this.pressStart.y - rect.top)
        const latlng = this.map.containerPointToLatLng(point)
        this.fireLongPress({ lat: latlng.lat, lng: latlng.lng })
      }, LONG_PRESS_MS)
    }
    const move = (x: number, y: number) => {
      if (!this.pressStart) return
      if (Math.hypot(x - this.pressStart.x, y - this.pressStart.y) > LONG_PRESS_MOVE_TOLERANCE_PX) {
        this.cancelLongPress()
      }
    }

    el.addEventListener('pointerdown', (e) => {
      // マウスの左ボタン以外（右クリックは contextmenu 側で処理）は無視する
      if (e.pointerType === 'mouse' && e.button !== 0) return
      start(e.clientX, e.clientY, 1)
    })
    el.addEventListener('pointermove', (e) => move(e.clientX, e.clientY))
    el.addEventListener('pointerup', () => this.cancelLongPress())
    el.addEventListener('pointercancel', () => this.cancelLongPress())

    el.addEventListener(
      'touchstart',
      (e) => {
        const t = e.touches[0]
        if (t) start(t.clientX, t.clientY, e.touches.length)
      },
      { passive: true },
    )
    el.addEventListener(
      'touchmove',
      (e) => {
        const t = e.touches[0]
        if (e.touches.length > 1) this.cancelLongPress()
        else if (t) move(t.clientX, t.clientY)
      },
      { passive: true },
    )
    el.addEventListener('touchend', () => this.cancelLongPress())
    el.addEventListener('touchcancel', () => this.cancelLongPress())
    // 長押しで出るブラウザ標準のコンテキストメニュー/選択を抑止する（Leaflet 側 contextmenu とは別に保険）
    el.addEventListener('contextmenu', (e) => e.preventDefault())
  }

  /** 進行中の長押し判定を取り消す。 */
  private cancelLongPress(): void {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer)
      this.longPressTimer = null
    }
    this.pressStart = null
  }

  /** 長押し確定: 一時ピンで視覚フィードバックを出してコールバックを呼ぶ。 */
  private fireLongPress(coord: LatLng): void {
    this.cancelLongPress()
    this.showPressFeedback(coord)
    this.options.onLongPressLocation(coord)
  }

  /** 長押し地点に一時ピンを出し、数秒後に消す（確定後は目的地ピンに置き換わる）。 */
  private showPressFeedback(coord: LatLng): void {
    this.pressMarker?.remove()
    if (this.pressMarkerTimer !== null) window.clearTimeout(this.pressMarkerTimer)
    this.pressMarker = L.marker([coord.lat, coord.lng], {
      icon: pinIcon('press'),
      interactive: false,
    }).addTo(this.map)
    this.pressMarkerTimer = window.setTimeout(() => {
      this.pressMarker?.remove()
      this.pressMarker = null
      this.pressMarkerTimer = null
    }, 4000)
  }
}

/**
 * CSS だけで描くピンアイコン。画像ファイルに依存しない（Vite バンドルでの欠落を避ける）。
 * 見た目は `styles.css` の `.map-pin` で定義する。
 */
function pinIcon(kind: 'dest' | 'press'): L.DivIcon {
  return L.divIcon({
    className: `map-pin map-pin-${kind}`,
    html: '<span></span>',
    iconSize: [24, 24],
    iconAnchor: [12, 24],
  })
}
