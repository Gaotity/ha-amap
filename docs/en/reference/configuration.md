# Configuration

This reference lists all `HA AMap` integration options and `ha-amap-card` YAML keys with exact defaults from source.

## 1. Integration Configuration and Options (`custom_components/ha_amap`)

Enter credentials and sidebar fields during initial integration installation.
To change any option later, open **Settings -> Devices & Services -> HA AMap -> Configure**.
Saved option changes reload the integration automatically through `_async_update_listener`.

| Key | Type | Integration Default | Description |
| --- | --- | --- | --- |
| `amap_key` | `string` | `""` (required) | AMap `Web端(JS API)` key. |
| `security_js_code` | `string` | `""` | Security code (`securityJsCode`) paired with `amap_key`. |
| `use_proxy` | `boolean` | `true` | Enables `/_AMapService` proxy and hides `securityJsCode` from browsers. |
| `sidebar_enabled` | `boolean` | `true` | Adds the full-screen map panel to the sidebar. |
| `sidebar_title` | `string` | `地图 · 高德` | Sidebar label and panel title. |
| `sidebar_icon` | `string` | `mdi:map` | Sidebar icon identifier. |
| `require_admin` | `boolean` | `false` | Limits sidebar panel access to administrators. |
| `theme_mode` | `auto \| dark \| light` | `auto` | Controls dark or light map style selection. |
| `dark_map_style` | `string` | `amap://styles/dark` | Style URL for dark theme. |
| `light_map_style` | `string` | `amap://styles/whitesmoke` | Style URL for light theme. |
| `view_mode` | `2D \| 3D` | `2D` | Initial AMap camera mode. |
| `show_all` | `boolean` | `true` | Includes all `person`, `zone`, and standalone `device_tracker` entities. |
| `auto_fit` | `boolean` | `true` | Fits entities inside the clear viewport on load and tab switch. |
| `fit_zones` | `boolean` | `false` | Includes zone overlays in automatic viewport fit. |
| `show_zone_radius` | `boolean` | `false` | Shows zone radius circles on the `people` tab. |
| `cluster_markers` | `boolean` | `true` | Groups unzoned markers with `AMap.MarkerCluster`. |
| `default_zoom` | `number` | `12` | Initial zoom level (range `1–20`). |
| `default_tab` | `people \| devices \| zones` | `people` | Default overview tab. |
| `default_sheet_snap` | `collapsed \| half \| full` | `half` | Default bottom sheet height on mobile. |
| `hours_to_show` | `number` | `24` | Default history span in hours (range `0–168`). |
| `navigation_provider` | `amap \| apple \| both` | `both` | External navigation buttons in entity views. |
| `enable_geocoder` | `boolean` | `false` | Enables `AMap.Geocoder` reverse address lookup. |
| `enable_road_snap` | `boolean` | `true` | **Enabled by default in integration.** Matches trip legs to roads. |
| `enable_zone_edit` | `boolean` | `true` | **Enabled by default in integration.** Enables administrator zone edits. |
| `geocoder_grid_meters` | `number` | `100` | Grid cell size in meters for geocoder cache keys (range `10–1000`). |
| `geocoder_daily_cap` | `number` | `100` | Daily geocoder limit per browser (range `0–200`). |
| `road_snap_daily_cap` | `number` | `150` | Daily road match limit per browser (range `0–300`). |

## 2. Card YAML Keys (`src/config/schema.ts`)

When `amap_key` is empty on a card, the card inherits credentials and defaults from `ha_amap/config`.
Explicit card fields always take priority over integration defaults.

| Key | Type | Card Default | Limits and Notes |
| --- | --- | --- | --- |
| `type` | `string` | `custom:ha-amap-card` | Card type identifier. |
| `amap_key` | `string` | `""` | AMap Web JS API key. Inherits the integration key when empty. |
| `security_js_code` | `string` | `""` | Security code paired with the card `amap_key`. |
| `service_host` | `string` | — | Optional proxy path such as `/_AMapService`. |
| `theme_mode` | `auto \| dark \| light` | `auto` | Automatic theme match or fixed dark or light style. |
| `dark_map_style` | `string` | `amap://styles/dark` | Built-in style URL or published GeoHUB style ID. |
| `light_map_style` | `string` | `amap://styles/whitesmoke` | Light map style URL. |
| `show_all` | `boolean` | `true` | When `false`, displays only entries from `entities`. |
| `entities` | `array` | `[]` | Array of entity ID strings or entity objects. |
| `auto_fit` | `boolean` | `true` | Adjusts camera view to show active entities. |
| `fit_zones` | `boolean` | `false` | Includes zone circles and markers in auto fit. |
| `show_zone_radius` | `boolean` | `false` | Draws zone radius circles on the `people` tab. |
| `cluster_markers` | `boolean` | `true` | Groups unzoned markers with `AMap.MarkerCluster`. |
| `default_zoom` | `number` | `12` | `normalizeConfig` accepts `1–20` (`ha-form` accepts `3–18`). |
| `aspect_ratio` | `string` | — | Optional compact card ratio such as `16:9` or `4/3`. |
| `default_tab` | `people \| devices \| zones` | `people` | Initial overview tab. |
| `default_sheet_snap` | `collapsed \| half \| full` | `half` | Initial mobile bottom sheet stop. |
| `hours_to_show` | `number` | `24` | Min `0` (`0` disables history and timeline). `ha-form` accepts `0–168`. |
| `view_mode` | `2D \| 3D` | `2D` | `3D` sets `45°` pitch and enables building blocks. |
| `default_layers` | `object` | `{ satellite: false, road_net: false, traffic: false }` | If `satellite` is `true` and `road_net` is unset, `road_net` defaults to `true`. |
| `enable_geocoder` | `boolean` | `false` | When `false`, `AMap.Geocoder` uses zero quota. |
| `geocoder_grid_meters` | `number` | `100` | Min `10` (`ha-form` accepts `10–1000`). |
| `geocoder_daily_cap` | `number` | `100` | Clamped to `0–200`. |
| `enable_road_snap` | `boolean` | `false` | Defaults to `false` standalone and `true` from integration. |
| `road_snap_daily_cap` | `number` | `150` | Clamped to `0–300`. |
| `enable_zone_edit` | `boolean` | `false` | Defaults to `false` standalone and `true` from integration. |
| `navigation_provider` | `amap \| apple \| both` | `both` | Navigation buttons on entity views. |

`AMap.PlaceSearch` needs no YAML flag.
It uses a `60`-entry `24`-hour cache and a `120` daily limit per browser.

## 3. Per-Entity Objects and `coord_type`

The `entities` array accepts string IDs and object entries with these fields:

| Field | Type | Values / Range | Description |
| --- | --- | --- | --- |
| `entity` | `string` | Required | `person.*`, `device_tracker.*`, or `zone.*` entity ID. |
| `name` | `string` | — | Custom display label (the active user always displays as `我`). |
| `coord_type` | `string` | `auto \| wgs84 \| gcj02 \| bd09` | Source datum. `auto` treats inputs as `wgs84` and converts to `gcj02`. |
| `focus_zoom` | `number` | `1–20` | Zoom target when you select this entity. |
| `label_mode` | `string` | `avatar \| icon \| name` | Marker style override. |

## 4. Copy-Ready YAML Examples

### Example 1: Inherit Integration Defaults

```yaml
type: custom:ha-amap-card
```

### Example 2: Selected Entities with Mixed Datums

```yaml
type: custom:ha-amap-card
show_all: false
entities:
  - entity: person.alex
    name: Alex
    coord_type: wgs84
    focus_zoom: 16
  - entity: device_tracker.demo_car
    name: Demo Car
    coord_type: gcj02
    label_mode: icon
  - zone.home
```

### Example 3: Compact Grid Dashboard Card

```yaml
type: custom:ha-amap-card
aspect_ratio: 16:9
theme_mode: dark
dark_map_style: amap://styles/grey
show_zone_radius: true
hours_to_show: 0
default_layers:
  satellite: false
  road_net: false
  traffic: true
```

### Example 4: Standalone Credentials with Strict Limits

```yaml
type: custom:ha-amap-card
amap_key: YOUR_AMAP_WEB_JS_KEY
security_js_code: YOUR_AMAP_SECURITY_CODE
service_host: /_AMapService
enable_geocoder: true
geocoder_grid_meters: 200
geocoder_daily_cap: 50
enable_road_snap: true
road_snap_daily_cap: 100
enable_zone_edit: false
```
