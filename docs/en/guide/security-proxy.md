# Security Proxy and Quota Guards

`ha-amap` enables the `/_AMapService` proxy by default to keep `securityJsCode` on the Home Assistant server.
The frontend also uses a plugin allowlist, daily budgets, local caches, and an initialization breaker to protect quota.

## 1. `/_AMapService` Proxy Flow

The proxy is active when `use_proxy` is `true` and `security_js_code` is not empty:

```text
Browser (ha-amap-card)
  │  1. WebSocket: ha_amap/config
  ▼
Home Assistant (websocket.py)
  │  2. Sends service_host: "/_AMapService" and security_js_code: ""
  ▼
AMap JS API 2.0 (_AMapSecurityConfig.serviceHost)
  │  3. Sends request to /_AMapService/<path>?key=<key>&...
  ▼
AmapServiceProxyView (proxy.py)
  │  4. Examines path allowlist and key, strips client jscode, adds server jscode
  ▼
webapi.amap.com / restapi.amap.com
```

### Security Controls in `proxy.py` and `websocket.py`

- **Secret isolation**: When the proxy is active, `build_frontend_config_payload()` sends `security_js_code: ""` and
  `service_host: "/_AMapService"`.
- **Parameter checks**: `build_proxied_query()` removes any client `jscode` parameter.
  If the request `key` does not agree with `amap_key`, the proxy sends HTTP `403`.
- **Path checks**: The proxy rejects empty paths, whitespace edges, `..`, `\`, `@`, `://`, `\r`, `\n`, and `\x00`.
- **Authentication note**: AMap JSONP and XHR calls cannot include Home Assistant bearer tokens.
  Thus `AmapServiceProxyView` sets `requires_auth = False` and relies on the path allowlist and exact key check.
- **Methods and timeout**: The proxy accepts only `GET` and `POST` with a `10`-second upstream timeout.
  Upstream network errors or timeouts produce HTTP `502`.
- **MIME type filter**: The proxy permits only `application/json`, `application/javascript`, `text/javascript`, and
  `text/plain`.
  Responses with `callback`, `callback2`, `cb`, or `cbk` parameters (or JSONP body prefixes) use
  `application/javascript; charset=utf-8` for `nosniff` compatibility.

### Allowlisted Proxy Paths

This table matches `resolve_amap_upstream_url()` in `custom_components/ha_amap/proxy.py`:

| Inbound Subpath | Upstream URL | Purpose |
| --- | --- | --- |
| `v4/map/styles` | `https://webapi.amap.com/v4/map/styles` | Map styles and connectivity probe |
| `v4/map/styles2` | `https://webapi.amap.com/v4/map/styles2` | Newer map styles endpoint |
| `count` | `https://webapi.amap.com/count` | AMap JS API counter endpoint |
| `v4/grasproad/driving` | `https://restapi.amap.com/v4/grasproad/driving` | Dense track road correction |
| `^v3/[A-Za-z0-9_/-]+$` | `https://restapi.amap.com/{clean}` | v3 REST paths such as `v3/place/text`, `v3/direction/walking`, and `v3/direction/driving` |

Paths outside this allowlist get HTTP `404 (Unsupported AMap proxy path)`.
When `use_proxy` is `false`, all proxy requests get HTTP `404 (AMap proxy is disabled)`.

## 2. Direct Mode (`use_proxy: false`) Effects

| Item | Proxy Mode (default `use_proxy: true`) | Direct Mode (`use_proxy: false`) |
| --- | --- | --- |
| `securityJsCode` exposure | Stays on the Home Assistant server | Sent to browser memory through `ha_amap/config` |
| Best use | Standard, public, and shared instances | Local diagnostics when the server cannot reach AMap |
| Blocked-script backup | Uses `/_AMapService/v3/place/text` and `v3/direction/*` | No server REST backup path |
| Server egress requirement | Home Assistant must reach `webapi.amap.com` and `restapi.amap.com` | Only the browser must reach AMap |

After you change `use_proxy` or credentials, restart Home Assistant and refresh the browser cache.
To report a security issue privately, read [SECURITY.md](https://github.com/Gaotity/ha-amap/blob/main/SECURITY.md).

## 3. Client Plugin Allowlist

`src/amap/plugin-allowlist.ts` permits only these 7 plugins behind explicit gates:

- `AMap.MarkerCluster`: groups markers that sit outside zones.
- `AMap.CircleEditor`: permitted only when `enable_zone_edit` is `true` and the user is an administrator.
- `AMap.Geocoder`: permitted only when `enable_geocoder` is `true`.
- `AMap.Driving`, `AMap.Walking`, and `AMap.GraspRoad`: permitted only when `enable_road_snap` is `true`.
- `AMap.PlaceSearch`: permitted only when a user submits a place query.

## 4. Client Quota Limits, Caches, and Serial Queues

Each `localStorage` budget counter resets on the local calendar date (`YYYY-MM-DD`).
When AMap sends `10003 (DAILY_QUERY_OVER_LIMIT)` or `10004 (ACCESS_TOO_FREQUENT)`, `GeocoderDailyBudget` locks that
service for the rest of the day.

| Service | Storage Keys (Cache / Budget) | Cache TTL | LRU Max | Min Interval | Timeout | Default Daily Cap (Max) |
| --- | --- | --- | --- | --- | --- | --- |
| `GeocoderService` | `ha-amap-card:geocoder-cache:v1` / `ha-amap-card:geocoder-budget:v1` | `24h` (`86400000 ms`) | `200` | `550 ms` | `8 s` | `100` (max `200`) |
| `RoadSnapService` | `ha-amap-card:road-snap-cache:v0.7.7` / `ha-amap-card:road-snap-budget:v5` | `24h` (`86400000 ms`) | `80` | `220 ms` | `10 s` | `150` (max `300`) |
| `PlaceSearchService` | `ha-amap-card:place-search-cache:v1` / `ha-amap-card:place-search-budget:v1` | `24h` (`86400000 ms`) | `60` | `200 ms` | `10 s` | `120` (max `200`) |
| `CorridorMemoryCache` | In-memory `Map` only | `30 min` (`1800000 ms`) | Per entity | HA WS only | — | `0` AMap quota (`7` days) |

::: info Per-Browser Counters
Daily limits apply to each browser separately.
If you erase browser storage or use private mode, the local count starts at zero again.
Keep your AMap account balance at `0.00` RMB as the primary cost limit.
:::

## 5. Map Initialization Circuit Breaker (`mapInitCircuitBreaker`)

The singleton breaker in `src/amap/circuit-breaker.ts` stops automatic retries to protect quota:

- **Rate limit**: opens (`rate_limit`) when initialization attempts reach `10` in a `60`-second window.
- **Consecutive errors**: opens (`consecutive_failures`) after `3` consecutive initialization errors.
- **Over-limit error**: opens immediately (`over_limit`) on `10003` or `DAILY_QUERY_OVER_LIMIT`.
- **Manual recovery**: the breaker stays `OPEN` until a user clicks **重试** (which invokes `manualReset()`).
