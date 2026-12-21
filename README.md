# ha-amap

`ha-amap` is a Home Assistant custom integration that adds a full-screen AMap sidebar panel and registers the
`ha-amap-card` Lovelace card. It uses AMap JS API 2.0.

## Preview

| Mobile (Dark) | Desktop (Dark) |
| --- | --- |
| ![Mobile Dark Preview](docs/images/preview-mobile-dark.png) | ![Desktop Dark Preview](docs/images/preview-desktop-dark.png) |

## Features

- The integration adds a full-screen map panel to the Home Assistant sidebar after one configuration step.
- The integration loads `ha-amap-card` automatically, so dashboard cards can use the shared integration credentials.
- The optional `/_AMapService` backend proxy keeps `securityJsCode` on the Home Assistant server and out of browsers.
- The card renders `person`, `device_tracker`, and `zone` entities on an AMap WebGL vector map.
- The card adapts the layout at `600px` width for phones, tablets, and desktops.
- The card shows a touch bottom sheet with `collapsed`, `half`, and `full` positions on narrow screens.
- The card shows a collapsible left panel on wide screens, and it shows a compact map in short grid cards.
- The card changes between dark and light map styles from the Home Assistant theme at zero quota cost.
- The card mirrors AMap dynamic styles into enclosing Shadow DOM roots so drag and wheel controls work.
- The card adds controls for zoom, marker cluster toggle, viewport center, satellite tiles, road networks, and traffic.
- The card changes `wgs84`, `gcj02`, and `bd09` coordinates locally with zero AMap API requests.
- The card opens navigation links in AMap or Apple Maps from entity views.
- The card gets entity history from Home Assistant, shows gradient tracks on the map, and shows when entities stay in zones.
- The card moves a marker at steady distance speed along the history track with 6h, 12h, 24h, and 48h ranges.
- The card filters track positions and heading with an RTS smoother, and it uses G1 Clothoid curves as a fallback.
- The card keeps 7 days of local entity history in a cache to find usual waypoints and adjust sparse route scores.
- When `enable_road_snap` is `true`, the card scores each candidate route with GPS anchors, heading, turn count, travel time, and history.
- The card shows high-confidence roads as solid lines and simulated roads as dashed lines, with GPS anchor dots and a confidence strip.
- The card separates trips by brightness and shows long data gaps without road matches as dashed lines.
- History playback pulls out to a cruise zoom, keeps the marker inside a central viewport box, and pauses follow on user input.
- When `enable_geocoder` is `true`, the card uses zones, grid cells, a 24-hour local cache, and daily browser limits.
- The visual editor gives a standard fallback form, per-entity `coord_type` settings, and a check for AMap key connection.
- When `enable_zone_edit` is `true`, administrators can add, move, change the radius of, and delete zones on the map.
- The card uses a circuit breaker for map initialization, an allowlist for plugins, and a browser geocoder limit.

## Quota and Network Notices

Keep your AMap account balance at `0.00` RMB without traffic packs or automatic billing to prevent fees.

Client-side limits operate for each browser. If you erase browser storage, the counts start from zero again.

Keep the AMap Referer whitelist empty on private Tailnet or LAN networks because Home Assistant sends
`Referrer-Policy: no-referrer`.

Make a key of type `Web端(JS API)` in the AMap console. Record both `amap_key` and `security_js_code`.

Keep `enable_geocoder` at `false` unless you want `AMap.Geocoder` calls.

## Installation

### Home Assistant Marketplace or HACS

1. Open **Settings -> Marketplace** (or **HACS**) in Home Assistant.
2. Add `https://github.com/Gaotity/ha-amap` as a custom repository of type **Integration**.
3. Download `HA AMap`.
4. Restart Home Assistant.
5. Open **Settings -> Devices & Services -> Add Integration**, and select **HA AMap**.
6. Enter your `amap_key` and `security_js_code`.
7. Open the sidebar entry (default title: `高德地图`).

### Manual Installation

1. Get `ha_amap.zip` from the latest GitHub release.
2. Extract the archive contents into `/config/custom_components/ha_amap/`.
3. Restart Home Assistant.
4. Open **Settings -> Devices & Services -> Add Integration**, and select **HA AMap**.

## Security Proxy Mode

When `use_proxy` is `true` (default), the integration registers `/_AMapService` on Home Assistant.
The WebSocket endpoint `ha_amap/config` returns `service_host: "/_AMapService"` and omits `security_js_code`.
The backend adds `jscode` only to allowlisted AMap style, count, `v3`, and `v4/grasproad/driving` requests that match the configured key.
When `use_proxy` is `false`, browsers send requests directly to AMap with `security_js_code`.

## Card Configuration

Dashboard cards inherit credentials and defaults from the HA AMap integration when `amap_key` is empty:

```yaml
type: custom:ha-amap-card
```

You can also override any field for one card:

```yaml
type: custom:ha-amap-card
amap_key: YOUR_AMAP_WEB_JS_KEY
security_js_code: YOUR_AMAP_SECURITY_CODE
show_all: true
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `string` | `custom:ha-amap-card` | Card type identifier. |
| `amap_key` | `string` | `""` | AMap Web JS API key. Inherits the integration key when empty. |
| `security_js_code` | `string` | `""` | AMap security key that goes with `amap_key`. |
| `service_host` | `string` | - | Optional reverse proxy path, for example `/_AMapService`. |
| `theme_mode` | `auto \| dark \| light` | `auto` | Theme mode for dark or light map style selection. |
| `dark_map_style` | `string` | `amap://styles/dark` | Map style URL for dark mode, for example `amap://styles/grey`. |
| `light_map_style` | `string` | `amap://styles/whitesmoke` | Map style URL for light mode. |
| `show_all` | `boolean` | `true` | Includes all `person`, `zone`, and standalone `device_tracker` entities. |
| `entities` | `array` | `[]` | List of entity IDs or entity objects with `coord_type`. |
| `auto_fit` | `boolean` | `true` | Moves the map view to show entities inside the clear viewport. |
| `fit_zones` | `boolean` | `false` | Includes zones in automatic viewport calculations. |
| `show_zone_radius` | `boolean` | `false` | Shows zone radius circles on the `people` tab. |
| `cluster_markers` | `boolean` | `true` | Puts unzoned markers in groups with `AMap.MarkerCluster`. |
| `default_zoom` | `number` | `12` | Initial zoom level when no points are in view. |
| `aspect_ratio` | `string` | - | Optional aspect ratio for compact grid cards, for example `16:9`. |
| `default_tab` | `people \| devices \| zones` | `people` | Initial overview tab. |
| `default_sheet_snap` | `collapsed \| half \| full` | `half` | Initial bottom sheet position on mobile. |
| `hours_to_show` | `number` | `24` | History span in hours for entity history. |
| `view_mode` | `2D \| 3D` | `2D` | AMap camera mode. |
| `default_layers` | `object` | `{ satellite: false, road_net: false, traffic: false }` | Initial state of map layers. |
| `enable_geocoder` | `boolean` | `false` | Lets the card call `AMap.Geocoder` for street names. |
| `geocoder_grid_meters` | `number` | `100` | Grid dimension in meters for geocoder cache keys. |
| `geocoder_daily_cap` | `number` | `100` | Daily browser limit for `AMap.Geocoder` with a maximum of `200`. |
| `enable_road_snap` | `boolean` | `false` | Aligns dense history track parts to AMap roads. The panel enables this option by default. |
| `road_snap_daily_cap` | `number` | `150` | Daily browser limit for AMap road alignment calls with a maximum of `300`. |
| `enable_zone_edit` | `boolean` | `false` | Enables the administrator zone editor on the map. The panel enables this option by default. |
| `navigation_provider` | `amap \| apple \| both` | `both` | Navigation buttons on entity views. |

### Visual Editor

Open the card editor in Home Assistant to set card overrides, per-entity `coord_type`, and geocoder settings.

- If `ha-form` is not available, the editor shows a standard fallback form for the same fields.
- Use the `entities.coord_type` section to set `auto`, `wgs84`, `gcj02`, or `bd09` for each entity.
- Select **测试高德 Key 与样式连通性** to do a check of the AMap style endpoint and see error code help (`10006`, `10008`, `10009`).

## License

This repository uses the MIT License. Refer to [LICENSE](LICENSE).
