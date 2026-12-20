# ha-amap-card

`ha-amap-card` is a custom map card for Home Assistant that uses AMap JS API 2.0.

## Preview

| Mobile (Dark) | Desktop (Dark) |
| --- | --- |
| ![Mobile Dark Preview](docs/images/preview-mobile-dark.png) | ![Desktop Dark Preview](docs/images/preview-desktop-dark.png) |

## Features

- The card renders `person`, `device_tracker`, and `zone` entities on an AMap WebGL vector map.
- The card adapts the layout at `600px` width for phones, tablets, and desktops.
- The card shows a touch bottom sheet with `collapsed`, `half`, and `full` positions on narrow screens.
- The card shows a collapsible left panel on wide screens, and it shows a compact map in short grid cards.
- The card changes between dark and light map styles from the Home Assistant theme at zero quota cost.
- The card adds controls for zoom, marker cluster toggle, viewport center, satellite tiles, road networks, and traffic.
- The card changes `wgs84`, `gcj02`, and `bd09` coordinates locally with zero AMap API requests.
- The card opens navigation links in AMap or Apple Maps from entity views.
- The card gets entity history from Home Assistant, shows gradient tracks on the map, and shows when entities stay in zones.
- The card moves a marker along the history track on the map with 6h, 12h, 24h, and 48h ranges and speed controls.
- When `enable_geocoder` is `true`, the card uses zones, grid cells, a 24-hour local cache, and daily browser limits.
- The visual editor gives a standard fallback form, per-entity `coord_type` settings, and a check for AMap key connection.
- The card uses a circuit breaker for map initialization, an allowlist for plugins, and a browser geocoder limit.

## Quota and Network Notices

Keep your AMap account balance at `0.00` RMB without traffic packs or automatic billing to prevent fees.

Client-side limits operate for each browser. If you erase browser storage, the counts start from zero again.

Keep the AMap Referer whitelist empty on private Tailnet or LAN networks because Home Assistant sends `Referrer-Policy: no-referrer`.

Make a key of type `Web端(JS API)` in the AMap console. Record both `amap_key` and `security_js_code`.

Keep `enable_geocoder` at `false` unless you want `AMap.Geocoder` calls.

## Installation

### HACS

1. Open HACS in Home Assistant.
2. Add this repository URL as a custom dashboard repository.
3. Get `HA AMap Card` in HACS.
4. Open the browser page again.

### Manual Installation

1. Get `ha-amap-card.js` from the latest GitHub release.
2. Put the file in `/config/www/ha-amap-card.js` on your Home Assistant server.
3. Open **Settings -> Dashboards -> Resources** in Home Assistant.
4. Add a JavaScript Module resource with URL `/local/ha-amap-card.js?v=1`.
5. Increase the query string number each time you replace the file so WebView caches update.

## Configuration

Add the card to a `type: panel` view for a full-screen map. You can also add the card to a standard dashboard grid.

```yaml
type: custom:ha-amap-card
amap_key: YOUR_AMAP_WEB_JS_KEY
security_js_code: YOUR_AMAP_SECURITY_CODE
show_all: true
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `string` | `custom:ha-amap-card` | Card type identifier. |
| `amap_key` | `string` | `""` | AMap Web JS API key. |
| `security_js_code` | `string` | `""` | AMap security key that goes with `amap_key`. |
| `service_host` | `string` | - | Optional reverse proxy path for public deployments. |
| `theme_mode` | `auto \| dark \| light` | `auto` | Theme mode for dark or light map style selection. |
| `dark_map_style` | `string` | `amap://styles/dark` | Map style URL for dark mode, for example `amap://styles/grey` or a GeoHUB style ID. |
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
| `enable_zone_edit` | `boolean` | `false` | For administrator zone radius edits in a later release. |
| `navigation_provider` | `amap \| apple \| both` | `both` | Navigation buttons on entity views. |

### Visual Editor

Open the card editor in Home Assistant to set `amap_key`, `security_js_code`, `theme_mode`, `hours_to_show`, and geocoder settings.

- If `ha-form` is not available, the editor shows a standard fallback form for the same fields.
- Use the `entities.coord_type` section to set `auto`, `wgs84`, `gcj02`, or `bd09` for each entity.
- Select **测试高德 Key 与样式连通性** to do a check of the AMap style endpoint and see error code help (`10006`, `10008`, `10009`).

## License

This repository uses the MIT License. Refer to [LICENSE](LICENSE).
