import { atom } from "nanostores";
import type {
  HaAmapCardConfig,
  HomeAssistant,
  NavigationProvider,
  SheetSnap,
  TabId,
  ThemeMode,
  ViewMode,
} from "../types/config";

export interface HaAmapIntegrationConfig {
  configured: boolean;
  amap_key?: string;
  security_js_code?: string;
  service_host?: string;
  use_proxy?: boolean;
  sidebar_title?: string;
  theme_mode?: ThemeMode;
  dark_map_style?: string;
  light_map_style?: string;
  view_mode?: ViewMode;
  show_all?: boolean;
  auto_fit?: boolean;
  fit_zones?: boolean;
  show_zone_radius?: boolean;
  cluster_markers?: boolean;
  default_zoom?: number;
  default_tab?: TabId;
  default_sheet_snap?: SheetSnap;
  hours_to_show?: number;
  navigation_provider?: NavigationProvider;
  enable_geocoder?: boolean;
  enable_road_snap?: boolean;
  enable_zone_edit?: boolean;
  geocoder_grid_meters?: number;
  geocoder_daily_cap?: number;
  road_snap_daily_cap?: number;
}

const CACHE_TTL_MS = 5000;

export const $integrationConfig = atom<HaAmapIntegrationConfig | null>(null);

let cachedWs: HomeAssistant["callWS"] | undefined;
let cachedAt = 0;
let cachedPromise: Promise<HaAmapIntegrationConfig | null> | null = null;

function isDefined<T>(value: T | undefined | null): value is T {
  return value !== undefined && value !== null;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Loads shared HA AMap integration defaults through the Home Assistant WebSocket API.
 */
export async function fetchIntegrationConfig(
  hass?: HomeAssistant,
  forceRefresh = false,
): Promise<HaAmapIntegrationConfig | null> {
  const callWS = hass?.callWS;
  if (typeof callWS !== "function") {
    return null;
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedPromise &&
    cachedWs === callWS &&
    now - cachedAt < CACHE_TTL_MS
  ) {
    return cachedPromise;
  }

  cachedWs = callWS;
  cachedAt = now;
  const req = callWS
    .call(hass, { type: "ha_amap/config" })
    .then((result) => {
      const resolved = !result || typeof result !== "object"
        ? null
        : (result as HaAmapIntegrationConfig);
      $integrationConfig.set(resolved);
      return resolved;
    })
    .catch(() => {
      $integrationConfig.set(null);
      return null;
    });

  cachedPromise = req;
  return req;
}

/**
 * Merges integration defaults with explicit card options. Card keys override integration keys.
 */
export function mergeIntegrationWithCardConfig(
  integration: HaAmapIntegrationConfig | null,
  rawCardConfig: HaAmapCardConfig,
): HaAmapCardConfig {
  if (!integration || !integration.configured) {
    return { ...rawCardConfig };
  }

  const merged: HaAmapCardConfig = { ...rawCardConfig };
  const cardHasKey = hasText(rawCardConfig.amap_key);

  if (!cardHasKey) {
    if (hasText(integration.amap_key)) {
      merged.amap_key = integration.amap_key.trim();
    }
    if (!hasText(rawCardConfig.security_js_code)) {
      merged.security_js_code = integration.security_js_code ?? "";
    }
    if (!hasText(rawCardConfig.service_host) && hasText(integration.service_host)) {
      merged.service_host = integration.service_host.trim();
    }
  }

  const defaults: Array<[keyof HaAmapCardConfig, unknown]> = [
    ["theme_mode", integration.theme_mode],
    ["dark_map_style", integration.dark_map_style],
    ["light_map_style", integration.light_map_style],
    ["view_mode", integration.view_mode],
    ["show_all", integration.show_all],
    ["auto_fit", integration.auto_fit],
    ["fit_zones", integration.fit_zones],
    ["show_zone_radius", integration.show_zone_radius],
    ["cluster_markers", integration.cluster_markers],
    ["default_zoom", integration.default_zoom],
    ["default_tab", integration.default_tab],
    ["default_sheet_snap", integration.default_sheet_snap],
    ["hours_to_show", integration.hours_to_show],
    ["navigation_provider", integration.navigation_provider],
    ["enable_geocoder", integration.enable_geocoder],
    ["enable_road_snap", integration.enable_road_snap],
    ["enable_zone_edit", integration.enable_zone_edit],
    ["geocoder_grid_meters", integration.geocoder_grid_meters],
    ["geocoder_daily_cap", integration.geocoder_daily_cap],
    ["road_snap_daily_cap", integration.road_snap_daily_cap],
  ];

  for (const [key, value] of defaults) {
    if (!isDefined(merged[key]) && isDefined(value)) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }

  return merged;
}

/**
 * Clears the cached integration WebSocket result for tests.
 */
export function resetIntegrationConfigCache(): void {
  cachedWs = undefined;
  cachedAt = 0;
  cachedPromise = null;
  $integrationConfig.set(null);
}
