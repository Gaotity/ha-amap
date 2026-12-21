import { gcj02ToWgs84 } from "../geo/coord-transform";
import type { HomeAssistant } from "../types/config";

export type ZoneEditorMode = "create" | "edit";

export interface ZoneEditorDraft {
  mode: ZoneEditorMode;
  entityId: string | null;
  isHome: boolean;
  name: string;
  icon: string;
  gcjLng: number;
  gcjLat: number;
  radius: number;
  passive: boolean;
  zoneColor: string;
}

export interface SaveZoneResult {
  entityId?: string;
}

const DEFAULT_ZONE_ICON = "mdi:map-marker";
const DEFAULT_ZONE_RADIUS_M = 100;
const MIN_STORAGE_RADIUS_M = 10;
const MIN_HOME_RADIUS_M = 1;
const MAX_ZONE_RADIUS_M = 50_000;

function roundCoord6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function isValidLngLat(lng: number, lat: number): boolean {
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    lng >= -180 &&
    lng <= 180 &&
    lat >= -90 &&
    lat <= 90
  );
}

/**
 * Selects the accent color for a zone draft based on icon or home status.
 */
export function resolveDraftZoneColor(
  isHome: boolean,
  icon: string,
  fallbackColor = "#26a69a",
): string {
  if (isHome || icon === "mdi:home" || icon === "mdi:home-outline") {
    return "#03a9f4";
  }
  if (
    icon === "mdi:briefcase" ||
    icon === "mdi:briefcase-outline" ||
    icon === "mdi:office-building" ||
    icon === "mdi:domain"
  ) {
    return "#ffb300";
  }
  return fallbackColor;
}

/**
 * Converts GCJ-02 map coordinates to WGS-84 coordinates rounded to 6 decimal places.
 */
export function computeDraftWgs84(
  gcjLng: number,
  gcjLat: number,
): { wgsLng: number; wgsLat: number } {
  const [wgsLng, wgsLat] = gcj02ToWgs84(gcjLng, gcjLat);
  return {
    wgsLng: roundCoord6(wgsLng),
    wgsLat: roundCoord6(wgsLat),
  };
}

/**
 * Resolves the Home Assistant storage zone_id from a zone entity_id.
 */
export async function resolveStorageZoneId(
  hass: HomeAssistant,
  entityId: string,
  existingRawName?: string,
): Promise<string> {
  if (typeof hass.callWS !== "function") {
    throw new Error("无法连接 Home Assistant WebSocket 接口。");
  }

  try {
    const reg = await hass.callWS<{ unique_id?: unknown; platform?: unknown }>({
      type: "config/entity_registry/get",
      entity_id: entityId,
    });
    if (
      reg &&
      typeof reg.unique_id === "string" &&
      reg.unique_id.trim().length > 0 &&
      (reg.platform === undefined || reg.platform === "zone")
    ) {
      return reg.unique_id.trim();
    }
  } catch {
    // Fall back to zone/list if entity registry lookup is unavailable.
  }

  try {
    const items = await hass.callWS<Array<{ id?: unknown; name?: unknown }>>({
      type: "zone/list",
    });
    if (Array.isArray(items)) {
      const bySlug = items.find(
        (item) => typeof item?.id === "string" && `zone.${item.id}` === entityId,
      );
      if (bySlug && typeof bySlug.id === "string" && bySlug.id.trim().length > 0) {
        return bySlug.id.trim();
      }
      if (existingRawName && existingRawName.trim()) {
        const target = existingRawName.trim();
        const byName = items.find(
          (item) => typeof item?.name === "string" && item.name.trim() === target,
        );
        if (byName && typeof byName.id === "string" && byName.id.trim().length > 0) {
          return byName.id.trim();
        }
      }
    }
  } catch {
    // Throw the unified error message below.
  }

  throw new Error("无法解析该区域的存储 ID，该区域可能由 YAML 配置。");
}

/**
 * Persists a create or edit zone draft to Home Assistant with WGS-84 coordinates.
 */
export async function saveZoneDraft(
  hass: HomeAssistant | undefined,
  draft: ZoneEditorDraft,
  existingRawName?: string,
): Promise<SaveZoneResult> {
  if (!hass?.user?.is_admin) {
    throw new Error("仅管理员可修改地理围栏。");
  }
  if (typeof hass.callWS !== "function") {
    throw new Error("无法连接 Home Assistant WebSocket 接口。");
  }
  const name = draft.name.trim();
  if (!name) {
    throw new Error("请输入区域名称。");
  }
  if (!isValidLngLat(draft.gcjLng, draft.gcjLat)) {
    throw new Error("区域坐标无效。");
  }

  const { wgsLng, wgsLat } = computeDraftWgs84(draft.gcjLng, draft.gcjLat);
  const rawRadius = Number.isFinite(draft.radius) && draft.radius > 0
    ? draft.radius
    : DEFAULT_ZONE_RADIUS_M;

  if (draft.mode === "edit" && draft.isHome) {
    // Home Assistant config/core/update requires a positive integer radius.
    const radius = Math.max(MIN_HOME_RADIUS_M, Math.min(MAX_ZONE_RADIUS_M, Math.round(rawRadius)));
    await hass.callWS({
      type: "config/core/update",
      location_name: name,
      latitude: wgsLat,
      longitude: wgsLng,
      radius,
    });
    return { entityId: "zone.home" };
  }

  const radius = Math.max(MIN_STORAGE_RADIUS_M, Math.min(MAX_ZONE_RADIUS_M, Math.round(rawRadius)));
  const icon = draft.icon.trim() || DEFAULT_ZONE_ICON;
  const passive = Boolean(draft.passive);

  if (draft.mode === "create") {
    const res = await hass.callWS<{ id?: unknown }>({
      type: "zone/create",
      name,
      latitude: wgsLat,
      longitude: wgsLng,
      radius,
      icon,
      passive,
    });
    return {
      entityId: typeof res?.id === "string" && res.id.trim() ? `zone.${res.id.trim()}` : undefined,
    };
  }

  if (!draft.entityId) {
    throw new Error("缺少要编辑的区域实体 ID。");
  }
  const zoneId = await resolveStorageZoneId(hass, draft.entityId, existingRawName);
  await hass.callWS({
    type: "zone/update",
    zone_id: zoneId,
    name,
    latitude: wgsLat,
    longitude: wgsLng,
    radius,
    icon,
    passive,
  });
  return { entityId: draft.entityId };
}

/**
 * Deletes a storage-backed zone from Home Assistant. Rejects zone.home and non-admins.
 */
export async function deleteStorageZone(
  hass: HomeAssistant | undefined,
  entityId: string,
  existingRawName?: string,
): Promise<void> {
  if (!hass?.user?.is_admin) {
    throw new Error("仅管理员可删除地理围栏。");
  }
  if (entityId === "zone.home") {
    throw new Error("系统默认「家」区域不可删除。");
  }
  if (typeof hass.callWS !== "function") {
    throw new Error("无法连接 Home Assistant WebSocket 接口。");
  }
  const zoneId = await resolveStorageZoneId(hass, entityId, existingRawName);
  await hass.callWS({
    type: "zone/delete",
    zone_id: zoneId,
  });
}
