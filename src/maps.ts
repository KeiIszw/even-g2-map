/**
 * 地図プロバイダ抽象ファサード。
 *
 * 設定（`config.mapProvider`）に応じて OpenStreetMap（既定）または Google Maps を
 * 呼び分ける。Google Maps が選択されていても API キーが空の場合は自動的に OSM へ
 * フォールバックし、設定不備でも基本ナビが動作するようにする。
 */
import { computeRouteGoogle, searchPlacesGoogle } from './maps-google.ts'
import { computeRouteOsm, reverseGeocodeOsm, searchPlacesOsm } from './maps-osm.ts'
import type { AppConfig, LatLng, MapProvider, PlaceResult, RoutePlan, TravelMode } from './types.ts'

/** 実際にリクエストに使用する地図プロバイダを解決する。 */
export function resolveEffectiveMapProvider(config: AppConfig): MapProvider {
  if (config.mapProvider === 'google' && config.googleMapsApiKey.trim().length > 0) {
    return 'google'
  }
  return 'osm'
}

/** 地図プロバイダの短縮ラベル（G2 HUD ヘッダー表示用）。 */
export function mapProviderShortLabel(provider: MapProvider): string {
  return provider === 'google' ? 'GMAP' : 'OSM'
}

/**
 * 設定済みプロバイダで目的地・場所を検索する。
 *
 * @param query 場所名・駅名・住所
 * @param near 現在地（周辺バイアス用）
 * @param config アプリ設定
 * @param fetchImpl テスト差し替え用 fetch
 * @returns 候補地点一覧
 */
export async function searchPlaces(
  query: string,
  near: LatLng | null,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceResult[]> {
  const provider = resolveEffectiveMapProvider(config)
  if (provider === 'google') {
    return searchPlacesGoogle(query, near, config.googleMapsApiKey, fetchImpl)
  }
  return searchPlacesOsm(query, near, fetchImpl)
}

/**
 * 設定済みプロバイダで出発地から目的地へのルートを計算する。
 *
 * @param origin 出発地座標
 * @param destination 目的地
 * @param mode 移動手段（車・徒歩・自転車・公共交通機関）
 * @param config アプリ設定
 * @param fetchImpl テスト差し替え用 fetch
 * @returns ルート計画
 */
export async function computeRoute(
  origin: LatLng,
  destination: PlaceResult,
  mode: TravelMode,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<RoutePlan> {
  const provider = resolveEffectiveMapProvider(config)
  if (provider === 'google') {
    return computeRouteGoogle(origin, destination, mode, config.googleMapsApiKey, fetchImpl)
  }
  return computeRouteOsm(origin, destination, mode, fetchImpl)
}

/**
 * 地図上で選んだ座標を地点（名称・住所）へ逆引きする。
 *
 * Google の逆ジオコーディングは未実装のため、プロバイダ設定にかかわらず Nominatim（OSM）を使う。
 * 失敗時も座標フォールバックの地点を返すので呼び出し側は例外処理不要。
 *
 * @param coord 逆引きする座標
 * @param _config アプリ設定（将来のプロバイダ分岐用。現状は未使用）
 * @param fetchImpl テスト差し替え用 fetch
 */
export function reverseGeocode(
  coord: LatLng,
  _config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PlaceResult> {
  return reverseGeocodeOsm(coord, fetchImpl)
}
