/**
 * AI バックエンド（xangi / Muse / OpenAI 互換）クライアントとナビ指示抽出器。
 *
 * トークウィンドウでの汎用会話と、音声・テキストからの目的地設定および移動手段切替を担う。
 *
 * 設計上の前提:
 * - xangi-even-g2 bridge の `/v1/chat/completions` は `stream: false` 専用かつ最終 user
 *   メッセージのみを参照する仕様（bridge/even_g2_bridge.py 実物確認済み）のため、
 *   `inlineSystemContext: true` のプロファイルではナビ指示ガイドを user 本文へ簡潔に前置する。
 * - Muse や汎用 OpenAI 互換エンドポイントでは通常の `system` ロール＋会話履歴を送る。
 *
 * 副作用: 設定された AI バックエンドへ HTTP POST を行う。
 */
import { getActiveBackendProfile, normalizeChatEndpointUrl, travelModeLabel } from './config.ts'
import type { AppConfig, ChatMessage, GeoFix, NavIntent, RoutePlan, TravelMode } from './types.ts'

/** 会話送信時にバックエンドへ渡す直近メッセージ件数上限（コンテキスト肥大防止）。 */
const MAX_HISTORY_MESSAGES = 10

/** ナビ状態の要約情報（AI に現在地や案内中ルートを共有するため）。 */
export interface NavContextSnapshot {
  fix: GeoFix | null
  route: RoutePlan | null
  travelMode: TravelMode
}

/** AI 応答の解析結果。表示用テキストと、抽出されたナビ操作コマンド（あれば）を分離する。 */
export interface ChatReplyResult {
  replyText: string
  navIntent?: NavIntent
  rawText: string
}

/** AI へ渡すシステム指示文を組み立てる。 */
export function buildNavSystemPrompt(context: NavContextSnapshot): string {
  const locText = context.fix
    ? `現在地: 緯度${context.fix.lat.toFixed(5)}, 経度${context.fix.lng.toFixed(5)}`
    : '現在地: 未取得'
  const routeText = context.route
    ? `案内中: ${context.route.destination.name} (${travelModeLabel(context.route.mode)})`
    : '案内中: なし'

  return [
    'あなたは Even G2 スマートグラスのナビ＆会話アシスタントです。返答はメガネで見やすいよう日本語で簡潔（1〜4行程度）に答えてください。',
    `現在の状態: ${locText} / 移動手段: ${travelModeLabel(context.travelMode)} / ${routeText}`,
    '雑談や一般的な質問にはそのまま親切に答えてください。',
    'ユーザーが目的地への案内・ルート検索・移動手段変更・案内終了を求めた場合は、通常の短い返答の末尾に必ず次の1行タグだけを追加してください:',
    '[NAV_JSON]{"action":"navigate","destination":"具体的な施設名や住所","mode":"walking|driving|cycling|transit"}[/NAV_JSON]',
    '「高速なし/一般道/下道」なら "avoidHighways":true、「有料道路なし/無料道路」なら "avoidTolls":true を navigate に加えてください（高速ありは false、指定なしは省略）。',
    '移動手段の指定がない場合は mode を省略可。移動手段変更のみは {"action":"change_mode","mode":"..."}、案内終了は {"action":"stop"} を使ってください。',
  ].join('\n')
}

/**
 * 設定済み AI バックエンドへ会話を送信し、返答と抽出されたナビ指示を返す。
 *
 * @param userText ユーザーの発話または入力文
 * @param history これまでの会話履歴（今回発話を含まない）
 * @param context 現在の位置・ルート・移動手段スナップショット
 * @param config アプリ設定
 * @param fetchImpl テスト差し替え用の fetch 実装
 * @returns 表示用返答テキストと任意のナビコマンド
 */
export async function sendChatMessage(
  userText: string,
  history: readonly ChatMessage[],
  context: NavContextSnapshot,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatReplyResult> {
  const profile = getActiveBackendProfile(config)
  const endpoint = normalizeChatEndpointUrl(profile.endpointUrl)
  if (!endpoint) {
    throw new Error(
      `AIバックエンド (${config.activeBackend}) の URL が未設定です。設定タブで入力してください。`,
    )
  }

  const systemPrompt = buildNavSystemPrompt(context)
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = []

  if (profile.inlineSystemContext) {
    // xangi-even-g2 の /v1/chat/completions は最終 user メッセージのみを処理するため、
    // コンテキストと出力タグ規約をユーザー本文へ簡潔に同梱する。
    const compactPrompt = [
      `[G2ナビ状況: ${context.fix ? `${context.fix.lat.toFixed(4)},${context.fix.lng.toFixed(4)}` : '位置未取得'} / 移動:${travelModeLabel(context.travelMode)}${context.route ? ` / 目的地:${context.route.destination.name}` : ''}]`,
      'ナビ目的地設定・移動手段変更・終了の依頼なら返答末尾に [NAV_JSON]{"action":"navigate","destination":"場所名","mode":"walking|driving|cycling|transit"}[/NAV_JSON]（変更はchange_mode、終了はstop）を1行付与してください。通常会話はそのまま簡潔に答えてください。',
      '',
      userText.trim(),
    ].join('\n')
    messages.push({ role: 'user', content: compactPrompt })
  } else {
    messages.push({ role: 'system', content: systemPrompt })
    const recent = history.slice(-MAX_HISTORY_MESSAGES)
    for (const item of recent) {
      messages.push({ role: item.role, content: item.content })
    }
    messages.push({ role: 'user', content: userText.trim() })
  }

  const payload: Record<string, unknown> = {
    messages,
    stream: false,
  }
  if (profile.model) {
    payload.model = profile.model
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (profile.apiKey) {
    headers.Authorization = `Bearer ${profile.apiKey}`
  }

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    let detail = response.statusText
    try {
      detail = (await response.text()).slice(0, 180) || detail
    } catch {
      // 読み込み失敗時は statusText を使う
    }
    throw new Error(`AIバックエンドエラー (HTTP ${response.status}): ${detail}`)
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string }; text?: string }>
    output_text?: string
    reply?: { content?: string }
  }

  const rawText = extractReplyContent(json)
  if (!rawText) {
    throw new Error('AIバックエンドから空の応答が返りました。')
  }

  const parsed = parseNavIntentFromReply(rawText)
  // AI がタグを付け忘れた場合でも、ユーザー発話が明示的なナビ命令なら補助抽出する
  const fallbackIntent = parsed.navIntent ?? parseDirectVoiceCommand(userText)
  return {
    replyText: parsed.replyText,
    navIntent: fallbackIntent,
    rawText,
  }
}

/** OpenAI Chat Completions / Responses / 独自 JSON の応答テキストを吸収して取り出す。 */
function extractReplyContent(json: {
  choices?: Array<{ message?: { content?: string }; text?: string }>
  output_text?: string
  reply?: { content?: string }
}): string {
  const fromChoice = json.choices?.[0]?.message?.content ?? json.choices?.[0]?.text
  if (typeof fromChoice === 'string' && fromChoice.trim()) return fromChoice.trim()
  if (typeof json.output_text === 'string' && json.output_text.trim()) {
    return json.output_text.trim()
  }
  if (typeof json.reply?.content === 'string' && json.reply.content.trim()) {
    return json.reply.content.trim()
  }
  return ''
}

/**
 * AI 応答本文から `[NAV_JSON]...[/NAV_JSON]` タグを抽出し、表示用のクリーンな本文と分離する。
 *
 * 例:
 *   "東京駅まで車で案内します。\n[NAV_JSON]{\"action\":\"navigate\",\"destination\":\"東京駅\",\"mode\":\"driving\"}[/NAV_JSON]"
 *
 * @param rawText AI の生応答テキスト
 * @returns 表示本文と抽出コマンド
 */
export function parseNavIntentFromReply(rawText: string): {
  replyText: string
  navIntent?: NavIntent
} {
  // `[NAV_JSON]{...}[/NAV_JSON]` またはコードフェンス内 JSON を検出する。
  // xangi が画面用に付ける返信候補タグは表示しない
  rawText = rawText.replace(/<xangi_reply_suggestions>[\s\S]*?(?:<\/xangi_reply_suggestions>|$)/g, '')
  const tagRegex = /\[NAV_JSON\]\s*(\{[\s\S]*?\})\s*\[\/NAV_JSON\]/i
  const match = rawText.match(tagRegex)
  if (!match) {
    return { replyText: rawText.trim() }
  }

  const cleaned = rawText.replace(tagRegex, '').trim()
  const intent = validateNavIntentJson(match[1])
  return {
    replyText: cleaned || formatFallbackReply(intent),
    navIntent: intent,
  }
}

/**
 * AI バックエンド未設定時やタグ欠落時のフォールバックとして、日本語の直接的なナビ音声命令を解析する。
 *
 * 例:
 * - "東京駅まで車で行きたい" -> { action: 'navigate', destination: '東京駅', mode: 'driving' }
 * - "渋谷駅に案内して" -> { action: 'navigate', destination: '渋谷駅' }
 * - "自転車に変更して" -> { action: 'change_mode', mode: 'cycling' }
 * - "ナビ終了" -> { action: 'stop' }
 *
 * @param utterance ユーザーのテキスト発話
 * @returns 明確なナビ命令に該当した場合の NavIntent、一般会話なら undefined
 */
export function parseDirectVoiceCommand(utterance: string): NavIntent | undefined {
  const text = utterance.trim().replace(/[。、！!？?]+$/g, '')
  if (!text) return undefined

  // 1. 案内終了コマンド
  if (/(ナビ|案内|ルート).*(終了|中止|停止|やめ|キャンセル)|^(終了|案内終了|ナビ終了)$/.test(text)) {
    return { action: 'stop' }
  }

  // 道路種別の指定（「高速なしで」等）は目的地文字列に混ざらないよう先に取り除く
  const { cleaned: textWithoutRoadPhrases, ...roadOptions } = extractRoadOptions(text)
  const detectedMode = detectTravelModeFromText(text)

  // 2. 目的地指定パターン（「<場所>まで〜」「<場所>へ案内〜」「目的地を<場所>に〜」）
  // 例: "新宿駅まで電車で行きたい" / "東京タワーに案内して" / "目的地を渋谷駅に設定"
  const destPatterns: RegExp[] = [
    /^目的地(?:を|は)(.+?)(?:に|へ)(?:設定|変更|して|案内)/,
    /^(?:車で|徒歩で|歩きで|歩いて|自転車で|チャリで|電車で|バスで|公共交通機関で|公共交通で)?(.+?)(?:まで|へ|に)(?:車で|徒歩で|歩きで|歩いて|自転車で|チャリで|電車で|バスで|公共交通機関で|公共交通で)?(?:案内|ナビ|ルート|行きたい|行って|向かいたい|経路)/,
    /^(.+?)(?:への|までの)(?:ルート|経路|行き方|ナビ)/,
    // 動詞を省いた短い言い方。例: "横浜駅まで車で" / "東京駅まで"
    /^(.+?)(?:まで|(?:まで|へ|に)(?:車|徒歩|歩き|自転車|チャリ|電車|バス|公共交通機関|公共交通)で)$/,
  ]

  for (const pattern of destPatterns) {
    const m = textWithoutRoadPhrases.match(pattern)
    if (m?.[1]) {
      const cleanedDest = stripModePhrases(m[1]).trim()
      if (cleanedDest.length >= 2 && !isPronounOnly(cleanedDest)) {
        return {
          action: 'navigate',
          destination: cleanedDest,
          ...(detectedMode ? { mode: detectedMode } : {}),
          ...roadOptions,
        }
      }
    }
  }

  // 3. 移動手段だけの変更コマンド（「車に変更」「徒歩に変更して」「電車に切り替えて」）
  if (
    detectedMode &&
    /(変更|切替|切り替|にして|モード|で行く|で行きたい)/.test(text) &&
    text.length <= 24
  ) {
    return { action: 'change_mode', mode: detectedMode }
  }

  return undefined
}

/** 目的地とみなす発話の最大文字数。これを超える長文は雑談・相談の可能性が高い。 */
const DEFAULT_NAV_MAX_CHARS = 24

/** 目的地とみなす発話の最小文字数（1 文字の相槌「はい」等を除外する）。 */
const DEFAULT_NAV_MIN_CHARS = 2

/**
 * AI バックエンド未設定時の「ナビ専用デフォルトモード」用の発話解析。
 *
 * まず `parseDirectVoiceCommand` の明確な命令を採用し、それに当たらない場合でも、
 * 短くて疑問・挨拶・依頼文でない発話（「東京駅」「近くのコンビニ」）は場所名とみなして
 * 目的地検索へ繋げる。誤爆（雑談を地名検索してしまう）より取りこぼしの方が害が小さいため、
 * 疑問語・疑問文末・挨拶・助詞で終わる文は除外する。
 *
 * 例:
 * - "東京駅" -> { action: 'navigate', destination: '東京駅' }
 * - "近くのコンビニ" -> { action: 'navigate', destination: '近くのコンビニ' }
 * - "今日の天気は？" -> undefined
 * - "こんにちは" -> undefined
 *
 * @param utterance ユーザーのテキスト発話
 * @returns 目的地/移動変更/終了として扱える NavIntent。雑談・質問なら undefined
 */
export function parseDefaultNavFallback(utterance: string): NavIntent | undefined {
  const direct = parseDirectVoiceCommand(utterance)
  if (direct) return direct

  const raw = utterance.trim()
  // 末尾の句読点を除いた本文。疑問符付きは疑問文として扱うため、除去前に判定する
  if (/[？?]\s*$/.test(raw)) return undefined
  const cleaned = raw.replace(/[。、！!\s]+$/g, '').trim()
  if (cleaned.length < DEFAULT_NAV_MIN_CHARS || cleaned.length > DEFAULT_NAV_MAX_CHARS) {
    return undefined
  }
  // 改行や文を区切る句読点を含むものは複文＝会話とみなす
  if (/[\n。、]/.test(cleaned)) return undefined
  // 疑問文末（「〜ですか」「〜教えて」等）・依頼/断り・挨拶は場所名ではない
  if (
    /(か|ですか|ますか|でしょうか|かな|教えて|ください|下さい|ありがとう|お願い|お願いします|です|ます|でした|ました|だよ|ですね|だね)$/.test(
      cleaned,
    )
  ) {
    return undefined
  }
  if (
    /^(こんにちは|こんばんは|おはよう|はい|いいえ|ありがとう|了解|ok|okay|hello|hi|テスト|test|ヘルプ|help)/i.test(
      cleaned,
    )
  ) {
    return undefined
  }
  // 疑問詞を含む発話（「今日の天気は」「なんで〜」）は場所名ではない
  if (/(何|なに|なぜ|どう|どこ|いつ|だれ|誰|いくつ|どれ|天気|ニュース|意味)/.test(cleaned)) {
    return undefined
  }
  if (isPronounOnly(cleaned)) return undefined

  return { action: 'navigate', destination: cleaned }
}

/**
 * 高速道路・有料道路の指定フレーズ。上から順に評価し、値は設定へ反映する真偽
 * （true = 避ける / false = 使う）。助詞「で」「に」まで含めて取り除けるようにしている。
 * 例: "高速なしで" "高速道路を使わずに" "一般道で" "下道で" "有料道路なしで" "無料道路で" "高速ありで"
 */
const ROAD_OPTION_PATTERNS: ReadonlyArray<{
  key: 'avoidHighways' | 'avoidTolls'
  value: boolean
  pattern: RegExp
}> = [
  { key: 'avoidHighways', value: false, pattern: /高速(?:道路)?(?:あり|有り|を使(?:って|う|用))(?:で|に)?/ },
  {
    key: 'avoidHighways',
    value: true,
    pattern: /(?:高速(?:道路)?(?:は|を)?(?:使わ(?:ない|ず)|使用しない|なし|無し|抜き|避け(?:て|る)?)|一般道|下道)(?:のみ|だけ)?(?:で|に)?/,
  },
  { key: 'avoidTolls', value: false, pattern: /有料(?:道路)?(?:あり|有り|を使(?:って|う|用))(?:で|に)?/ },
  {
    key: 'avoidTolls',
    value: true,
    pattern: /(?:有料(?:道路)?(?:は|を)?(?:使わ(?:ない|ず)|使用しない|なし|無し|抜き|避け(?:て|る)?)|無料(?:の)?道路)(?:のみ|だけ)?(?:で|に)?/,
  },
]

/**
 * 発話から高速・有料道路の指定を抽出し、その語句を除いた本文も返す。
 * 指定が無い項目は戻り値に含めない（＝現在の設定を変えない）。
 */
function extractRoadOptions(text: string): {
  cleaned: string
  avoidHighways?: boolean
  avoidTolls?: boolean
} {
  let cleaned = text
  const result: { avoidHighways?: boolean; avoidTolls?: boolean } = {}
  for (const { key, value, pattern } of ROAD_OPTION_PATTERNS) {
    if (pattern.test(cleaned)) {
      result[key] = value
      cleaned = cleaned.replace(pattern, '')
    }
  }
  return { cleaned: cleaned.trim(), ...result }
}

/** 日本語テキストから移動手段キーワードを検出する。 */
export function detectTravelModeFromText(text: string): TravelMode | undefined {
  if (/(公共交通|電車|バス|地下鉄|列車|乗換|乗り換え|transit)/i.test(text)) return 'transit'
  if (/(自転車|チャリ|サイクリング|バイク|cycling|bike)/i.test(text)) return 'cycling'
  if (/(車で|車に|自動車|ドライブ|運転|driving|car)/i.test(text)) return 'driving'
  if (/(徒歩|歩き|歩いて|ウォーキング|walking|walk)/i.test(text)) return 'walking'
  return undefined
}

/** 目的地候補文字列の先頭・末尾に混ざった移動手段語や助詞を取り除く。 */
function stripModePhrases(raw: string): string {
  return raw
    .replace(/^(?:車で|自動車で|徒歩で|歩きで|歩いて|自転車で|チャリで|電車で|バスで|公共交通機関で|公共交通で)/, '')
    .replace(/(?:車で|自動車で|徒歩で|歩きで|歩いて|自転車で|チャリで|電車で|バスで|公共交通機関で|公共交通で)$/, '')
    .replace(/^(?:ここから|現在地から|今いる場所から)/, '')
    .trim()
}

/** 「そこ」「あそこ」など場所名として検索できない指示語のみか判定する。 */
function isPronounOnly(text: string): boolean {
  return /^(そこ|あそこ|ここ|それ|あれ)$/.test(text)
}

/** JSON 文字列を検証し、安全な NavIntent オブジェクトへ変換する。 */
function validateNavIntentJson(jsonText: string): NavIntent | undefined {
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>
    const action = parsed.action
    if (action !== 'navigate' && action !== 'change_mode' && action !== 'stop') {
      return undefined
    }
    const mode = normalizeTravelMode(parsed.mode)
    if (action === 'stop') {
      return { action: 'stop' }
    }
    if (action === 'change_mode') {
      return mode ? { action: 'change_mode', mode } : undefined
    }
    const destination =
      typeof parsed.destination === 'string' ? parsed.destination.trim() : ''
    if (!destination) return undefined
    return {
      action: 'navigate',
      destination,
      ...(mode ? { mode } : {}),
      ...(typeof parsed.avoidHighways === 'boolean' ? { avoidHighways: parsed.avoidHighways } : {}),
      ...(typeof parsed.avoidTolls === 'boolean' ? { avoidTolls: parsed.avoidTolls } : {}),
    }
  } catch {
    return undefined
  }
}

/** 外部から来た文字列を正規の TravelMode へマップする。 */
function normalizeTravelMode(value: unknown): TravelMode | undefined {
  if (typeof value !== 'string') return undefined
  const lower = value.trim().toLowerCase()
  if (lower === 'walking' || lower === 'walk' || lower === 'foot') return 'walking'
  if (lower === 'driving' || lower === 'drive' || lower === 'car') return 'driving'
  if (lower === 'cycling' || lower === 'bicycle' || lower === 'bike') return 'cycling'
  if (lower === 'transit' || lower === 'public_transit' || lower === 'train') return 'transit'
  return undefined
}

/** AI 本文が空でタグのみ返った場合のフォールバック文を生成する。 */
function formatFallbackReply(intent?: NavIntent): string {
  if (!intent) return '了解しました。'
  if (intent.action === 'stop') return '案内を終了します。'
  if (intent.action === 'change_mode' && intent.mode) {
    return `移動手段を${travelModeLabel(intent.mode)}に変更します。`
  }
  if (intent.action === 'navigate' && intent.destination) {
    const modeSuffix = intent.mode ? `（${travelModeLabel(intent.mode)}）` : ''
    return `${intent.destination}${modeSuffix}へのルートを検索します。`
  }
  return '了解しました。'
}
