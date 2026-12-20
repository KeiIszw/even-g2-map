#!/usr/bin/env node
/**
 * 個人設定（xangi / Muse エンドポイントの network whitelist や初期キー）を
 * 安全に埋め込んだプライベート検証用 `.ehpk` を生成するスクリプト。
 *
 * 元の `app.json` は書き換えず、一時ディレクトリに生成した `app.configured.json` を
 * 使って `evenhub pack` を実行する。生成後は秘密値を含まない通常ビルドへ戻す。
 *
 * 実行例:
 *   XANGI_CHAT_URL="https://mba6.tailXXXX.ts.net/eveng2/v1/chat/completions" \
 *   XANGI_TOKEN="***" \
 *   MUSE_CHAT_URL="https://muse.example.com/v1/chat/completions" \
 *   GROQ_API_KEY="gsk_***" \
 *   npm run pack:configured -- --output /tmp/even-g2-map-configured.ehpk
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const rootDir = path.resolve(import.meta.dirname, '..')
const appJsonPath = path.join(rootDir, 'app.json')
const args = process.argv.slice(2)

let outputPath = path.join(rootDir, 'even-g2-map-configured.ehpk')
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--output' && args[i + 1]) {
    outputPath = path.resolve(args[i + 1])
    i += 1
  }
}

/** URL 文字列から network.whitelist 用の origin（scheme://host[:port]）を抽出する。 */
function extractOrigin(rawUrl) {
  if (!rawUrl || !rawUrl.trim()) return null
  try {
    const u = new URL(rawUrl.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.origin
  } catch {
    return null
  }
}

const appManifest = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'))
const networkPerm = appManifest.permissions?.find((p) => p.name === 'network')
const whitelist = new Set(networkPerm?.whitelist ?? [])

const urlCandidates = [
  process.env.XANGI_CHAT_URL,
  process.env.MUSE_CHAT_URL,
  process.env.BRIDGE_STT_URL,
  ...(process.env.EXTRA_WHITELIST ?? '').split(','),
]

for (const raw of urlCandidates) {
  const origin = extractOrigin(raw)
  if (origin) whitelist.add(origin)
}
if (networkPerm) {
  networkPerm.whitelist = [...whitelist]
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'even-g2-map-pack-'))
const configuredAppJsonPath = path.join(tmpDir, 'app.configured.json')
fs.writeFileSync(configuredAppJsonPath, `${JSON.stringify(appManifest, null, 2)}\n`)

const buildEnv = {
  ...process.env,
  ...(process.env.XANGI_CHAT_URL ? { VITE_XANGI_CHAT_URL: process.env.XANGI_CHAT_URL } : {}),
  ...(process.env.XANGI_TOKEN ? { VITE_XANGI_TOKEN: process.env.XANGI_TOKEN } : {}),
  ...(process.env.MUSE_CHAT_URL ? { VITE_MUSE_CHAT_URL: process.env.MUSE_CHAT_URL } : {}),
  ...(process.env.MUSE_TOKEN ? { VITE_MUSE_TOKEN: process.env.MUSE_TOKEN } : {}),
  ...(process.env.MUSE_MODEL ? { VITE_MUSE_MODEL: process.env.MUSE_MODEL } : {}),
  ...(process.env.GROQ_API_KEY ? { VITE_GROQ_API_KEY: process.env.GROQ_API_KEY } : {}),
  ...(process.env.GOOGLE_MAPS_API_KEY
    ? { VITE_GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY }
    : {}),
  ...(process.env.BRIDGE_STT_URL ? { VITE_BRIDGE_STT_URL: process.env.BRIDGE_STT_URL } : {}),
  ...(process.env.BRIDGE_STT_TOKEN ? { VITE_BRIDGE_STT_TOKEN: process.env.BRIDGE_STT_TOKEN } : {}),
}

try {
  execFileSync('npm', ['run', 'build'], { cwd: rootDir, env: buildEnv, stdio: 'inherit' })
  execFileSync(
    'npx',
    ['evenhub', 'pack', configuredAppJsonPath, './dist', '--output', outputPath],
    { cwd: rootDir, stdio: 'inherit' },
  )
  console.log(`Packed configured EHPK: ${outputPath}`)
} finally {
  // dist に秘密値が残らないようクリーンな既定ビルドへ戻す
  execFileSync('npm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' })
}
