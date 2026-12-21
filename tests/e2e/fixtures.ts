import type { HaAmapCardConfig, HassEntity, HomeAssistant, SheetSnap, TabId } from "../../src/types/config";

export interface HarnessOptions {
  layout: "panel" | "grid";
  height: number;
  theme: "dark" | "light";
  withDevices: boolean;
  isAdmin: boolean;
  missingKey: boolean;
  failInitCount: number;
  overLimit: boolean;
  manyPeople: boolean;
  defaultTab: TabId;
  defaultSheetSnap: SheetSnap;
  clusterMarkers: boolean;
  hoursToShow: number;
  enableGeocoder: boolean;
  enableRoadSnap: boolean;
  enableZoneEdit: boolean;
  withReadonlyZone: boolean;
  geocoderDailyCap: number;
  geocoderGridMeters: number;
}

export const DEFAULT_HARNESS_OPTIONS: HarnessOptions = {
  layout: "panel",
  height: 844,
  theme: "dark",
  withDevices: false,
  isAdmin: true,
  missingKey: false,
  failInitCount: 0,
  overLimit: false,
  manyPeople: false,
  defaultTab: "people",
  defaultSheetSnap: "half",
  clusterMarkers: true,
  hoursToShow: 24,
  enableGeocoder: false,
  enableRoadSnap: false,
  enableZoneEdit: false,
  withReadonlyZone: false,
  geocoderDailyCap: 100,
  geocoderGridMeters: 100,
};

function makeAvatarDataUrl(initials: string, bg: string, fg = "#ffffff"): string {
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">`,
    `<rect width="80" height="80" rx="18" fill="${bg}"/>`,
    `<circle cx="40" cy="30" r="14" fill="${fg}" fill-opacity="0.24"/>`,
    `<text x="40" y="49" text-anchor="middle" font-family="system-ui, sans-serif" font-size="26" font-weight="700" fill="${fg}">${initials}</text>`,
    `</svg>`,
  ].join("");
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function isoAt(nowMs: number, offsetMs: number): string {
  return new Date(nowMs - offsetMs).toISOString();
}

/**
 * Parses URL query parameters into normalized harness options.
 */
export function parseHarnessOptionsFromSearch(search: string): HarnessOptions {
  const params = new URLSearchParams(search);
  const layoutParam = params.get("layout");
  const themeParam = params.get("theme");
  const tabParam = params.get("tab");
  const snapParam = params.get("snap");
  const heightRaw = Number(params.get("height"));
  const failInitRaw = Number(params.get("failInitCount"));
  const hoursRaw = params.has("hoursToShow") ? Number(params.get("hoursToShow")) : Number.NaN;
  const capRaw = params.has("geocoderDailyCap") ? Number(params.get("geocoderDailyCap")) : Number.NaN;
  const gridRaw = params.has("geocoderGridMeters") ? Number(params.get("geocoderGridMeters")) : Number.NaN;

  return {
    layout: layoutParam === "grid" ? "grid" : "panel",
    height: Number.isFinite(heightRaw) && heightRaw > 0 ? heightRaw : layoutParam === "grid" ? 280 : 844,
    theme: themeParam === "light" ? "light" : "dark",
    withDevices: params.get("withDevices") === "1",
    isAdmin: params.get("isAdmin") !== "0",
    missingKey: params.get("missingKey") === "1",
    failInitCount: Number.isFinite(failInitRaw) && failInitRaw > 0 ? Math.floor(failInitRaw) : 0,
    overLimit: params.get("overLimit") === "1",
    manyPeople: params.get("manyPeople") === "1",
    defaultTab: tabParam === "devices" || tabParam === "zones" ? tabParam : "people",
    defaultSheetSnap: snapParam === "collapsed" || snapParam === "full" ? snapParam : "half",
    clusterMarkers: params.get("cluster") !== "0",
    hoursToShow: Number.isFinite(hoursRaw) && hoursRaw >= 0 ? hoursRaw : 24,
    enableGeocoder: params.get("enableGeocoder") === "1",
    enableRoadSnap: params.get("enableRoadSnap") === "1",
    enableZoneEdit: params.get("enableZoneEdit") === "1",
    withReadonlyZone: params.get("withReadonlyZone") === "1",
    geocoderDailyCap: Number.isFinite(capRaw) && capRaw >= 0 ? capRaw : 100,
    geocoderGridMeters: Number.isFinite(gridRaw) && gridRaw >= 10 ? gridRaw : 100,
  };
}

function buildMockEntityHistory(
  entityId: string,
  states: Record<string, HassEntity>,
  startMs: number,
  endMs: number,
): unknown[] {
  const entity = states[entityId];
  if (!entity) {
    return [];
  }

  const span = Math.max(60_000, endMs - startMs);
  if (entityId.startsWith("zone.")) {
    return [
      { s: "1", a: { persons: ["person.linxi"] }, lu: (startMs + span * 0.05) / 1000 },
      { s: "0", a: { persons: [] }, lu: (startMs + span * 0.16) / 1000 },
      { s: "2", a: { persons: ["person.linxi", "person.chenmo"] }, lu: (startMs + span * 0.28) / 1000 },
      { s: "0", a: { persons: [] }, lu: (startMs + span * 0.42) / 1000 },
      { s: "1", a: { persons: ["person.chenmo"] }, lu: (startMs + span * 0.56) / 1000 },
      { s: "0", a: { persons: [] }, lu: (startMs + span * 0.7) / 1000 },
      { s: "1", a: { persons: ["person.linxi"] }, lu: (startMs + span * 0.85) / 1000 },
    ];
  }

  const endLat = typeof entity.attributes.latitude === "number" ? entity.attributes.latitude : 39.9395;
  const endLng = typeof entity.attributes.longitude === "number" ? entity.attributes.longitude : 116.4012;
  const entries: unknown[] = [];
  const total = 20;

  for (let i = 0; i < total; i += 1) {
    const t = i / (total - 1);
    const tsMs = Math.round(startMs + span * t);
    let state = "not_home";
    let lat = endLat;
    let lng = endLng;

    if (i < 4) {
      state = "home";
      lat = 39.98412 + i * 0.0002;
      lng = 116.30749 + i * 0.0003;
    } else if (i < 11) {
      const k = (i - 3) / 8;
      state = "not_home";
      lat = 39.975 - k * 0.032;
      lng = 116.318 + k * 0.145;
    } else if (i < 15) {
      state = "朝阳公园";
      lat = 39.94451 + (i - 11) * 0.0002;
      lng = 116.47922 - (i - 11) * 0.0002;
    } else {
      const k = (i - 14) / 5;
      state = entity.state || "not_home";
      lat = 39.94451 + (endLat - 39.94451) * k;
      lng = 116.47922 + (endLng - 116.47922) * k;
    }

    if (i % 2 === 0) {
      entries.push({ s: state, a: { latitude: lat, longitude: lng }, lu: tsMs / 1000 });
    } else {
      entries.push({
        state,
        attributes: { latitude: lat, longitude: lng },
        last_updated: new Date(tsMs).toISOString(),
        last_changed: new Date(tsMs).toISOString(),
      });
    }
  }
  return entries;
}

/**
 * Creates a mock Home Assistant state object with zero external asset URLs.
 */
export function createMockHass(
  partialOptions: Partial<HarnessOptions> = {},
  nowMs: number = Date.now(),
  wsCalls?: Array<{ type: string; [key: string]: unknown }>,
  onStatesMutated?: (nextStates: Record<string, HassEntity>) => void,
): HomeAssistant {
  const options: HarnessOptions = { ...DEFAULT_HARNESS_OPTIONS, ...partialOptions };
  const userId = "ha-user-linshen";

  const states: Record<string, HassEntity> = {
    "zone.home": {
      entity_id: "zone.home",
      state: "2",
      attributes: {
        friendly_name: "家",
        icon: "mdi:home",
        latitude: 39.98412,
        longitude: 116.30749,
        radius: 1400,
        passive: false,
        editable: true,
        persons: ["person.linxi", "person.chenmo"],
      },
      last_changed: isoAt(nowMs, 3_600_000),
      last_updated: isoAt(nowMs, 3_600_000),
    },
    "zone.work": {
      entity_id: "zone.work",
      state: "1",
      attributes: {
        friendly_name: "公司",
        icon: "mdi:briefcase",
        latitude: 39.90872,
        longitude: 116.46012,
        radius: 1700,
        passive: false,
        editable: true,
        persons: ["person.me"],
      },
      last_changed: isoAt(nowMs, 7_200_000),
      last_updated: isoAt(nowMs, 7_200_000),
    },
    "zone.park": {
      entity_id: "zone.park",
      state: "0",
      attributes: {
        friendly_name: "朝阳公园",
        icon: "mdi:pine-tree",
        latitude: 39.94451,
        longitude: 116.47922,
        radius: 1600,
        passive: false,
        editable: true,
        persons: [],
      },
      last_changed: isoAt(nowMs, 10_800_000),
      last_updated: isoAt(nowMs, 10_800_000),
    },
    "zone.gym": {
      entity_id: "zone.gym",
      state: "0",
      attributes: {
        friendly_name: "健身房",
        icon: "mdi:dumbbell",
        latitude: 39.9612,
        longitude: 116.3584,
        radius: 1300,
        passive: false,
        editable: true,
        persons: [],
      },
      last_changed: isoAt(nowMs, 14_400_000),
      last_updated: isoAt(nowMs, 14_400_000),
    },
    "zone.school_passive": {
      entity_id: "zone.school_passive",
      state: "0",
      attributes: {
        friendly_name: "校园缓冲区",
        icon: "mdi:school",
        latitude: 39.9921,
        longitude: 116.3264,
        radius: 250,
        passive: true,
        editable: true,
        persons: [],
      },
      last_changed: isoAt(nowMs, 18_000_000),
      last_updated: isoAt(nowMs, 18_000_000),
    },
    "device_tracker.me_phone": {
      entity_id: "device_tracker.me_phone",
      state: "公司",
      attributes: {
        friendly_name: "林深手机",
        latitude: 39.90885,
        longitude: 116.46025,
        gps_accuracy: 16,
        battery_level: 91,
      },
      last_changed: isoAt(nowMs, 180_000),
      last_updated: isoAt(nowMs, 180_000),
    },
    "device_tracker.linxi_phone": {
      entity_id: "device_tracker.linxi_phone",
      state: "home",
      attributes: {
        friendly_name: "林夕手机",
        latitude: 39.98422,
        longitude: 116.30758,
        gps_accuracy: 14,
        battery_level: 78,
      },
      last_changed: isoAt(nowMs, 480_000),
      last_updated: isoAt(nowMs, 480_000),
    },
    "device_tracker.chenmo_phone": {
      entity_id: "device_tracker.chenmo_phone",
      state: "home",
      attributes: {
        friendly_name: "陈默手机",
        latitude: 39.98395,
        longitude: 116.30732,
        gps_accuracy: 20,
        battery_level: 65,
      },
      last_changed: isoAt(nowMs, 900_000),
      last_updated: isoAt(nowMs, 900_000),
    },
    "device_tracker.suqing_phone": {
      entity_id: "device_tracker.suqing_phone",
      state: "not_home",
      attributes: {
        friendly_name: "苏晴手机",
        latitude: 39.9395,
        longitude: 116.4012,
        gps_accuracy: 28,
        battery_level: 54,
      },
      last_changed: isoAt(nowMs, 1_500_000),
      last_updated: isoAt(nowMs, 1_500_000),
    },
    "device_tracker.zhaoyang_phone": {
      entity_id: "device_tracker.zhaoyang_phone",
      state: "not_home",
      attributes: {
        friendly_name: "赵阳手机",
        latitude: 39.9408,
        longitude: 116.3554,
        gps_accuracy: 22,
        battery_level: 72,
      },
      last_changed: isoAt(nowMs, 2_400_000),
      last_updated: isoAt(nowMs, 2_400_000),
    },
    "person.me": {
      entity_id: "person.me",
      state: "公司",
      attributes: {
        friendly_name: "林深",
        user_id: userId,
        source: "device_tracker.me_phone",
        entity_picture: makeAvatarDataUrl("深", "#3b82f6"),
        latitude: 39.90885,
        longitude: 116.46025,
        gps_accuracy: 16,
        editable: true,
      },
      last_changed: isoAt(nowMs, 180_000),
      last_updated: isoAt(nowMs, 180_000),
    },
    "person.linxi": {
      entity_id: "person.linxi",
      state: "home",
      attributes: {
        friendly_name: "林夕",
        source: "device_tracker.linxi_phone",
        entity_picture: makeAvatarDataUrl("夕", "#ec4899"),
        latitude: 39.98422,
        longitude: 116.30758,
        gps_accuracy: 14,
        editable: true,
      },
      last_changed: isoAt(nowMs, 480_000),
      last_updated: isoAt(nowMs, 480_000),
    },
    "person.chenmo": {
      entity_id: "person.chenmo",
      state: "home",
      attributes: {
        friendly_name: "陈默",
        source: "device_tracker.chenmo_phone",
        entity_picture: makeAvatarDataUrl("默", "#8b5cf6"),
        latitude: 39.98395,
        longitude: 116.30732,
        gps_accuracy: 20,
        editable: true,
      },
      last_changed: isoAt(nowMs, 900_000),
      last_updated: isoAt(nowMs, 900_000),
    },
    "person.suqing": {
      entity_id: "person.suqing",
      state: "not_home",
      attributes: {
        friendly_name: "苏晴",
        source: "device_tracker.suqing_phone",
        entity_picture: makeAvatarDataUrl("晴", "#10b981"),
        latitude: 39.9395,
        longitude: 116.4012,
        gps_accuracy: 28,
        editable: true,
      },
      last_changed: isoAt(nowMs, 1_500_000),
      last_updated: isoAt(nowMs, 1_500_000),
    },
    "person.zhaoyang": {
      entity_id: "person.zhaoyang",
      state: "not_home",
      attributes: {
        friendly_name: "赵阳",
        source: "device_tracker.zhaoyang_phone",
        latitude: 39.9408,
        longitude: 116.3554,
        gps_accuracy: 22,
        editable: true,
      },
      last_changed: isoAt(nowMs, 2_400_000),
      last_updated: isoAt(nowMs, 2_400_000),
    },
    "person.linan": {
      entity_id: "person.linan",
      state: "unknown",
      attributes: {
        friendly_name: "林安",
        editable: true,
      },
      last_changed: isoAt(nowMs, 7_200_000),
      last_updated: isoAt(nowMs, 7_200_000),
    },
  };

  if (options.withDevices) {
    states["device_tracker.family_car"] = {
      entity_id: "device_tracker.family_car",
      state: "not_home",
      attributes: {
        friendly_name: "家庭 SUV",
        icon: "mdi:car",
        latitude: 39.9562,
        longitude: 116.432,
        gps_accuracy: 12,
        battery_level: 84,
      },
      last_changed: isoAt(nowMs, 600_000),
      last_updated: isoAt(nowMs, 600_000),
    };
    states["device_tracker.pet_collar"] = {
      entity_id: "device_tracker.pet_collar",
      state: "home",
      attributes: {
        friendly_name: "猫咪项圈",
        icon: "mdi:paw",
        latitude: 39.9843,
        longitude: 116.3078,
        gps_accuracy: 18,
        battery_level: 67,
      },
      last_changed: isoAt(nowMs, 1_200_000),
      last_updated: isoAt(nowMs, 1_200_000),
    };
  }

  if (options.manyPeople) {
    const extraNames = [
      "周宁",
      "吴桐",
      "郑悦",
      "王哲",
      "冯雪",
      "褚宇",
      "卫岚",
      "蒋川",
      "沈琪",
      "韩风",
      "杨汐",
      "朱明",
    ];
    const palette = ["#f59e0b", "#06b6d4", "#6366f1", "#14b8a6", "#f43f5e", "#84cc16"];
    extraNames.forEach((name, index) => {
      const idSuffix = `member_${String(index + 1).padStart(2, "0")}`;
      const trackerId = `device_tracker.${idSuffix}`;
      const personId = `person.${idSuffix}`;
      const lat = 39.89 + (index % 4) * 0.025;
      const lng = 116.31 + Math.floor(index / 4) * 0.055;
      const ageMs = (index + 3) * 300_000;
      const color = palette[index % palette.length] ?? "#3b82f6";

      states[trackerId] = {
        entity_id: trackerId,
        state: "not_home",
        attributes: {
          friendly_name: `${name}设备`,
          latitude: lat,
          longitude: lng,
          gps_accuracy: 18,
        },
        last_changed: isoAt(nowMs, ageMs),
        last_updated: isoAt(nowMs, ageMs),
      };

      states[personId] = {
        entity_id: personId,
        state: "not_home",
        attributes: {
          friendly_name: name,
          source: trackerId,
          entity_picture: makeAvatarDataUrl(name.slice(0, 1), color),
          latitude: lat,
          longitude: lng,
          gps_accuracy: 18,
          editable: true,
        },
        last_changed: isoAt(nowMs, ageMs),
        last_updated: isoAt(nowMs, ageMs),
      };
    });
  }

  if (options.withReadonlyZone) {
    states["zone.yaml_readonly"] = {
      entity_id: "zone.yaml_readonly",
      state: "0",
      attributes: {
        friendly_name: "YAML 只读区域",
        icon: "mdi:map-marker",
        latitude: 39.9182,
        longitude: 116.4184,
        radius: 300,
        passive: false,
        editable: false,
        persons: [],
      },
      last_changed: isoAt(nowMs, 21_600_000),
      last_updated: isoAt(nowMs, 21_600_000),
    };
  }

  const storageZoneIds = new Map<string, string>([
    ["zone.work", "storage_work_01"],
    ["zone.park", "storage_park_01"],
    ["zone.gym", "storage_gym_01"],
    ["zone.school_passive", "storage_school_01"],
  ]);

  return {
    states,
    themes: {
      darkMode: options.theme === "dark",
      default_theme: "default",
      theme: "default",
    },
    user: {
      id: userId,
      name: "林深",
      is_admin: options.isAdmin,
      is_owner: options.isAdmin,
    },
    language: "zh-Hans",
    locale: {
      language: "zh-Hans",
    },
    config: {
      latitude: 39.90923,
      longitude: 116.397428,
      location_name: "家",
    },
    callWS: async <T = unknown>(msg: { type: string; [key: string]: unknown }): Promise<T> => {
      wsCalls?.push({ ...msg });
      if (msg.type === "history/history_during_period") {
        const startParsed = typeof msg.start_time === "string" ? Date.parse(msg.start_time) : Number.NaN;
        const endParsed = typeof msg.end_time === "string" ? Date.parse(msg.end_time) : Number.NaN;
        const endMs = Number.isFinite(endParsed) ? endParsed : nowMs;
        const startMs = Number.isFinite(startParsed) ? startParsed : endMs - 24 * 3_600_000;
        const entityIds = Array.isArray(msg.entity_ids)
          ? msg.entity_ids.filter((id): id is string => typeof id === "string")
          : [];
        const payload: Record<string, unknown[]> = {};
        for (const id of entityIds) {
          payload[id] = buildMockEntityHistory(id, states, startMs, endMs);
        }
        return payload as unknown as T;
      }
      if (msg.type === "config/entity_registry/get") {
        const entityId = String(msg.entity_id ?? "");
        const uniqueId = storageZoneIds.get(entityId);
        if (!uniqueId) {
          throw new Error("entity_not_found");
        }
        return { entity_id: entityId, platform: "zone", unique_id: uniqueId } as unknown as T;
      }
      if (msg.type === "zone/list") {
        return Array.from(storageZoneIds.entries()).map(([entityId, id]) => ({
          id,
          name: states[entityId]?.attributes?.friendly_name ?? entityId,
        })) as unknown as T;
      }
      if (msg.type === "zone/create") {
        const name = String(msg.name ?? "新区域");
        const slug = `custom_${storageZoneIds.size + 1}`;
        const entityId = `zone.${slug}`;
        storageZoneIds.set(entityId, slug);
        states[entityId] = {
          entity_id: entityId,
          state: "0",
          attributes: {
            friendly_name: name,
            icon: String(msg.icon ?? "mdi:map-marker"),
            latitude: Number(msg.latitude),
            longitude: Number(msg.longitude),
            radius: Number(msg.radius ?? 100),
            passive: Boolean(msg.passive),
            editable: true,
            persons: [],
          },
          last_changed: new Date(nowMs).toISOString(),
          last_updated: new Date(nowMs).toISOString(),
        };
        onStatesMutated?.({ ...states });
        return { id: slug, name } as unknown as T;
      }
      if (msg.type === "zone/update") {
        const zoneId = String(msg.zone_id ?? "");
        const match = Array.from(storageZoneIds.entries()).find(([, id]) => id === zoneId);
        if (!match) {
          throw new Error("zone_not_found");
        }
        const [entityId] = match;
        const prev = states[entityId];
        if (prev) {
          states[entityId] = {
            ...prev,
            attributes: {
              ...prev.attributes,
              friendly_name: String(msg.name ?? prev.attributes.friendly_name),
              icon: String(msg.icon ?? prev.attributes.icon ?? "mdi:map-marker"),
              latitude: Number(msg.latitude),
              longitude: Number(msg.longitude),
              radius: Number(msg.radius),
              passive: Boolean(msg.passive),
            },
            last_updated: new Date(nowMs).toISOString(),
          };
          onStatesMutated?.({ ...states });
        }
        return { id: zoneId } as unknown as T;
      }
      if (msg.type === "zone/delete") {
        const zoneId = String(msg.zone_id ?? "");
        const match = Array.from(storageZoneIds.entries()).find(([, id]) => id === zoneId);
        if (match) {
          const [entityId] = match;
          storageZoneIds.delete(entityId);
          delete states[entityId];
          onStatesMutated?.({ ...states });
        }
        return {} as unknown as T;
      }
      if (msg.type === "config/core/update") {
        const prevHome = states["zone.home"];
        if (prevHome) {
          states["zone.home"] = {
            ...prevHome,
            attributes: {
              ...prevHome.attributes,
              friendly_name: String(msg.location_name ?? prevHome.attributes.friendly_name),
              latitude: Number(msg.latitude),
              longitude: Number(msg.longitude),
              radius: Number(msg.radius),
            },
            last_updated: new Date(nowMs).toISOString(),
          };
          onStatesMutated?.({ ...states });
        }
        return {} as unknown as T;
      }
      return [] as unknown as T;
    },
    callService: async () => ({}),
    formatEntityName: (stateObj: HassEntity): string =>
      stateObj.attributes.friendly_name ?? stateObj.entity_id,
    formatEntityState: (stateObj: HassEntity, stateOverride?: string): string => {
      const value = stateOverride ?? stateObj.state;
      if (value === "home") {
        return "家";
      }
      if (value === "not_home") {
        return "离家";
      }
      if (value === "unknown") {
        return "未知";
      }
      return value;
    },
    hassUrl: (path = "") => path,
  };
}

/**
 * Creates a card configuration for the requested harness options.
 */
export function createMockCardConfig(partialOptions: Partial<HarnessOptions> = {}): HaAmapCardConfig {
  const options: HarnessOptions = { ...DEFAULT_HARNESS_OPTIONS, ...partialOptions };
  if (options.missingKey) {
    return {
      type: "custom:ha-amap-card",
      show_all: true,
    };
  }

  return {
    type: "custom:ha-amap-card",
    amap_key: "mock-amap-key-0001",
    security_js_code: "mock-security-code-0001",
    show_all: true,
    theme_mode: "auto",
    auto_fit: true,
    cluster_markers: options.clusterMarkers,
    default_tab: options.defaultTab,
    default_sheet_snap: options.defaultSheetSnap,
    hours_to_show: options.hoursToShow,
    enable_geocoder: options.enableGeocoder,
    enable_road_snap: options.enableRoadSnap,
    enable_zone_edit: options.enableZoneEdit,
    geocoder_daily_cap: options.geocoderDailyCap,
    geocoder_grid_meters: options.geocoderGridMeters,
    aspect_ratio: options.layout === "grid" ? "16:9" : undefined,
  };
}
