import {
  haversineDistanceMeters,
  outOfChina,
  toGcj02,
  toWgs84
} from "../geo/coord-transform";
import type {
  AmapEntityConfig,
  CoordType,
  EntityLabelMode,
  HaAmapCardConfig,
  HassEntity,
  HomeAssistant,
  ResolvedHaAmapCardConfig,
  TabId
} from "../types/config";

export type MapEntityDomain = "person" | "device_tracker" | "zone";

export interface ParsedMapEntity {
  entityId: string;
  domain: MapEntityDomain;
  displayName: string;
  rawName: string;
  state: string;
  locationLabel: string;
  subtitle: string;
  relativeTime: string;
  lastChanged: string;
  lastUpdated: string;
  hasLocation: boolean;
  wgsLng: number | null;
  wgsLat: number | null;
  gcjLng: number | null;
  gcjLat: number | null;
  isOutsideChina: boolean;
  coordType: CoordType;
  focusZoom: number;
  labelMode: EntityLabelMode;
  gpsAccuracy: number | null;
  entityPicture: string | null;
  icon: string | null;
  batteryLevel: number | null;
  sourceEntityId: string | null;
  isCurrentUser: boolean;
  currentZoneId: string | null;
  radius: number;
  passive: boolean;
  editable: boolean;
  zoneColor: string;
  occupants: ParsedMapEntity[];
  occupantCountText: string;
  rawEntity: HassEntity;
}

export interface ParsedEntitiesSnapshot {
  people: ParsedMapEntity[];
  devices: ParsedMapEntity[];
  zones: ParsedMapEntity[];
  allById: Map<string, ParsedMapEntity>;
  hasStandaloneDevices: boolean;
  availableTabs: TabId[];
}

const DEFAULT_FOCUS_ZOOM = 15;
const DEFAULT_ZONE_RADIUS = 100;
const EXTRA_ZONE_COLORS = ["#5c6bc0", "#26a69a", "#ab47bc", "#ec407a", "#7e57c2"] as const;

export function formatRelativeTimeZh(
  timestamp: string | number | Date | undefined,
  nowMs: number = Date.now()
): string {
  if (timestamp === undefined || timestamp === "") {
    return "";
  }
  const tsMs =
    timestamp instanceof Date
      ? timestamp.getTime()
      : typeof timestamp === "number"
        ? timestamp
        : Date.parse(timestamp);

  if (!Number.isFinite(tsMs)) {
    return "";
  }

  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 5) {
    return "刚刚";
  }
  if (diffSec < 60) {
    return `${diffSec}秒前`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}分钟前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour}小时前`;
  }
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}

function getEntityDomain(entityId: string): MapEntityDomain | null {
  if (entityId.startsWith("person.")) {
    return "person";
  }
  if (entityId.startsWith("device_tracker.")) {
    return "device_tracker";
  }
  if (entityId.startsWith("zone.")) {
    return "zone";
  }
  return null;
}

function normalizeEntityOverrides(
  entities: Array<string | AmapEntityConfig> | undefined
): { order: string[]; overrides: Map<string, AmapEntityConfig> } {
  const order: string[] = [];
  const overrides = new Map<string, AmapEntityConfig>();
  if (!Array.isArray(entities)) {
    return { order, overrides };
  }

  for (const item of entities) {
    if (typeof item === "string") {
      const entityId = item.trim();
      if (entityId && !overrides.has(entityId)) {
        order.push(entityId);
        overrides.set(entityId, { entity: entityId });
      }
      continue;
    }
    if (item && typeof item === "object" && typeof item.entity === "string") {
      const entityId = item.entity.trim();
      if (entityId) {
        if (!overrides.has(entityId)) {
          order.push(entityId);
        }
        overrides.set(entityId, { ...item, entity: entityId });
      }
    }
  }
  return { order, overrides };
}

function extractValidCoordinates(rawEntity: HassEntity): [number, number] | null {
  const lat = rawEntity.attributes?.latitude;
  const lng = rawEntity.attributes?.longitude;
  if (
    typeof lat !== "number"
    || typeof lng !== "number"
    || !Number.isFinite(lat)
    || !Number.isFinite(lng)
    || lat < -90
    || lat > 90
    || lng < -180
    || lng > 180
  ) {
    return null;
  }
  return [lng, lat];
}

function resolveZoneColor(entityId: string, icon: string | null, index: number): string {
  if (entityId === "zone.home" || icon === "mdi:home" || icon === "mdi:home-outline") {
    return "#03a9f4";
  }
  if (
    icon === "mdi:briefcase"
    || icon === "mdi:briefcase-outline"
    || icon === "mdi:office-building"
    || icon === "mdi:domain"
  ) {
    return "#ffb300";
  }
  return EXTRA_ZONE_COLORS[index % EXTRA_ZONE_COLORS.length] ?? "#5c6bc0";
}

function collectLinkedTrackerIds(states: Record<string, HassEntity>): Set<string> {
  const linked = new Set<string>();
  for (const [entityId, rawEntity] of Object.entries(states)) {
    if (!entityId.startsWith("person.")) {
      continue;
    }
    const source = rawEntity.attributes?.source;
    if (typeof source === "string" && source.startsWith("device_tracker.")) {
      linked.add(source);
    }
    const trackers = rawEntity.attributes?.device_trackers;
    if (Array.isArray(trackers)) {
      for (const trackerId of trackers) {
        if (typeof trackerId === "string" && trackerId.startsWith("device_tracker.")) {
          linked.add(trackerId);
        }
      }
    }
  }
  return linked;
}

function compareDisplayName(a: ParsedMapEntity, b: ParsedMapEntity): number {
  const nameCmp = a.displayName.localeCompare(b.displayName, "en", { sensitivity: "base" });
  if (nameCmp !== 0) {
    return nameCmp;
  }
  return a.entityId.localeCompare(b.entityId);
}

function resolveBaseName(hass: HomeAssistant, rawEntity: HassEntity): string {
  if (typeof rawEntity.attributes?.friendly_name === "string" && rawEntity.attributes.friendly_name.trim()) {
    return rawEntity.attributes.friendly_name.trim();
  }
  if (typeof hass.formatEntityName === "function") {
    const formatted = hass.formatEntityName(rawEntity);
    if (formatted.trim()) {
      return formatted.trim();
    }
  }
  return rawEntity.entity_id;
}

function resolveNonZoneLocationLabel(
  hass: HomeAssistant,
  rawEntity: HassEntity,
  currentZone: ParsedMapEntity | null,
  homeZone: ParsedMapEntity | null
): string {
  if (currentZone) {
    return currentZone.displayName;
  }
  if (rawEntity.state === "home") {
    return homeZone?.displayName ?? "家";
  }
  if (rawEntity.state === "not_home") {
    return "离家";
  }
  if (rawEntity.state === "unavailable") {
    return "不可用";
  }
  if (rawEntity.state === "unknown") {
    return "未知";
  }
  if (typeof hass.formatEntityState === "function") {
    const formatted = hass.formatEntityState(rawEntity);
    if (formatted) {
      return formatted;
    }
  }
  return rawEntity.state || "未知";
}

function findContainingZone(
  entity: ParsedMapEntity,
  zones: ParsedMapEntity[]
): ParsedMapEntity | null {
  if (!entity.hasLocation || entity.gcjLng === null || entity.gcjLat === null) {
    return null;
  }

  let bestZone: ParsedMapEntity | null = null;
  for (const zone of zones) {
    if (!zone.hasLocation || zone.gcjLng === null || zone.gcjLat === null) {
      continue;
    }
    const distance = haversineDistanceMeters(
      entity.gcjLng,
      entity.gcjLat,
      zone.gcjLng,
      zone.gcjLat
    );
    if (distance <= zone.radius) {
      if (
        bestZone === null
        || zone.radius < bestZone.radius
        || (zone.radius === bestZone.radius && zone.entityId === "zone.home")
      ) {
        bestZone = zone;
      }
    }
  }
  return bestZone;
}

/**
 * Parses and normalizes Home Assistant person, tracker, and zone states for the map.
 */
export function parseEntities(
  hass: HomeAssistant | undefined,
  config: Pick<HaAmapCardConfig | ResolvedHaAmapCardConfig, "show_all" | "entities"> | undefined,
  nowMs: number = Date.now()
): ParsedEntitiesSnapshot {
  const states = hass?.states ?? {};
  const showAll = config?.show_all ?? true;
  const { order, overrides } = normalizeEntityOverrides(config?.entities);
  const linkedTrackers = collectLinkedTrackerIds(states);
  const currentUserId = hass?.user?.id;

  const candidateIds = showAll ? Object.keys(states) : order;
  const people: ParsedMapEntity[] = [];
  const devices: ParsedMapEntity[] = [];
  const zones: ParsedMapEntity[] = [];
  const allById = new Map<string, ParsedMapEntity>();

  let zoneColorIndex = 0;

  for (const entityId of candidateIds) {
    const rawEntity = states[entityId];
    if (!rawEntity) {
      continue;
    }
    const domain = getEntityDomain(entityId);
    if (!domain) {
      continue;
    }
    if (domain === "device_tracker" && linkedTrackers.has(entityId)) {
      continue;
    }

    const override = overrides.get(entityId);
    const coordType: CoordType = override?.coord_type ?? "auto";
    const rawCoords = extractValidCoordinates(rawEntity);
    const hasLocation = rawCoords !== null;

    let gcjLng: number | null = null;
    let gcjLat: number | null = null;
    let wgsLng: number | null = null;
    let wgsLat: number | null = null;
    let isOutsideChina = false;

    if (rawCoords !== null) {
      const [rawLng, rawLat] = rawCoords;
      [gcjLng, gcjLat] = toGcj02(rawLng, rawLat, coordType);
      [wgsLng, wgsLat] = toWgs84(rawLng, rawLat, coordType);
      isOutsideChina = outOfChina(wgsLng, wgsLat);
    }

    const rawName = resolveBaseName(hass!, rawEntity);
    const isCurrentUser = Boolean(
      domain === "person"
      && currentUserId
      && rawEntity.attributes?.user_id === currentUserId
    );
    const displayName = isCurrentUser ? "我" : (override?.name?.trim() || rawName);
    const icon = typeof rawEntity.attributes?.icon === "string" ? rawEntity.attributes.icon : null;
    const entityPicture =
      typeof rawEntity.attributes?.entity_picture === "string"
        ? rawEntity.attributes.entity_picture
        : null;
    const gpsAccuracy =
      typeof rawEntity.attributes?.gps_accuracy === "number"
      && Number.isFinite(rawEntity.attributes.gps_accuracy)
      && rawEntity.attributes.gps_accuracy >= 0
        ? rawEntity.attributes.gps_accuracy
        : null;
    const batteryLevel =
      typeof rawEntity.attributes?.battery_level === "number"
      && Number.isFinite(rawEntity.attributes.battery_level)
        ? rawEntity.attributes.battery_level
        : null;
    const sourceEntityId =
      typeof rawEntity.attributes?.source === "string" ? rawEntity.attributes.source : null;
    const radius =
      typeof rawEntity.attributes?.radius === "number"
      && Number.isFinite(rawEntity.attributes.radius)
      && rawEntity.attributes.radius > 0
        ? rawEntity.attributes.radius
        : DEFAULT_ZONE_RADIUS;
    const passive = Boolean(rawEntity.attributes?.passive);
    const editable = rawEntity.attributes?.editable !== false;
    const focusZoom = override?.focus_zoom ?? DEFAULT_FOCUS_ZOOM;
    const labelMode: EntityLabelMode =
      override?.label_mode ?? (domain === "person" ? "avatar" : "icon");
    const lastChanged = rawEntity.last_changed || rawEntity.last_updated || "";
    const lastUpdated = rawEntity.last_updated || rawEntity.last_changed || "";
    const relativeTime = formatRelativeTimeZh(lastChanged, nowMs);

    const parsed: ParsedMapEntity = {
      entityId,
      domain,
      displayName,
      rawName,
      state: rawEntity.state,
      locationLabel: "",
      subtitle: "",
      relativeTime,
      lastChanged,
      lastUpdated,
      hasLocation,
      wgsLng,
      wgsLat,
      gcjLng,
      gcjLat,
      isOutsideChina,
      coordType,
      focusZoom,
      labelMode,
      gpsAccuracy,
      entityPicture,
      icon,
      batteryLevel,
      sourceEntityId,
      isCurrentUser,
      currentZoneId: null,
      radius,
      passive,
      editable,
      zoneColor: domain === "zone" ? resolveZoneColor(entityId, icon, zoneColorIndex++) : "#03a9f4",
      occupants: [],
      occupantCountText: "此地无人",
      rawEntity
    };

    allById.set(entityId, parsed);
    if (domain === "person") {
      people.push(parsed);
    } else if (domain === "device_tracker") {
      devices.push(parsed);
    } else {
      zones.push(parsed);
    }
  }

  // Sort zones with zone.home pinned first and remaining zones sorted A-Z.
  zones.sort((a, b) => {
    if (a.entityId === "zone.home" && b.entityId !== "zone.home") {
      return -1;
    }
    if (b.entityId === "zone.home" && a.entityId !== "zone.home") {
      return 1;
    }
    return compareDisplayName(a, b);
  });

  const homeZone = zones.find((zone) => zone.entityId === "zone.home") ?? null;

  for (const person of people) {
    const matchedZone = findContainingZone(person, zones);
    person.currentZoneId = matchedZone?.entityId ?? null;
    if (matchedZone) {
      matchedZone.occupants.push(person);
    }
    person.locationLabel = resolveNonZoneLocationLabel(
      hass ?? { states: {} },
      person.rawEntity,
      matchedZone,
      homeZone
    );
    person.subtitle = person.relativeTime
      ? `${person.locationLabel} · ${person.relativeTime}`
      : person.locationLabel;
  }

  for (const device of devices) {
    const matchedZone = findContainingZone(device, zones);
    device.currentZoneId = matchedZone?.entityId ?? null;
    device.locationLabel = resolveNonZoneLocationLabel(
      hass ?? { states: {} },
      device.rawEntity,
      matchedZone,
      homeZone
    );
    device.subtitle = device.relativeTime
      ? `${device.locationLabel} · ${device.relativeTime}`
      : device.locationLabel;
  }

  for (const zone of zones) {
    zone.occupantCountText = zone.occupants.length === 0 ? "此地无人" : `${zone.occupants.length} 人`;
    zone.locationLabel = zone.occupantCountText;
    zone.subtitle = zone.occupantCountText;
  }

  // Pin current logged-in user first, then located entities, then alphabetical order.
  people.sort((a, b) => {
    if (a.isCurrentUser !== b.isCurrentUser) {
      return a.isCurrentUser ? -1 : 1;
    }
    if (a.hasLocation !== b.hasLocation) {
      return a.hasLocation ? -1 : 1;
    }
    return compareDisplayName(a, b);
  });

  devices.sort((a, b) => {
    if (a.hasLocation !== b.hasLocation) {
      return a.hasLocation ? -1 : 1;
    }
    return compareDisplayName(a, b);
  });

  const hasStandaloneDevices = devices.length > 0;
  const availableTabs: TabId[] = hasStandaloneDevices
    ? ["people", "devices", "zones"]
    : ["people", "zones"];

  return {
    people,
    devices,
    zones,
    allById,
    hasStandaloneDevices,
    availableTabs
  };
}
