# ha-amap

`ha-amap` is a Home Assistant custom integration that adds a full-screen AMap sidebar panel and registers the
`ha-amap-card` Lovelace card. It uses AMap JS API 2.0.

Read the documentation site in [简体中文](https://open.gaotity.com/ha-amap/) or [English](https://open.gaotity.com/ha-amap/en/).

## Preview

| Desktop Overview (Dark) | Mobile Overview (Dark) |
| --- | --- |
| ![Desktop Overview Dark Preview](docs/images/preview-desktop-dark.png) | ![Mobile Overview Dark Preview](docs/images/preview-mobile-dark.png) |
| History Trajectory Playback (Dark) | Zone Editor with Drag Handles (Dark) |
| ![History Trajectory Playback Dark Preview](docs/images/preview-trajectory-dark.png) | ![Zone Editor Dark Preview](docs/images/preview-zone-editor-dark.png) |

## Features

- The integration adds a full-screen map panel to the Home Assistant sidebar after one configuration step.
- The integration loads `ha-amap-card` automatically, so dashboard cards can use the shared integration credentials.
- The optional `/_AMapService` backend proxy keeps `securityJsCode` on the Home Assistant server and out of browsers.
- The card renders `person`, `device_tracker`, and `zone` entities on an AMap WebGL vector map.
- The card uses a 3-tier layout: `mobile` (`<= 600px`), `tablet` (`601px` to `1024px`), and `desktop` (`> 1024px`).
- Short grid cards use a `compact` map mode.
- Panels adjust height to their content, keep headers and controls fixed, and use `4px` rounded scrollbars for nested
  lists.
- The card shows a touch bottom sheet with `collapsed`, `half`, and `full` positions on narrow screens.
- The card changes between dark and light map styles from the Home Assistant theme at zero quota cost.
- The card mirrors AMap dynamic styles into enclosing Shadow DOM roots so drag and wheel controls operate correctly.
- The card adds controls for zoom, marker cluster toggle, viewport center, satellite tiles, road networks, and traffic.
- The card changes `wgs84`, `gcj02`, and `bd09` coordinates locally with zero AMap API requests.
- The card opens navigation links in AMap or Apple Maps from entity views.
- The overview list and zone editor include `AMap.PlaceSearch` only on direct user search.
- Place search uses a 60-entry 24-hour local cache, a `120` daily browser limit, and a `/_AMapService/v3/place/text`
  fallback.
- The card gets entity history from Home Assistant, draws tracks on the map, and shows when entities stay in zones.
- Zone occupancy timelines remove short error states under `45s` between identical states.
- The card moves a marker at steady distance speed along the history track with 6h, 12h, 24h, and 48h ranges.
- The card renders a continuous Retina Canvas2D gradient ribbon through `AMap.CustomLayer`.
- The track ribbon shows simulated road segments with a soft outline and includes a color and confidence legend.
- Track playback locks marker updates to animation frames and pauses follow mode on user input.
- The card filters track positions and heading with an RTS smoother, and it uses G1 Clothoid curves as a fallback.
- The card keeps 7 days of local entity history in a cache to find usual waypoints and adjust sparse route scores.
- When `enable_road_snap` is `true`, the card scores each candidate route with GPS anchors, heading, turn count, travel
  time, and history.
- The card separates trips by brightness and shows long data gaps without road matches as dashed lines.
- When `enable_geocoder` is `true`, the card uses zones, grid cells, a 24-hour local cache, and daily browser limits.
- The visual editor gives a standard fallback form, per-entity `coord_type` settings, and a check for AMap key
  connection.
- When `enable_zone_edit` is `true`, administrators can add, move, resize, and delete zones on the map.
- The zone editor uses Shadow-DOM drag handles for zone center and radius changes.
- Zone circles decrease opacity smoothly at small pixel sizes, and lower-priority badges hide on overlap.
- The card uses a circuit breaker for map initialization, an allowlist for plugins, and daily browser quota limits.

## Quota and Network Notices

Keep your AMap account balance at `0.00` RMB without traffic packs or automatic billing to prevent fees.

Client-side limits operate for each browser. If you erase browser storage, the counts start from zero again.

Keep the AMap Referer whitelist empty on private Tailnet or LAN networks because Home Assistant sends
`Referrer-Policy: no-referrer`.

Make a key of type `Web端(JS API)` in the AMap console. Record both `amap_key` and `security_js_code`.

Keep `enable_geocoder` at `false` unless you want `AMap.Geocoder` calls. `AMap.PlaceSearch` makes requests only after a
user submits a query, with a `120` daily browser limit.

## Installation

### Home Assistant Marketplace or HACS

1. Open **Settings -> Marketplace** (or **HACS**) in Home Assistant.
2. Add `https://github.com/Gaotity/ha-amap` as a custom repository of type **Integration**.
3. Download `HA AMap`.
4. Restart Home Assistant.
5. Open **Settings -> Devices & Services -> Add Integration**, and select **HA AMap**.
6. Enter your `amap_key` and `security_js_code`.
7. Open the sidebar entry (default title: `地图 · 高德`).

### Manual Installation

1. Get `ha_amap.zip` from the latest GitHub release.
2. Extract the archive contents into `/config/custom_components/ha_amap/`.
3. Restart Home Assistant.
4. Open **Settings -> Devices & Services -> Add Integration**, and select **HA AMap**.

## Security Proxy Mode

When `use_proxy` is `true` (default), the integration registers `/_AMapService` on Home Assistant.
The WebSocket endpoint `ha_amap/config` returns `service_host: "/_AMapService"` and omits `security_js_code`.
The backend adds `jscode` only to allowlisted requests that match the configured key.
Allowlisted paths cover AMap styles (`v4/map/styles` and `v4/map/styles2`), `count`, `v4/grasproad/driving`, and `v3`
endpoints (including `v3/place/text` and `v3/direction/*`).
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

`AMap.PlaceSearch` does not need a card flag. It uses a 60-entry 24-hour local cache and a `120` daily browser limit.

### Visual Editor

Open the card editor in Home Assistant to set card overrides, per-entity `coord_type`, and geocoder settings.

- If `ha-form` is not available, the editor shows a standard fallback form for the same fields.
- Use the `entities.coord_type` section to set `auto`, `wgs84`, `gcj02`, or `bd09` for each entity.
- Select **测试高德 Key 与样式连通性** to do a check of the AMap style endpoint and see error code help (`10006`, `10008`,
  `10009`).

## Open-Source Governance

- Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request.
- Read [SECURITY.md](SECURITY.md) to report a security vulnerability privately.
- Read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community behavior rules.
- Read [SUPPORT.md](SUPPORT.md) for troubleshooting steps and support channels.
- Read [CHANGELOG.md](CHANGELOG.md) for version history and the release policy.
- Read [AGENTS.md](AGENTS.md) for repository architecture, library rules, and local checks.

## License

The source code and documentation in this repository use the MIT License. Refer to [LICENSE](LICENSE).
AMap JS API 2.0, map tiles, Web services, and AMap brand marks belong to AutoNavi / AMap and follow the AMap Open
Platform Terms of Service. Users supply their own AMap key and must keep `.amap-logo` and `.amap-copyright` visible and
unaltered.
