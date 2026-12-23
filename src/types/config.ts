export type CoordType = "auto" | "wgs84" | "gcj02" | "bd09";

export type TabId = "people" | "devices" | "zones";

export type SheetSnap = "collapsed" | "half" | "full";

export type ThemeMode = "auto" | "dark" | "light";

export type ViewMode = "2D" | "3D";

export type NavigationProvider = "amap" | "apple" | "both";

export type EntityLabelMode = "avatar" | "icon" | "name";

export interface LayerVisibility {
  satellite: boolean;
  road_net: boolean;
  traffic: boolean;
}

export interface AmapEntityConfig {
  entity: string;
  name?: string;
  coord_type?: CoordType;
  focus_zoom?: number;
  label_mode?: EntityLabelMode;
}

export interface HaAmapCardConfig {
  type?: string;
  amap_key?: string;
  security_js_code?: string;
  service_host?: string;
  dark_map_style?: string;
  light_map_style?: string;
  theme_mode?: ThemeMode;
  show_all?: boolean;
  entities?: Array<string | AmapEntityConfig>;
  auto_fit?: boolean;
  fit_zones?: boolean;
  show_zone_radius?: boolean;
  cluster_markers?: boolean;
  default_zoom?: number;
  aspect_ratio?: string;
  default_tab?: TabId;
  default_sheet_snap?: SheetSnap;
  hours_to_show?: number;
  view_mode?: ViewMode;
  default_layers?: Partial<LayerVisibility>;
  enable_geocoder?: boolean;
  geocoder_grid_meters?: number;
  geocoder_daily_cap?: number;
  enable_road_snap?: boolean;
  road_snap_daily_cap?: number;
  enable_zone_edit?: boolean;
  navigation_provider?: NavigationProvider;
}

export type AmapMapCardConfig = HaAmapCardConfig;

export interface ResolvedHaAmapCardConfig {
  type: string;
  amap_key: string;
  security_js_code: string;
  service_host?: string;
  dark_map_style: string;
  light_map_style: string;
  theme_mode: ThemeMode;
  show_all: boolean;
  entities: AmapEntityConfig[];
  auto_fit: boolean;
  fit_zones: boolean;
  show_zone_radius: boolean;
  cluster_markers: boolean;
  default_zoom: number;
  aspect_ratio?: string;
  default_tab: TabId;
  default_sheet_snap: SheetSnap;
  hours_to_show: number;
  view_mode: ViewMode;
  default_layers: LayerVisibility;
  enable_geocoder: boolean;
  geocoder_grid_meters: number;
  geocoder_daily_cap: number;
  enable_road_snap: boolean;
  road_snap_daily_cap: number;
  enable_zone_edit: boolean;
  navigation_provider: NavigationProvider;
}

export interface HassEntityAttributes {
  friendly_name?: string;
  entity_picture?: string;
  icon?: string;
  latitude?: number;
  longitude?: number;
  gps_accuracy?: number;
  source?: string;
  radius?: number;
  passive?: boolean;
  editable?: boolean;
  persons?: string[];
  user_id?: string;
  battery_level?: number;
  [key: string]: unknown;
}

export interface HassEntity {
  entity_id: string;
  state: string;
  attributes: HassEntityAttributes;
  last_changed: string;
  last_updated: string;
  context?: {
    id: string;
    parent_id?: string | null;
    user_id?: string | null;
  };
}

export interface HassThemes {
  darkMode?: boolean;
  default_theme?: string;
  theme?: string;
  themes?: Record<string, Record<string, string>>;
}

export interface HassUser {
  id: string;
  name?: string;
  is_owner?: boolean;
  is_admin?: boolean;
  credentials?: Array<{
    auth_provider_type: string;
    auth_provider_id?: string;
  }>;
}

export interface HassConfig {
  state?: string;
  latitude?: number;
  longitude?: number;
  elevation?: number;
  unit_system?: Record<string, string>;
  time_zone?: string;
  location_name?: string;
}

export interface HomeAssistant {
  states: Record<string, HassEntity>;
  themes?: HassThemes;
  user?: HassUser;
  language?: string;
  locale?: {
    language: string;
    number_format?: string;
    time_format?: string;
  };
  config?: HassConfig;
  connected?: boolean;
  callWS?: <T = unknown>(msg: { type: string; [key: string]: unknown }) => Promise<T>;
  callService?: (
    domain: string,
    service: string,
    serviceData?: Record<string, unknown>,
    target?: Record<string, unknown>,
  ) => Promise<unknown>;
  formatEntityName?: (stateObj: HassEntity) => string;
  formatEntityState?: (stateObj: HassEntity, state?: string) => string;
  hassUrl?: (path?: string) => string;
}

export interface LovelaceGridOptions {
  columns?: number | "full";
  rows?: number | "auto";
  max_columns?: number;
  min_columns?: number;
  max_rows?: number;
  min_rows?: number;
}

export interface CustomCardEntry {
  type: string;
  name: string;
  description: string;
  preview?: boolean;
  documentationURL?: string;
}

export interface HaFormSelector {
  text?: { type?: "text" | "password" | "url"; multiline?: boolean };
  boolean?: Record<string, never>;
  number?: {
    min?: number;
    max?: number;
    step?: number;
    mode?: "box" | "slider";
    unit_of_measurement?: string;
  };
  select?: {
    options: Array<string | { value: string; label: string }>;
    mode?: "dropdown" | "list";
  };
  entity?: {
    domain?: string | string[];
    multiple?: boolean;
  };
  object?: Record<string, unknown>;
}

export interface HaFormFieldSchema {
  name: string;
  required?: boolean;
  default?: unknown;
  selector?: HaFormSelector;
  visible?: (data: HaAmapCardConfig) => boolean;
}

export interface HaFormExpandableSchema {
  type: "expandable";
  name: string;
  title?: string;
  icon?: string;
  expanded?: boolean;
  flatten?: boolean;
  schema: HaFormSchema[];
}

export type HaFormSchema = HaFormFieldSchema | HaFormExpandableSchema;

export interface HaConfigForm {
  schema: HaFormSchema[];
  assertConfig?: (config: HaAmapCardConfig) => void;
  computeLabel?: (schema: HaFormSchema, localize?: unknown) => string | undefined;
  computeHelper?: (schema: HaFormSchema, localize?: unknown) => string | undefined;
}
