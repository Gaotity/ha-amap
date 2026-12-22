import type { AMapNamespace } from "../types/amap";

export const ALLOWED_AMAP_PLUGINS = [
  "AMap.MarkerCluster",
  "AMap.CircleEditor",
  "AMap.Geocoder",
  "AMap.Driving",
  "AMap.Walking",
  "AMap.GraspRoad",
  "AMap.PlaceSearch"
] as const;

export type AllowedAmapPlugin = (typeof ALLOWED_AMAP_PLUGINS)[number];

export interface PluginAllowlistContext {
  enableGeocoder: boolean;
  enableZoneEdit: boolean;
  isAdmin: boolean;
  enableRoadSnap?: boolean;
  enablePlaceSearch?: boolean;
}

export type PluginRejectionReason =
  | "not_allowlisted"
  | "geocoder_disabled"
  | "zone_edit_requires_admin"
  | "road_snap_disabled"
  | "place_search_disabled";

export class PluginNotAllowedError extends Error {
  readonly plugin: string;
  readonly reason: PluginRejectionReason;

  constructor(plugin: string, reason: PluginRejectionReason) {
    const detail =
      reason === "not_allowlisted"
        ? `AMap plugin "${plugin}" is not in ALLOWED_AMAP_PLUGINS`
        : reason === "geocoder_disabled"
          ? `AMap plugin "${plugin}" requires enable_geocoder: true`
          : reason === "road_snap_disabled"
            ? `AMap plugin "${plugin}" requires enable_road_snap: true`
            : reason === "place_search_disabled"
              ? `AMap plugin "${plugin}" requires user-triggered place search`
              : `AMap plugin "${plugin}" requires enable_zone_edit: true and admin permissions`;
    super(detail);
    this.name = "PluginNotAllowedError";
    this.plugin = plugin;
    this.reason = reason;
  }
}

export function isAllowedAmapPlugin(plugin: string): plugin is AllowedAmapPlugin {
  return (ALLOWED_AMAP_PLUGINS as readonly string[]).includes(plugin);
}

export function validateRequestedPlugins(
  plugins: readonly string[],
  context: PluginAllowlistContext
): AllowedAmapPlugin[] {
  const unique: AllowedAmapPlugin[] = [];
  const seen = new Set<AllowedAmapPlugin>();

  for (const plugin of plugins) {
    if (!isAllowedAmapPlugin(plugin)) {
      throw new PluginNotAllowedError(plugin, "not_allowlisted");
    }
    if (plugin === "AMap.Geocoder" && !context.enableGeocoder) {
      throw new PluginNotAllowedError(plugin, "geocoder_disabled");
    }
    if (plugin === "AMap.CircleEditor" && !(context.enableZoneEdit && context.isAdmin)) {
      throw new PluginNotAllowedError(plugin, "zone_edit_requires_admin");
    }
    if (
      (plugin === "AMap.Driving" || plugin === "AMap.Walking" || plugin === "AMap.GraspRoad")
      && !context.enableRoadSnap
    ) {
      throw new PluginNotAllowedError(plugin, "road_snap_disabled");
    }
    if (plugin === "AMap.PlaceSearch" && !context.enablePlaceSearch) {
      throw new PluginNotAllowedError(plugin, "place_search_disabled");
    }
    if (!seen.has(plugin)) {
      seen.add(plugin);
      unique.push(plugin);
    }
  }

  return unique;
}

function isPluginLoaded(amap: AMapNamespace, plugin: AllowedAmapPlugin): boolean {
  switch (plugin) {
    case "AMap.MarkerCluster":
      return typeof amap.MarkerCluster === "function";
    case "AMap.CircleEditor":
      return typeof amap.CircleEditor === "function";
    case "AMap.Geocoder":
      return typeof amap.Geocoder === "function";
    case "AMap.Driving":
      return typeof amap.Driving === "function";
    case "AMap.Walking":
      return typeof amap.Walking === "function";
    case "AMap.GraspRoad":
      return typeof amap.GraspRoad === "function";
    case "AMap.PlaceSearch":
      return typeof amap.PlaceSearch === "function";
  }
}

/**
 * Loads only allowlisted and feature-gated AMap plugins.
 */
export async function loadAllowedPlugins(
  amap: AMapNamespace,
  plugins: readonly string[],
  context: PluginAllowlistContext,
  timeoutMs = 15_000
): Promise<void> {
  const validated = validateRequestedPlugins(plugins, context);
  const missing = validated.filter((plugin) => !isPluginLoaded(amap, plugin));
  if (missing.length === 0) {
    return;
  }

  if (typeof amap.plugin !== "function") {
    throw new Error("AMap plugin loader is missing on the AMap namespace");
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new Error(`Timed out while loading AMap plugins: ${missing.join(", ")}`));
    }, timeoutMs);

    amap.plugin(missing, () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}
