/**
 * 純正 Navigate 風の黒背景・4bit グレースケール地図レンダラー（右下コンパクト版）。
 *
 * Even G2 の Micro-LED ディスプレイは黒（輝度 0）が透過し、白（輝度 255）が最大輝度の
 * 緑発光になる。運転中の前方視界を妨げないよう、地図は右下の 160×124 px だけに描く。
 * 本モジュールはオフスクリーン Canvas（160×124 px）に以下を描画する:
 * 1. 無料・API キー不要の OpenStreetMap Japan タイル（`tile.openstreetmap.jp`、フォールバック
 *    `tile.openstreetmap.org`）または Google Static Maps ダークタイルをヘディングアップ／
 *    ノースアップで回転描画
 * 2. 道路色抽出（OSM）または輝度補正（Google ダーク）で背景を完全黒（透過）にし道路網だけを浮かび上がらせる
 * 3. 高輝度のルートポリライン（公共交通機関区間は破線＋駅印）・次ターン強調・目的地ピン
 * 4. 現在地ナビ矢印（進行方向上向き時は画面やや下に配置し前方視界を確保）・コンパス・スケールバー
 * 5. 画像コンテナ 1 枚（160×124。SDK 上限 288×144 以内）へ送る 4bit グレースケール PNG を 1 枚出力
 *
 * 画像 1 枚にしたのは、BLE 転送量を旧 2 枚構成（288×288）の 1/4 以下にして更新遅延を減らすため。
 *
 * 副作用: 地図タイルの画像取得（HTTPS GET）およびオフスクリーン Canvas の生成を行う。
 */
import { latLngToWorldPixel, metersPerPixel, TILE_SIZE } from './geo.ts'
import { buildGoogleStaticMapUrl } from './maps-google.ts'
import { resolveEffectiveMapProvider } from './maps.ts'
import type { AppConfig, GeoFix, LatLng, NavProgress, RoutePlan } from './types.ts'

/** G2 右下ミニマップのサイズ（幅 160 × 高さ 124）。純正 Navigate 風の小型表示。 */
export const MAP_CANVAS_WIDTH = 160
export const MAP_CANVAS_HEIGHT = 124

/** 現在地マーカーの横位置（キャンバス中央）。 */
const ANCHOR_X = MAP_CANVAS_WIDTH / 2

/**
 * ヘディングアップ時の現在地マーカー縦位置。
 * 小さい地図でも進行方向（上側）を広く見せるため、中央(62)より下の 86 へ寄せる。
 */
const HEADING_UP_ANCHOR_Y = 86
/** ノースアップ時は全方位を均等に見るためキャンバス中央に置く。 */
const NORTH_UP_ANCHOR_Y = 62

/** 四隅の L 字コーナーマークの長さ(px)と色。外周のフル枠は圧迫感があるため使わない。 */
const CORNER_MARK_LENGTH = 8
const CORNER_MARK_COLOR = '#555555'

/** Google Static Maps の取得サイズ(px)。160×124 を回転しても覆える最小限に抑えた。 */
const GOOGLE_STATIC_TILE_SIZE = 260

/**
 * 案内中に道路網の輝度へ掛ける倍率。G2 は単色で色分けができないため、
 * 明るさの差でルートを道路から区別する（幹線 136→約 54、細街路 85→約 34）。
 */
const ROAD_DIM_FACTOR_WITH_ROUTE = 0.4

/** ルート線の太さ(px)。拡大時の幹線道路の中でも線として見える幅にする。 */
const ROUTE_LINE_WIDTH = 5
/** ルート線の黒縁込みの太さ(px)。両側 3px の黒で隣の道路と切り離す。 */
const ROUTE_CASING_WIDTH = 11

/** タイルキャッシュの最大保持枚数（メモリ肥大防止）。 */
const MAX_CACHED_TILES = 64

/** 描画に必要な入力状態。 */
export interface MapRenderInput {
  fix: GeoFix
  headingDeg: number
  route: RoutePlan | null
  progress: NavProgress | null
  config: AppConfig
}

/** G2 へ送る 1 枚の PNG バイト列と、差分送信判定用ハッシュ。 */
export interface RenderedMapFrame {
  png: Uint8Array
  hash: number
}

/** 描画した背景タイルの種類。G2 向け黒背景・道路抽出フィルタの切替に使う。 */
type BackgroundTileKind = 'osm-bright' | 'google-dark' | 'none'

/**
 * 無料・API キー不要・CORS 許可の OpenStreetMap タイル URL を返す。
 *
 * CARTO タイルは匿名アクセス時に "API KEY REQUIRED" のプレースホルダー画像を返すため
 * 使用しない（2026-12-20 実画像確認済み）。
 * 第 1 優先は日本向けで高速かつ道路色の分離が鮮明な OpenStreetMap Japan (`osm-bright-ja`)、
 * 失敗時は OpenStreetMap 公式標準タイルへフォールバックする。
 */
function osmPrimaryTileUrl(z: number, x: number, y: number): string {
  return `https://tile.openstreetmap.jp/styles/osm-bright-ja/${z}/${x}/${y}.png`
}

function osmFallbackTileUrl(z: number, x: number, y: number): string {
  return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
}

/**
 * Even G2 用ミニマップをオフスクリーン Canvas で描画し、PNG 1 枚へエンコードするクラス。
 */
export class G2MapRenderer {
  private readonly masterCanvas: HTMLCanvasElement
  private readonly masterCtx: CanvasRenderingContext2D

  private readonly tileCache = new Map<string, HTMLImageElement>()
  private readonly inflightTiles = new Set<string>()
  private readonly failedTiles = new Set<string>()
  private readonly onTileLoaded: () => void

  /**
   * @param onTileLoaded 新しい地図タイルの読込が完了した際に再描画を促すコールバック
   */
  constructor(onTileLoaded: () => void) {
    this.onTileLoaded = onTileLoaded

    this.masterCanvas = createCanvas(MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT)
    this.masterCtx = requireContext2D(this.masterCanvas)
  }

  /**
   * 現在のナビ状態を 160×124 の G2 向けモノクロ地図として描画し、
   * G2 送信用 PNG とプレビュー Canvas 更新を行う。
   *
   * @param input 現在地・方位・ルート・設定
   * @param previewCanvas スマホ画面に緑発光プレビューを映す対象 Canvas（省略可）
   * @returns PNG バイト列と差分判定ハッシュ
   */
  async render(
    input: MapRenderInput,
    previewCanvas?: HTMLCanvasElement | null,
  ): Promise<RenderedMapFrame> {
    const ctx = this.masterCtx
    const { fix, headingDeg, route, progress, config } = input
    const zoom = config.zoom
    const anchorX = ANCHOR_X
    const anchorY = config.orientation === 'heading-up' ? HEADING_UP_ANCHOR_Y : NORTH_UP_ANCHOR_Y
    const rotationRad = config.orientation === 'heading-up' ? (-headingDeg * Math.PI) / 180 : 0
    const centerWorld = latLngToWorldPixel(fix, zoom)

    // 1. 背景を完全黒（G2 透過色）でクリア
    ctx.save()
    ctx.fillStyle = '#000000'
    ctx.fillRect(0, 0, MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT)

    // 2. 地図タイルを現在地アンカー＋回転に合わせて描画
    ctx.save()
    ctx.translate(anchorX, anchorY)
    ctx.rotate(rotationRad)
    const tileKind = this.drawBackgroundTiles(ctx, fix, centerWorld, zoom, config)
    if (tileKind === 'none') {
      this.drawFallbackGrid(ctx)
    }
    ctx.restore()

    // 3. 背景を完全黒（透過）へ落とし、道路網だけを G2 向けの中間輝度へ抽出する
    if (tileKind !== 'none') {
      const roadBrightness = route ? ROAD_DIM_FACTOR_WITH_ROUTE : 1
      enhanceRoadsForG2(ctx, MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT, tileKind, roadBrightness)
    }

    // 4. ルートポリライン・次ターン強調・目的地ピンを高輝度で重畳描画
    ctx.save()
    ctx.translate(anchorX, anchorY)
    ctx.rotate(rotationRad)
    if (route) {
      this.drawRouteOverlay(ctx, route, progress, centerWorld, zoom)
    }
    ctx.restore()

    // 5. 現在地ナビ矢印（純正 Navigate 風のシェブロン）
    const arrowAngleRad =
      config.orientation === 'heading-up' ? 0 : (headingDeg * Math.PI) / 180
    this.drawUserChevron(ctx, anchorX, anchorY, arrowAngleRad)

    // 6. 方位コンパス・スケールバー・四隅コーナーマーク
    this.drawCompass(ctx, rotationRad)
    this.drawScaleBar(ctx, fix.lat, zoom)
    this.drawCornerMarks(ctx)
    ctx.restore()

    // 7. 全体を 4bit グレースケール（16 階調）へ量子化
    quantizeTo4BitGrayscale(ctx, MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT)

    // 8. スマホプレビュー Canvas へ G2 風グリーン発色として転写
    if (previewCanvas) {
      renderGreenHudPreview(this.masterCanvas, previewCanvas)
    }

    // 9. PNG へエンコードしてハッシュを生成
    const png = await canvasToPngBytes(this.masterCanvas)
    return { png, hash: fnv1a32(png) }
  }

  /** OSM タイルまたは Google Static Maps 画像を描画し、未取得タイルは非同期読込を開始する。 */
  private drawBackgroundTiles(
    ctx: CanvasRenderingContext2D,
    fix: LatLng,
    centerWorld: { x: number; y: number },
    zoom: number,
    config: AppConfig,
  ): BackgroundTileKind {
    // Google Static Maps タイル利用が明示的に有効な場合
    if (
      resolveEffectiveMapProvider(config) === 'google' &&
      config.useGoogleStaticMapTiles &&
      config.googleMapsApiKey.trim()
    ) {
      // キャッシュヒット率を上げるため中心座標を粗く丸める（約 50m グリッド）
      const snapLat = Math.round(fix.lat * 2000) / 2000
      const snapLng = Math.round(fix.lng * 2000) / 2000
      const key = `gmap:${zoom}:${snapLat}:${snapLng}`
      const cached = this.tileCache.get(key)
      if (cached) {
        const snapWorld = latLngToWorldPixel({ lat: snapLat, lng: snapLng }, zoom)
        const dx = snapWorld.x - centerWorld.x
        const dy = snapWorld.y - centerWorld.y
        const staticSize = GOOGLE_STATIC_TILE_SIZE
        ctx.drawImage(cached, dx - staticSize / 2, dy - staticSize / 2, staticSize, staticSize)
        return 'google-dark'
      }
      const url = buildGoogleStaticMapUrl(
        { lat: snapLat, lng: snapLng },
        zoom,
        GOOGLE_STATIC_TILE_SIZE,
        config.googleMapsApiKey,
      )
      this.requestTile(key, url)
      // Google Static Maps の読み込み待ち中は無料 OSM タイルで繋ぐ
    }

    // 無料・API キー不要の OpenStreetMap Japan タイル（回転時の角欠けを防ぐため 3×3 範囲）
    const maxTile = Math.pow(2, zoom)
    const centerTileX = Math.floor(centerWorld.x / TILE_SIZE)
    const centerTileY = Math.floor(centerWorld.y / TILE_SIZE)
    let drew = false

    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const tx = ((centerTileX + dx) % maxTile + maxTile) % maxTile
        const ty = centerTileY + dy
        if (ty < 0 || ty >= maxTile) continue

        const key = `osm:${zoom}:${tx}:${ty}`
        const cached = this.tileCache.get(key)
        if (cached) {
          const drawX = (centerTileX + dx) * TILE_SIZE - centerWorld.x
          const drawY = ty * TILE_SIZE - centerWorld.y
          ctx.drawImage(cached, drawX, drawY, TILE_SIZE, TILE_SIZE)
          drew = true
        } else {
          this.requestTile(key, osmPrimaryTileUrl(zoom, tx, ty), osmFallbackTileUrl(zoom, tx, ty))
        }
      }
    }
    return drew ? 'osm-bright' : 'none'
  }

  /** タイル未取得・オフライン時でも方向感覚がわかる控えめな補助グリッドを描く。 */
  private drawFallbackGrid(ctx: CanvasRenderingContext2D): void {
    ctx.strokeStyle = '#333333'
    ctx.lineWidth = 1
    const step = 32
    for (let v = -160; v <= 160; v += step) {
      ctx.beginPath()
      ctx.moveTo(v, -160)
      ctx.lineTo(v, 160)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(-160, v)
      ctx.lineTo(160, v)
      ctx.stroke()
    }
  }

  /** ルート線・公共交通区間・次曲がり角・目的地マーカーを高輝度で描画する。 */
  private drawRouteOverlay(
    ctx: CanvasRenderingContext2D,
    route: RoutePlan,
    progress: NavProgress | null,
    centerWorld: { x: number; y: number },
    zoom: number,
  ): void {
    const project = (pt: LatLng): { x: number; y: number } => {
      const w = latLngToWorldPixel(pt, zoom)
      return { x: w.x - centerWorld.x, y: w.y - centerWorld.y }
    }

    // 1. 全体ルートを黒縁取り＋高輝度白線で描画（道路網とのコントラストを最大化）
    if (route.polyline.length >= 2) {
      const projected = route.polyline.map(project)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      ctx.strokeStyle = '#000000'
      ctx.lineWidth = ROUTE_CASING_WIDTH
      tracePolyline(ctx, projected)
      ctx.stroke()

      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = ROUTE_LINE_WIDTH
      tracePolyline(ctx, projected)
      ctx.stroke()
    }

    // 2. 公共交通機関ステップがある場合は駅位置に四角マーカーと破線アクセントを描く
    for (const step of route.steps) {
      if (!step.transit) continue
      if (step.polyline && step.polyline.length >= 2) {
        const pts = step.polyline.map(project)
        ctx.save()
        ctx.strokeStyle = '#000000'
        ctx.lineWidth = ROUTE_LINE_WIDTH + 1
        ctx.setLineDash([5, 7])
        tracePolyline(ctx, pts)
        ctx.stroke()
        ctx.restore()
      }
      const dep = project(step.startLocation)
      const arr = project(step.endLocation)
      for (const stop of [dep, arr]) {
        ctx.fillStyle = '#000000'
        ctx.fillRect(stop.x - 4, stop.y - 4, 8, 8)
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 1.5
        ctx.strokeRect(stop.x - 3, stop.y - 3, 6, 6)
      }
    }

    // 3. 次の曲がり角をリング強調
    const activeStep = progress ? route.steps[progress.currentStepIndex] : route.steps[0]
    if (activeStep) {
      const turnPt = project(activeStep.endLocation)
      ctx.fillStyle = '#000000'
      ctx.beginPath()
      ctx.arc(turnPt.x, turnPt.y, 5.5, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.arc(turnPt.x, turnPt.y, 4.5, 0, Math.PI * 2)
      ctx.stroke()
    }

    // 4. 目的地ピン（二重丸）
    const destPt = project(route.destination.location)
    ctx.fillStyle = '#000000'
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 7, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 6, 0, Math.PI * 2)
    ctx.stroke()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 2.5, 0, Math.PI * 2)
    ctx.fill()
  }

  /** 純正 Navigate 風のくっきりした現在地シェブロン矢印を描画する。 */
  private drawUserChevron(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    angleRad: number,
  ): void {
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(angleRad)

    // 周囲の視認性を保つ黒ハロー
    ctx.beginPath()
    ctx.moveTo(0, -11)
    ctx.lineTo(8, 9)
    ctx.lineTo(0, 4.5)
    ctx.lineTo(-8, 9)
    ctx.closePath()
    ctx.fillStyle = '#000000'
    ctx.lineWidth = 3
    ctx.strokeStyle = '#000000'
    ctx.stroke()
    ctx.fill()

    // 白発光本体
    ctx.beginPath()
    ctx.moveTo(0, -9)
    ctx.lineTo(6.5, 7.5)
    ctx.lineTo(0, 3.5)
    ctx.lineTo(-6.5, 7.5)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.restore()
  }

  /** 左上に北方位を示す極小コンパス（半径 9px）を描く。 */
  private drawCompass(ctx: CanvasRenderingContext2D, rotationRad: number): void {
    const cx = 17
    const cy = 17
    const r = 9

    ctx.save()
    ctx.fillStyle = '#000000'
    ctx.beginPath()
    ctx.arc(cx, cy, r + 1.5, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = '#999999'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.stroke()

    ctx.translate(cx, cy)
    ctx.rotate(rotationRad)
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(0, -7)
    ctx.lineTo(2.8, -1)
    ctx.lineTo(-2.8, -1)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = '#777777'
    ctx.beginPath()
    ctx.moveTo(0, 7)
    ctx.lineTo(2, 1)
    ctx.lineTo(-2, 1)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }

  /**
   * 左下に現在ズームに応じた地上距離スケールバーを描く。
   * 右下は現在地マーカーと進行方向の視線が集まるため避け、左下に置く。
   */
  private drawScaleBar(ctx: CanvasRenderingContext2D, lat: number, zoom: number): void {
    const mpp = metersPerPixel(lat, zoom)
    const candidates = [20, 50, 100, 200, 500, 1000, 2000]
    // 160px 幅に収まるよう、バー長は 20〜56px の範囲で最初に合う候補を採る
    let chosenMeters = 100
    for (const c of candidates) {
      const px = c / mpp
      if (px >= 20 && px <= 56) {
        chosenMeters = c
        break
      }
    }
    const barPx = Math.max(16, Math.min(60, Math.round(chosenMeters / mpp)))
    const label = chosenMeters >= 1000 ? `${chosenMeters / 1000}km` : `${chosenMeters}m`

    const leftX = 12
    const baseY = MAP_CANVAS_HEIGHT - 8
    const rightX = leftX + barPx

    ctx.save()
    ctx.fillStyle = '#000000'
    ctx.fillRect(leftX - 3, baseY - 14, Math.max(barPx, 28) + 6, 18)

    ctx.strokeStyle = '#dddddd'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(leftX, baseY - 3)
    ctx.lineTo(leftX, baseY)
    ctx.lineTo(rightX, baseY)
    ctx.lineTo(rightX, baseY - 3)
    ctx.stroke()

    ctx.fillStyle = '#dddddd'
    ctx.font = 'bold 9px monospace'
    ctx.textAlign = 'left'
    ctx.fillText(label, leftX, baseY - 5)
    ctx.restore()
  }

  /** 四隅に控えめな L 字マークだけを描く（フル枠は視界を圧迫するため廃止）。 */
  private drawCornerMarks(ctx: CanvasRenderingContext2D): void {
    const w = MAP_CANVAS_WIDTH
    const h = MAP_CANVAS_HEIGHT
    const len = CORNER_MARK_LENGTH
    ctx.save()
    ctx.strokeStyle = CORNER_MARK_COLOR
    ctx.lineWidth = 1
    ctx.beginPath()
    // 各角の「縦棒 + 横棒」。0.5 ずらして 1px 線をにじませない
    for (const [cx, cy, dx, dy] of [
      [0.5, 0.5, 1, 1],
      [w - 0.5, 0.5, -1, 1],
      [0.5, h - 0.5, 1, -1],
      [w - 0.5, h - 0.5, -1, -1],
    ] as const) {
      ctx.moveTo(cx, cy + dy * len)
      ctx.lineTo(cx, cy)
      ctx.lineTo(cx + dx * len, cy)
    }
    ctx.stroke()
    ctx.restore()
  }

  /** タイル画像を非同期取得して LRU キャッシュへ格納する（任意でフォールバック URL を試行）。 */
  private requestTile(key: string, url: string, fallbackUrl?: string): void {
    if (this.inflightTiles.has(key) || this.failedTiles.has(key)) return
    this.inflightTiles.add(key)

    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      this.inflightTiles.delete(key)
      this.putCache(key, img)
      this.onTileLoaded()
    }
    img.onerror = () => {
      this.inflightTiles.delete(key)
      if (fallbackUrl) {
        this.requestTile(key, fallbackUrl)
        return
      }
      this.failedTiles.add(key)
    }
    img.src = url
  }

  private putCache(key: string, img: HTMLImageElement): void {
    if (this.tileCache.size >= MAX_CACHED_TILES) {
      const oldestKey = this.tileCache.keys().next().value
      if (oldestKey) this.tileCache.delete(oldestKey)
    }
    this.tileCache.set(key, img)
  }
}

/**
 * 地図タイルのピクセルを G2 Micro-LED 向けの黒背景＋道路網表現へ変換する。
 *
 * - `osm-bright`: OSM / OSM-JP 標準のカラータイルから、白の細街路と黄〜橙の幹線・高速道路の
 *   色だけを抽出し、背景・公園・川・建物・文字を完全黒（0＝透過）へ落とす。
 * - `google-dark`: 黒背景＋灰道路の Google Static Maps スタイルから道路輝度のみを引き上げる。
 *
 * 上に重ねる白ルート線（255）とのコントラストを保つため、道路輝度は 85〜136 に抑える。
 *
 * @param brightness 道路輝度へ掛ける倍率（0〜1）。案内中は下げてルート線を目立たせる
 */
function enhanceRoadsForG2(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  tileKind: 'osm-bright' | 'google-dark',
  brightness: number,
): void {
  const imageData = ctx.getImageData(0, 0, width, height)
  const d = imageData.data
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i]
    const g = d[i + 1]
    const b = d[i + 2]
    let out = 0

    if (tileKind === 'osm-bright') {
      // 幹線道路・高速道路（黄色・オレンジ系、または OSM 標準のピンク高速）をやや明るく、
      // 一般細街路（純白に近いピクセル）を控えめな輝度で抽出する
      const isMajorRoad = r >= 220 && g >= 135 && r - b >= 45 && g - b >= 20
      const isHighway = r >= 215 && b >= 120 && r - g >= 50 && g <= 165
      const isWhiteRoad = r >= 246 && g >= 246 && b >= 246
      if (isMajorRoad || isHighway) {
        out = 136
      } else if (isWhiteRoad) {
        out = 85
      }
    } else {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b
      if (lum >= 26) {
        const normalized = Math.min(1, (lum - 24) / 70)
        out = Math.round(52 + Math.pow(normalized, 0.75) * 108)
      }
    }

    out = Math.round(out * brightness)
    d[i] = out
    d[i + 1] = out
    d[i + 2] = out
    d[i + 3] = 255
  }
  ctx.putImageData(imageData, 0, 0)
}

/** 256 階調を Even G2 ネイティブの 16 階調（4bit グレースケール）へ量子化する。 */
function quantizeTo4BitGrayscale(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const imageData = ctx.getImageData(0, 0, width, height)
  const d = imageData.data
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
    const level = Math.round(lum / 17) * 17
    d[i] = level
    d[i + 1] = level
    d[i + 2] = level
    d[i + 3] = 255
  }
  ctx.putImageData(imageData, 0, 0)
}

/** グレースケール地図を G2 実機に近い緑発光 HUD 色調でスマホプレビューへ描画する。 */
function renderGreenHudPreview(
  source: HTMLCanvasElement,
  target: HTMLCanvasElement,
): void {
  if (target.width !== source.width || target.height !== source.height) {
    target.width = source.width
    target.height = source.height
  }
  const sCtx = source.getContext('2d')
  const tCtx = target.getContext('2d')
  if (!sCtx || !tCtx) return

  const srcData = sCtx.getImageData(0, 0, source.width, source.height)
  const out = tCtx.createImageData(source.width, source.height)
  const s = srcData.data
  const d = out.data
  for (let i = 0; i < s.length; i += 4) {
    const v = s[i]
    // 黒背景はそのまま暗緑ベースへ、発光ピクセルは G2 のエメラルドグリーン系へ変換
    d[i] = Math.round(v * 0.22)
    d[i + 1] = v
    d[i + 2] = Math.round(v * 0.45)
    d[i + 3] = 255
  }
  tCtx.putImageData(out, 0, 0)
}

function tracePolyline(
  ctx: CanvasRenderingContext2D,
  points: ReadonlyArray<{ x: number; y: number }>,
): void {
  ctx.beginPath()
  ctx.moveTo(points[0].x, points[0].y)
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i].x, points[i].y)
  }
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function requireContext2D(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D canvas context is not available')
  return ctx
}

/** Canvas を PNG バイト列（Uint8Array）へエンコードする。 */
function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode map canvas to PNG'))
          return
        }
        blob
          .arrayBuffer()
          .then((buf) => resolve(new Uint8Array(buf)))
          .catch(reject)
      },
      'image/png',
    )
  })
}

/** BLE 差分送信判定用の高速 32-bit FNV-1a ハッシュ。 */
function fnv1a32(bytes: Uint8Array): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
