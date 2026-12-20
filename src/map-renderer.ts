/**
 * 純正 Navigate 風の黒背景・4bit グレースケール地図レンダラー。
 *
 * Even G2 の Micro-LED ディスプレイは黒（輝度 0）が透過し、白（輝度 255）が最大輝度の
 * 緑発光になる。本モジュールはオフスクリーン Canvas（288×288 px）に以下を描画する:
 * 1. ラベルなしダーク道路地図タイル（既定: OSM ベース CartoDB Dark Matter No Labels、
 *    設定時: Google Static Maps ダークスタイル）をヘディングアップまたはノースアップで回転描画
 * 2. 黒背景クリップ＋道路強調の輝度補正（視界を遮らない純正 HUD トーン）
 * 3. 高輝度のルートポリライン（公共交通機関区間は破線＋駅印）・次ターン強調・目的地ピン
 * 4. 現在地ナビ矢印（進行方向上向き時は画面やや下に配置し前方視界を確保）・コンパス・スケールバー
 * 5. Even Hub SDK の画像コンテナ上限（288×144）に合わせ、上下 2 枚の 4bit グレースケール PNG へ分割出力
 *
 * 副作用: 地図タイルの画像取得（HTTPS GET）およびオフスクリーン Canvas の生成を行う。
 */
import { latLngToWorldPixel, metersPerPixel, TILE_SIZE } from './geo.ts'
import { buildGoogleStaticMapUrl } from './maps-google.ts'
import { resolveEffectiveMapProvider } from './maps.ts'
import type { AppConfig, GeoFix, LatLng, NavProgress, RoutePlan } from './types.ts'

/** G2 左半分のミニマップ全体サイズ（幅 288 × 高さ 288、上下 2 枚の 288×144 に分割）。 */
export const MAP_CANVAS_WIDTH = 288
export const MAP_CANVAS_HEIGHT = 288
export const MAP_TILE_SLICE_HEIGHT = 144

/** ヘディングアップ時の自車/歩行者マーカー縦位置（前方を広く見るため中央より下へ寄せる）。 */
const HEADING_UP_ANCHOR_Y = 194
const NORTH_UP_ANCHOR_Y = 144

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

/** G2 へ送る上下 2 分割 PNG バイト列と、スマホ画面確認用の緑発光プレビュー出力。 */
export interface RenderedMapFrames {
  topPng: Uint8Array
  bottomPng: Uint8Array
  topHash: number
  bottomHash: number
}

/** CartoDB Dark Matter No Labels のサブドメインをタイル座標で分散する。 */
function cartoDarkTileUrl(z: number, x: number, y: number): string {
  const hosts = ['a', 'b', 'c', 'd'] as const
  const host = hosts[Math.abs(x + y) % hosts.length]
  return `https://${host}.basemaps.cartocdn.com/dark_nolabels/${z}/${x}/${y}.png`
}

/**
 * Even G2 用ミニマップをオフスクリーン Canvas で描画し、上下 2 枚の PNG へ切り出すクラス。
 */
export class G2MapRenderer {
  private readonly masterCanvas: HTMLCanvasElement
  private readonly masterCtx: CanvasRenderingContext2D
  private readonly topCanvas: HTMLCanvasElement
  private readonly topCtx: CanvasRenderingContext2D
  private readonly bottomCanvas: HTMLCanvasElement
  private readonly bottomCtx: CanvasRenderingContext2D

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
    this.topCanvas = createCanvas(MAP_CANVAS_WIDTH, MAP_TILE_SLICE_HEIGHT)
    this.topCtx = requireContext2D(this.topCanvas)
    this.bottomCanvas = createCanvas(MAP_CANVAS_WIDTH, MAP_TILE_SLICE_HEIGHT)
    this.bottomCtx = requireContext2D(this.bottomCanvas)
  }

  /**
   * 現在のナビ状態を 288×288 の G2 向けモノクロ地図として描画し、
   * G2 送信用の上下 PNG とプレビュー Canvas 更新を行う。
   *
   * @param input 現在地・方位・ルート・設定
   * @param previewCanvas スマホ画面に緑発光プレビューを映す対象 Canvas（省略可）
   * @returns 上下 2 分割 PNG バイト列と差分判定ハッシュ
   */
  async render(
    input: MapRenderInput,
    previewCanvas?: HTMLCanvasElement | null,
  ): Promise<RenderedMapFrames> {
    const ctx = this.masterCtx
    const { fix, headingDeg, route, progress, config } = input
    const zoom = config.zoom
    const anchorX = MAP_CANVAS_WIDTH / 2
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
    const drewAnyTile = this.drawBackgroundTiles(ctx, fix, centerWorld, zoom, config)
    if (!drewAnyTile) {
      this.drawFallbackGrid(ctx)
    }
    ctx.restore()

    // 3. 道路網だけを浮かび上がらせ、背景の薄いノイズを完全黒へ落とす G2 向け輝度補正
    enhanceRoadsForG2(ctx, MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT)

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

    // 6. 方位コンパス・スケールバー・外周フレーム
    this.drawCompass(ctx, rotationRad)
    this.drawScaleBar(ctx, fix.lat, zoom)
    this.drawFrameBorder(ctx)
    ctx.restore()

    // 7. 全体を 4bit グレースケール（16 階調）へ量子化
    quantizeTo4BitGrayscale(ctx, MAP_CANVAS_WIDTH, MAP_CANVAS_HEIGHT)

    // 8. スマホプレビュー Canvas へ G2 風グリーン発色として転写
    if (previewCanvas) {
      renderGreenHudPreview(this.masterCanvas, previewCanvas)
    }

    // 9. 上下 288×144 へ分割し PNG バイト列とハッシュを生成
    this.topCtx.clearRect(0, 0, MAP_CANVAS_WIDTH, MAP_TILE_SLICE_HEIGHT)
    this.topCtx.drawImage(
      this.masterCanvas,
      0,
      0,
      MAP_CANVAS_WIDTH,
      MAP_TILE_SLICE_HEIGHT,
      0,
      0,
      MAP_CANVAS_WIDTH,
      MAP_TILE_SLICE_HEIGHT,
    )
    this.bottomCtx.clearRect(0, 0, MAP_CANVAS_WIDTH, MAP_TILE_SLICE_HEIGHT)
    this.bottomCtx.drawImage(
      this.masterCanvas,
      0,
      MAP_TILE_SLICE_HEIGHT,
      MAP_CANVAS_WIDTH,
      MAP_TILE_SLICE_HEIGHT,
      0,
      0,
      MAP_CANVAS_WIDTH,
      MAP_TILE_SLICE_HEIGHT,
    )

    const [topPng, bottomPng] = await Promise.all([
      canvasToPngBytes(this.topCanvas),
      canvasToPngBytes(this.bottomCanvas),
    ])

    return {
      topPng,
      bottomPng,
      topHash: fnv1a32(topPng),
      bottomHash: fnv1a32(bottomPng),
    }
  }

  /** OSM ダークタイルまたは Google Static Maps 画像を描画し、未取得タイルは非同期読込を開始する。 */
  private drawBackgroundTiles(
    ctx: CanvasRenderingContext2D,
    fix: LatLng,
    centerWorld: { x: number; y: number },
    zoom: number,
    config: AppConfig,
  ): boolean {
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
        const staticSize = 420
        ctx.drawImage(cached, dx - staticSize / 2, dy - staticSize / 2, staticSize, staticSize)
        return true
      }
      const url = buildGoogleStaticMapUrl(
        { lat: snapLat, lng: snapLng },
        zoom,
        420,
        config.googleMapsApiKey,
      )
      this.requestTile(key, url)
      // Google Static Maps の読み込み待ち中は無料 OSM ダークタイルで繋ぐ
    }

    // OSM ベース CartoDB Dark Matter No Labels タイル（回転時の角欠けを防ぐため 3×3 範囲）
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
          this.requestTile(key, cartoDarkTileUrl(zoom, tx, ty))
        }
      }
    }
    return drew
  }

  /** タイル未取得・オフライン時でも方向感覚がわかる控えめな補助グリッドを描く。 */
  private drawFallbackGrid(ctx: CanvasRenderingContext2D): void {
    ctx.strokeStyle = '#333333'
    ctx.lineWidth = 1
    const step = 48
    for (let v = -240; v <= 240; v += step) {
      ctx.beginPath()
      ctx.moveTo(v, -240)
      ctx.lineTo(v, 240)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(-240, v)
      ctx.lineTo(240, v)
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
      ctx.lineWidth = 8
      tracePolyline(ctx, projected)
      ctx.stroke()

      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 4.5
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
        ctx.lineWidth = 5
        ctx.setLineDash([6, 6])
        tracePolyline(ctx, pts)
        ctx.stroke()
        ctx.restore()
      }
      const dep = project(step.startLocation)
      const arr = project(step.endLocation)
      for (const stop of [dep, arr]) {
        ctx.fillStyle = '#000000'
        ctx.fillRect(stop.x - 5, stop.y - 5, 10, 10)
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 2
        ctx.strokeRect(stop.x - 4, stop.y - 4, 8, 8)
      }
    }

    // 3. 次の曲がり角をリング強調
    const activeStep = progress ? route.steps[progress.currentStepIndex] : route.steps[0]
    if (activeStep) {
      const turnPt = project(activeStep.endLocation)
      ctx.fillStyle = '#000000'
      ctx.beginPath()
      ctx.arc(turnPt.x, turnPt.y, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 2.5
      ctx.beginPath()
      ctx.arc(turnPt.x, turnPt.y, 6, 0, Math.PI * 2)
      ctx.stroke()
    }

    // 4. 目的地ピン（二重丸）
    const destPt = project(route.destination.location)
    ctx.fillStyle = '#000000'
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 9, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.5
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 8, 0, Math.PI * 2)
    ctx.stroke()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(destPt.x, destPt.y, 3.5, 0, Math.PI * 2)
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
    ctx.moveTo(0, -15)
    ctx.lineTo(11, 12)
    ctx.lineTo(0, 6)
    ctx.lineTo(-11, 12)
    ctx.closePath()
    ctx.fillStyle = '#000000'
    ctx.lineWidth = 4
    ctx.strokeStyle = '#000000'
    ctx.stroke()
    ctx.fill()

    // 白発光本体
    ctx.beginPath()
    ctx.moveTo(0, -12)
    ctx.lineTo(9, 10)
    ctx.lineTo(0, 5)
    ctx.lineTo(-9, 10)
    ctx.closePath()
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.restore()
  }

  /** 左上に北方位を示すコンパクトなコンパスを描く。 */
  private drawCompass(ctx: CanvasRenderingContext2D, rotationRad: number): void {
    const cx = 24
    const cy = 24
    const r = 14

    ctx.save()
    ctx.fillStyle = '#000000'
    ctx.beginPath()
    ctx.arc(cx, cy, r + 2, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = '#999999'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.stroke()

    ctx.translate(cx, cy)
    ctx.rotate(rotationRad)
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(0, -11)
    ctx.lineTo(4, -2)
    ctx.lineTo(-4, -2)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = '#777777'
    ctx.beginPath()
    ctx.moveTo(0, 11)
    ctx.lineTo(3, 2)
    ctx.lineTo(-3, 2)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }

  /** 右下に現在ズームに応じた地上距離スケールバーを描く。 */
  private drawScaleBar(ctx: CanvasRenderingContext2D, lat: number, zoom: number): void {
    const mpp = metersPerPixel(lat, zoom)
    const candidates = [20, 50, 100, 200, 500, 1000, 2000]
    let chosenMeters = 100
    for (const c of candidates) {
      const px = c / mpp
      if (px >= 34 && px <= 88) {
        chosenMeters = c
        break
      }
    }
    const barPx = Math.max(28, Math.min(92, Math.round(chosenMeters / mpp)))
    const label = chosenMeters >= 1000 ? `${chosenMeters / 1000}km` : `${chosenMeters}m`

    const rightX = MAP_CANVAS_WIDTH - 10
    const baseY = MAP_CANVAS_HEIGHT - 10
    const leftX = rightX - barPx

    ctx.save()
    ctx.fillStyle = '#000000'
    ctx.fillRect(leftX - 4, baseY - 17, barPx + 8, 21)

    ctx.strokeStyle = '#dddddd'
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(leftX, baseY - 4)
    ctx.lineTo(leftX, baseY)
    ctx.lineTo(rightX, baseY)
    ctx.lineTo(rightX, baseY - 4)
    ctx.stroke()

    ctx.fillStyle = '#dddddd'
    ctx.font = 'bold 11px monospace'
    ctx.textAlign = 'right'
    ctx.fillText(label, rightX, baseY - 6)
    ctx.restore()
  }

  /** マップ領域の右端・外周に控えめな境界線を描く。 */
  private drawFrameBorder(ctx: CanvasRenderingContext2D): void {
    ctx.save()
    ctx.strokeStyle = '#555555'
    ctx.lineWidth = 1
    ctx.strokeRect(0.5, 0.5, MAP_CANVAS_WIDTH - 1, MAP_CANVAS_HEIGHT - 1)
    ctx.restore()
  }

  /** タイル画像を非同期取得して LRU キャッシュへ格納する。 */
  private requestTile(key: string, url: string): void {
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
 * ダーク地図タイルのピクセル輝度を G2 Micro-LED 向けに最適化する。
 *
 * 背景の暗いグレー（建物・地面・水域）を完全黒（0）へ落とし、
 * 道路ピクセルだけを適度な中間輝度（64〜160）へ引き上げることで、
 * 上に重ねる白ルート線（255）と明確なコントラスト差を作る。
 */
function enhanceRoadsForG2(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const imageData = ctx.getImageData(0, 0, width, height)
  const d = imageData.data
  for (let i = 0; i < d.length; i += 4) {
    // BT.601 輝度計算
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
    let out = 0
    if (lum >= 26) {
      // CartoDB Dark Matter の道路は輝度 30〜95 付近に集中するためガンマ補正で視認性を上げる
      const normalized = Math.min(1, (lum - 24) / 70)
      out = Math.round(52 + Math.pow(normalized, 0.75) * 108)
    }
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
