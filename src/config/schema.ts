import type {
  AmapEntityConfig,
  CoordType,
  EntityLabelMode,
  HaAmapCardConfig,
  HaConfigForm,
  HaFormFieldSchema,
  HaFormSchema,
  LayerVisibility,
  LovelaceGridOptions,
  NavigationProvider,
  ResolvedHaAmapCardConfig,
  SheetSnap,
  TabId,
  ThemeMode,
  ViewMode,
} from "../types/config";

export const DEFAULT_CARD_TYPE = "custom:ha-amap-card";
export const DEFAULT_DARK_MAP_STYLE = "amap://styles/dark";
export const DEFAULT_LIGHT_MAP_STYLE = "amap://styles/whitesmoke";
export const DEFAULT_ZOOM = 12;
export const DEFAULT_HOURS_TO_SHOW = 24;
export const DEFAULT_GEOCODER_GRID_METERS = 100;
export const DEFAULT_DAILY_GEOCODER_CAP = 100;
export const MAX_DAILY_GEOCODER_CAP = 200;
export const DEFAULT_DAILY_ROAD_SNAP_CAP = 150;
export const MAX_DAILY_ROAD_SNAP_CAP = 300;

export const HA_AMAP_GRID_OPTIONS: LovelaceGridOptions = {
  columns: "full",
  rows: 4,
  min_columns: 6,
  min_rows: 2,
};

const COORD_TYPES: readonly CoordType[] = ["auto", "wgs84", "gcj02", "bd09"];
const TAB_IDS: readonly TabId[] = ["people", "devices", "zones"];
const SHEET_SNAPS: readonly SheetSnap[] = ["collapsed", "half", "full"];
const THEME_MODES: readonly ThemeMode[] = ["auto", "dark", "light"];
const VIEW_MODES: readonly ViewMode[] = ["2D", "3D"];
const NAVIGATION_PROVIDERS: readonly NavigationProvider[] = ["amap", "apple", "both"];
const LABEL_MODES: readonly EntityLabelMode[] = ["avatar", "icon", "name"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${key} must be a string.`);
  }
  return value.trim();
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new TypeError(`${key} must be a boolean.`);
  }
  return value;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  key: string,
  min?: number,
  max?: number,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${key} must be a finite number.`);
  }
  if (min !== undefined && value < min) {
    throw new RangeError(`${key} must be >= ${min}.`);
  }
  if (max !== undefined && value > max) {
    throw new RangeError(`${key} must be <= ${max}.`);
  }
  return value;
}

function readOptionalEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new TypeError(`${key} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function normalizeEntities(value: unknown): AmapEntityConfig[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError("entities must be an array.");
  }

  return value.map((item, index) => {
    if (typeof item === "string") {
      const entityId = item.trim();
      if (!entityId) {
        throw new TypeError(`entities[${index}] cannot be an empty string.`);
      }
      return { entity: entityId };
    }
    if (!isPlainObject(item)) {
      throw new TypeError(`entities[${index}] must be a string or an object.`);
    }

    const entity = readOptionalString(item, "entity");
    if (!entity) {
      throw new TypeError(`entities[${index}].entity must be a non-empty string.`);
    }

    const normalized: AmapEntityConfig = { entity };
    const name = readOptionalString(item, "name");
    if (name) {
      normalized.name = name;
    }
    const coordType = readOptionalEnum(item, "coord_type", COORD_TYPES);
    if (coordType !== undefined) {
      normalized.coord_type = coordType;
    }
    const focusZoom = readOptionalNumber(item, "focus_zoom", 1, 20);
    if (focusZoom !== undefined) {
      normalized.focus_zoom = focusZoom;
    }
    const labelMode = readOptionalEnum(item, "label_mode", LABEL_MODES);
    if (labelMode !== undefined) {
      normalized.label_mode = labelMode;
    }
    return normalized;
  });
}

function normalizeDefaultLayers(value: unknown): LayerVisibility {
  if (value === undefined) {
    return {
      satellite: false,
      road_net: false,
      traffic: false,
    };
  }
  if (!isPlainObject(value)) {
    throw new TypeError("default_layers must be an object.");
  }
  const satellite = readOptionalBoolean(value, "satellite") ?? false;
  const roadNet = readOptionalBoolean(value, "road_net") ?? satellite;
  const traffic = readOptionalBoolean(value, "traffic") ?? false;
  return {
    satellite,
    road_net: roadNet,
    traffic,
  };
}

/** Returns the stub configuration for the Lovelace card picker preview. */
export function getStubConfig(): HaAmapCardConfig {
  return {
    type: DEFAULT_CARD_TYPE,
    show_all: true,
  };
}

/**
 * Examines types and sets default values for card configuration.
 * A missing `amap_key` stays valid so preview mode renders the key prompt.
 */
export function normalizeConfig(raw: unknown): ResolvedHaAmapCardConfig {
  if (!isPlainObject(raw)) {
    throw new TypeError("Card configuration must be a plain object.");
  }

  const type = readOptionalString(raw, "type") || DEFAULT_CARD_TYPE;
  const amapKey = readOptionalString(raw, "amap_key") ?? "";
  const securityJsCode = readOptionalString(raw, "security_js_code") ?? "";
  const serviceHostRaw = readOptionalString(raw, "service_host");
  const darkMapStyleRaw = readOptionalString(raw, "dark_map_style");
  const lightMapStyleRaw = readOptionalString(raw, "light_map_style");
  const aspectRatioRaw = readOptionalString(raw, "aspect_ratio");

  const geocoderDailyCapRaw = readOptionalNumber(raw, "geocoder_daily_cap");
  const geocoderDailyCap =
    geocoderDailyCapRaw === undefined
      ? DEFAULT_DAILY_GEOCODER_CAP
      : Math.max(0, Math.min(MAX_DAILY_GEOCODER_CAP, Math.floor(geocoderDailyCapRaw)));
  const roadSnapDailyCapRaw = readOptionalNumber(raw, "road_snap_daily_cap");
  const roadSnapDailyCap =
    roadSnapDailyCapRaw === undefined
      ? DEFAULT_DAILY_ROAD_SNAP_CAP
      : Math.max(0, Math.min(MAX_DAILY_ROAD_SNAP_CAP, Math.floor(roadSnapDailyCapRaw)));

  const resolved: ResolvedHaAmapCardConfig = {
    type,
    amap_key: amapKey,
    security_js_code: securityJsCode,
    dark_map_style: darkMapStyleRaw || DEFAULT_DARK_MAP_STYLE,
    light_map_style: lightMapStyleRaw || DEFAULT_LIGHT_MAP_STYLE,
    theme_mode: readOptionalEnum(raw, "theme_mode", THEME_MODES) ?? "auto",
    show_all: readOptionalBoolean(raw, "show_all") ?? true,
    entities: normalizeEntities(raw.entities),
    auto_fit: readOptionalBoolean(raw, "auto_fit") ?? true,
    fit_zones: readOptionalBoolean(raw, "fit_zones") ?? false,
    show_zone_radius: readOptionalBoolean(raw, "show_zone_radius") ?? false,
    cluster_markers: readOptionalBoolean(raw, "cluster_markers") ?? true,
    default_zoom: readOptionalNumber(raw, "default_zoom", 1, 20) ?? DEFAULT_ZOOM,
    default_tab: readOptionalEnum(raw, "default_tab", TAB_IDS) ?? "people",
    default_sheet_snap:
      readOptionalEnum(raw, "default_sheet_snap", SHEET_SNAPS) ?? "half",
    hours_to_show:
      readOptionalNumber(raw, "hours_to_show", 0) ?? DEFAULT_HOURS_TO_SHOW,
    view_mode: readOptionalEnum(raw, "view_mode", VIEW_MODES) ?? "2D",
    default_layers: normalizeDefaultLayers(raw.default_layers),
    enable_geocoder: readOptionalBoolean(raw, "enable_geocoder") ?? false,
    geocoder_grid_meters:
      readOptionalNumber(raw, "geocoder_grid_meters", 10) ??
      DEFAULT_GEOCODER_GRID_METERS,
    geocoder_daily_cap: geocoderDailyCap,
    enable_road_snap: readOptionalBoolean(raw, "enable_road_snap") ?? false,
    road_snap_daily_cap: roadSnapDailyCap,
    enable_zone_edit: readOptionalBoolean(raw, "enable_zone_edit") ?? false,
    navigation_provider:
      readOptionalEnum(raw, "navigation_provider", NAVIGATION_PROVIDERS) ?? "both",
  };

  if (serviceHostRaw) {
    resolved.service_host = serviceHostRaw;
  }
  if (aspectRatioRaw) {
    resolved.aspect_ratio = aspectRatioRaw;
  }

  return resolved;
}

/** Calculates legacy Masonry card height in 50px units. */
export function computeCardSize(
  config?: HaAmapCardConfig | ResolvedHaAmapCardConfig,
): number {
  const ratio = config?.aspect_ratio?.trim();
  if (ratio) {
    const match = /^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/.exec(ratio);
    if (match) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      if (width > 0 && height > 0) {
        return Math.max(1, Math.round((7 * height) / width));
      }
    }
  }
  return 7;
}

const FIELD_LABELS: Record<string, string> = {
  amap_key: "AMap Web JS API Key",
  security_js_code: "AMap Security Code (securityJsCode)",
  service_host: "Service Proxy Host (serviceHost)",
  theme_mode: "Theme Mode",
  dark_map_style: "Dark Map Style",
  light_map_style: "Light Map Style",
  view_mode: "Map View Mode",
  aspect_ratio: "Compact Card Aspect Ratio",
  show_all: "Show All Tracked Entities and Zones",
  entities: "Entities",
  auto_fit: "Auto Fit Viewport",
  fit_zones: "Include Zones in Auto Fit",
  show_zone_radius: "Show Zone Radius Circles",
  cluster_markers: "Cluster Map Markers",
  default_zoom: "Default Zoom Level",
  default_tab: "Default Tab",
  default_sheet_snap: "Default Mobile Sheet Position",
  navigation_provider: "Navigation App",
  hours_to_show: "History Hours",
  enable_geocoder: "Enable Reverse Geocoding",
  enable_road_snap: "Align History Tracks to Roads",
  enable_zone_edit: "Enable Administrator Zone Editor",
  geocoder_grid_meters: "Geocoder Cache Grid (meters)",
  geocoder_daily_cap: "Daily Geocoder Limit per Browser",
  road_snap_daily_cap: "Daily Road Request Limit per Browser",
};

const FIELD_HELPERS: Record<string, string> = {
  amap_key:
    "Use a Web JS API key. Keep the AMap account balance at 0.00 RMB without traffic packs or automatic billing to prevent fees.",
  security_js_code:
    "Keep the AMap Referer whitelist empty on private Tailnet or LAN networks because Home Assistant sends Referrer-Policy: no-referrer.",
  service_host:
    "Optional reverse proxy path for public deployments, for example /_AMapService.",
  dark_map_style:
    "Default is amap://styles/dark. Enter amap://styles/grey or a published GeoHUB style ID for custom dark colors.",
  light_map_style: "Default is amap://styles/whitesmoke.",
  enable_geocoder:
    "Default is false to use zero LBS quota. When true, browser cache and a daily limit (100 default, 200 maximum) keep calls in limits.",
  enable_road_snap:
    "Default is false on standalone cards. When true, local cache and a daily limit (150 default, 300 maximum) control requests.",
  enable_zone_edit:
    "When true, Home Assistant administrators can add, move, change the radius of, and delete zones on the map.",
  geocoder_grid_meters:
    "Dimension in meters for grid cells in the local cache. Larger cells decrease geocoder requests.",
  geocoder_daily_cap:
    "Maximum geocoder calls each day on one browser. Code keeps this value in the limit of 200. If you erase browser storage, the count starts from zero again.",
  road_snap_daily_cap:
    "Maximum road requests each day on one browser. Code keeps this value in the limit of 300.",
};

function isFieldSchema(schema: HaFormSchema): schema is HaFormFieldSchema {
  return !("type" in schema && schema.type === "expandable");
}

/** Returns the declarative Home Assistant `getConfigForm()` definition. */
export function getHaAmapCardConfigForm(): HaConfigForm {
  const schema: HaFormSchema[] = [
    {
      name: "amap_key",
      required: true,
      selector: { text: { type: "text" } },
    },
    {
      name: "security_js_code",
      selector: { text: { type: "password" } },
    },
    {
      type: "expandable",
      name: "appearance",
      title: "Appearance and Map Style",
      icon: "mdi:palette",
      flatten: true,
      expanded: false,
      schema: [
        {
          name: "theme_mode",
          default: "auto",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "auto", label: "Follow Home Assistant theme" },
                { value: "dark", label: "Dark" },
                { value: "light", label: "Light" },
              ],
            },
          },
        },
        {
          name: "dark_map_style",
          default: DEFAULT_DARK_MAP_STYLE,
          selector: { text: { type: "text" } },
        },
        {
          name: "light_map_style",
          default: DEFAULT_LIGHT_MAP_STYLE,
          selector: { text: { type: "text" } },
        },
        {
          name: "view_mode",
          default: "2D",
          selector: {
            select: {
              mode: "dropdown",
              options: ["2D", "3D"],
            },
          },
        },
        {
          name: "aspect_ratio",
          selector: { text: { type: "text" } },
        },
      ],
    },
    {
      type: "expandable",
      name: "entities_and_map",
      title: "Entities and Viewport",
      icon: "mdi:map-marker-multiple",
      flatten: true,
      expanded: false,
      schema: [
        {
          name: "show_all",
          default: true,
          selector: { boolean: {} },
        },
        {
          name: "entities",
          selector: {
            entity: {
              domain: ["person", "device_tracker", "zone"],
              multiple: true,
            },
          },
        },
        {
          name: "auto_fit",
          default: true,
          selector: { boolean: {} },
        },
        {
          name: "fit_zones",
          default: false,
          selector: { boolean: {} },
        },
        {
          name: "show_zone_radius",
          default: false,
          selector: { boolean: {} },
        },
        {
          name: "cluster_markers",
          default: true,
          selector: { boolean: {} },
        },
        {
          name: "enable_zone_edit",
          default: false,
          selector: { boolean: {} },
        },
        {
          name: "default_zoom",
          default: DEFAULT_ZOOM,
          selector: {
            number: {
              min: 3,
              max: 18,
              step: 1,
              mode: "box",
            },
          },
        },
      ],
    },
    {
      type: "expandable",
      name: "interaction",
      title: "Sheet and Navigation",
      icon: "mdi:gesture-swipe-up",
      flatten: true,
      expanded: false,
      schema: [
        {
          name: "default_tab",
          default: "people",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "people", label: "People" },
                { value: "devices", label: "Devices" },
                { value: "zones", label: "Zones" },
              ],
            },
          },
        },
        {
          name: "default_sheet_snap",
          default: "half",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "collapsed", label: "Collapsed" },
                { value: "half", label: "Half" },
                { value: "full", label: "Full" },
              ],
            },
          },
        },
        {
          name: "navigation_provider",
          default: "both",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "both", label: "AMap and Apple Maps" },
                { value: "amap", label: "AMap only" },
                { value: "apple", label: "Apple Maps only" },
              ],
            },
          },
        },
        {
          name: "hours_to_show",
          default: DEFAULT_HOURS_TO_SHOW,
          selector: {
            number: {
              min: 0,
              max: 168,
              step: 1,
              mode: "box",
            },
          },
        },
      ],
    },
    {
      type: "expandable",
      name: "quota_and_geocoder",
      title: "Quota, Geocoder, and Proxy",
      icon: "mdi:shield-check",
      flatten: true,
      expanded: false,
      schema: [
        {
          name: "enable_geocoder",
          default: false,
          selector: { boolean: {} },
        },
        {
          name: "geocoder_grid_meters",
          default: DEFAULT_GEOCODER_GRID_METERS,
          visible: (data) => Boolean(data.enable_geocoder),
          selector: {
            number: {
              min: 10,
              max: 1000,
              step: 10,
              mode: "box",
            },
          },
        },
        {
          name: "geocoder_daily_cap",
          default: DEFAULT_DAILY_GEOCODER_CAP,
          visible: (data) => Boolean(data.enable_geocoder),
          selector: {
            number: {
              min: 0,
              max: MAX_DAILY_GEOCODER_CAP,
              step: 10,
              mode: "box",
            },
          },
        },
        {
          name: "enable_road_snap",
          default: false,
          selector: { boolean: {} },
        },
        {
          name: "road_snap_daily_cap",
          default: DEFAULT_DAILY_ROAD_SNAP_CAP,
          visible: (data) => Boolean(data.enable_road_snap),
          selector: {
            number: {
              min: 0,
              max: MAX_DAILY_ROAD_SNAP_CAP,
              step: 10,
              mode: "box",
            },
          },
        },
        {
          name: "service_host",
          selector: { text: { type: "text" } },
        },
      ],
    },
  ];

  return {
    schema,
    assertConfig(config: HaAmapCardConfig): void {
      normalizeConfig(config);
    },
    computeLabel(entry: HaFormSchema): string | undefined {
      if (isFieldSchema(entry)) {
        return FIELD_LABELS[entry.name];
      }
      return entry.title;
    },
    computeHelper(entry: HaFormSchema): string | undefined {
      if (isFieldSchema(entry)) {
        return FIELD_HELPERS[entry.name];
      }
      return undefined;
    },
  };
}
