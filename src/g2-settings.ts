/**
 * G2 の設定画面に出す項目と、その切り替え方を定義するモジュール。
 *
 * 表示文の組み立てと設定値の計算だけを行い、保存・通信・画面更新は呼び出し側（main.ts）が行う。
 * API キーなど文字の入力が必要な設定は、G2 では入力できないためスマホの設定タブで扱う。
 */
import { type CursorListTexts, GESTURE_ICONS, roadOptionLabel } from './g2-ui.ts'
import type { AppConfig } from './types.ts'

/** 設定画面の 1 項目。 */
interface G2SettingItem {
  /** 現在値を含む 1 行の表示文。 */
  label: (config: AppConfig) => string
  /** 選択中に画面の下へ出す説明。 */
  help: string
  /** タップした時に変わる設定だけを返す。 */
  toggle: (config: AppConfig) => Partial<AppConfig>
}

/** 表示順の設定項目。本文領域に 1 項目 1 行で収まるよう 6 件までにする。 */
export const G2_SETTING_ITEMS: readonly G2SettingItem[] = [
  {
    label: (c) => `目的地名: ${c.showDestinationName ? '表示' : '非表示'}`,
    help: '地図画面の到着予想時刻の上に表示',
    toggle: (c) => ({ showDestinationName: !c.showDestinationName }),
  },
  {
    label: (c) => roadOptionLabel('高速', c.avoidHighways),
    help: '車ルートの高速道路',
    toggle: (c) => ({ avoidHighways: !c.avoidHighways }),
  },
  {
    label: (c) => roadOptionLabel('有料', c.avoidTolls),
    help: '車ルートの有料道路',
    toggle: (c) => ({ avoidTolls: !c.avoidTolls }),
  },
  {
    label: (c) => `地図: ${c.mapProvider === 'google' ? 'Google' : 'OpenStreetMap'}`,
    help: '場所とルートの検索に使う地図',
    toggle: (c) => ({ mapProvider: c.mapProvider === 'google' ? 'osm' : 'google' }),
  },
  {
    label: (c) => `地図の向き: ${c.orientation === 'heading-up' ? '進行方向が上' : '北が上'}`,
    help: '地図画面の向き',
    toggle: (c) => ({ orientation: c.orientation === 'heading-up' ? 'north-up' : 'heading-up' }),
  },
  {
    label: (c) => `マイク: ${c.micSource === 'glasses' ? 'メガネ' : 'スマホ'}`,
    help: '音声入力に使うマイク',
    toggle: (c) => ({ micSource: c.micSource === 'glasses' ? 'phone' : 'glasses' }),
  },
]

/**
 * 設定画面の表示内容を組み立てる。
 *
 * @param cursor 選択中の項目の index
 * @param message 説明の代わりに出すお知らせ（切り替えられない理由など）。空なら説明を出す
 */
export function buildG2SettingsTexts(config: AppConfig, cursor: number, message = ''): CursorListTexts {
  return {
    header: `設定  ${GESTURE_ICONS.scroll} 移動  ${GESTURE_ICONS.tap} 切替  ${GESTURE_ICONS.doubleTap} 戻る`,
    body: G2_SETTING_ITEMS.map(
      (item, index) => `${index === cursor ? '▶' : '　'}${item.label(config)}`,
    ).join('\n'),
    footer: message || (G2_SETTING_ITEMS[cursor]?.help ?? ''),
  }
}
