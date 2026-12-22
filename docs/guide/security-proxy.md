# 安全代理与配额保护

`ha-amap` 默认启用服务端安全代理 `/_AMapService`，在 Home Assistant 后端保管 `securityJsCode`，
并在浏览器端通过插件白名单、每日配额预算、本地缓存与初始化熔断器共同限制高德 API 调用。

## 1. `/_AMapService` 代理工作流

当 `use_proxy` 为 `true` 且集成已填写 `security_js_code` 时，代理模式处于激活状态：

```text
浏览器 (ha-amap-card)
  │  1. WebSocket: ha_amap/config
  ▼
Home Assistant (websocket.py)
  │  2. 返回 service_host: "/_AMapService"，security_js_code: ""
  ▼
AMap JS API 2.0 (_AMapSecurityConfig.serviceHost)
  │  3. 请求 /_AMapService/<path>?key=<key>&...
  ▼
AmapServiceProxyView (proxy.py)
  │  4. 校验路径白名单与 key，剥离客户端 jscode，注入服务端 jscode
  ▼
webapi.amap.com / restapi.amap.com
```

### 关键安全行为

- **密钥隔离**：`build_frontend_config_payload()` 在代理激活时返回空字符串 `security_js_code: ""`，
  同时返回 `service_host: "/_AMapService"`。
- **参数校验**：`build_proxied_query()` 会移除客户端传入的任意 `jscode` 参数（不区分大小写）。
  如果请求中的 `key` 与集成配置的 `amap_key` 不一致，代理直接返回 HTTP `403`。
- **路径遍历防护**：拒绝空路径、含首尾空白、以及包含 `..`、`\`、`@`、`://`、`\r`、`\n` 或 `\x00` 的子路径。
- **认证说明**：由于高德 SDK 的 JSONP 与 XHR 请求无法附带 Home Assistant Bearer Token，
  `AmapServiceProxyView` 设置 `requires_auth = False`，依靠路径白名单与 `key` 精确匹配控制访问。
- **方法与超时**：仅允许 `GET` 与 `POST`，上游超时为 `10` 秒；上游网络或超时错误返回 HTTP `502`。
- **响应 MIME 保护**：仅放行 `application/json`、`application/javascript`、`text/javascript`、`text/plain`。
  对于包含 `callback`、`callback2`、`cb`、`cbk` 参数或 JSONP 函数前缀的响应，统一改写为
  `application/javascript; charset=utf-8`，以兼容 `X-Content-Type-Options: nosniff`。

### 允许转发的路径白名单

下表严格对应 `custom_components/ha_amap/proxy.py` 中的 `resolve_amap_upstream_url()`：

| 入站子路径 | 上游目标地址 | 用途 |
| --- | --- | --- |
| `v4/map/styles` | `https://webapi.amap.com/v4/map/styles` | 地图样式与连通性探测 |
| `v4/map/styles2` | `https://webapi.amap.com/v4/map/styles2` | 新版地图样式 |
| `count` | `https://webapi.amap.com/count` | 高德 JS API 计数接口 |
| `v4/grasproad/driving` | `https://restapi.amap.com/v4/grasproad/driving` | 轨迹纠偏服务 |
| `^v3/[A-Za-z0-9_/-]+$` | `https://restapi.amap.com/{clean}` | v3 REST 接口（如 `v3/place/text`、`v3/direction/walking`、`v3/direction/driving`） |

未命中白名单的路径返回 HTTP `404 (Unsupported AMap proxy path)`。
当 `use_proxy` 关闭时，代理返回 HTTP `404 (AMap proxy is disabled)`。

## 2. 直连模式（`use_proxy: false`）的权衡

| 维度 | 代理模式（默认 `use_proxy: true`） | 直连模式（`use_proxy: false`） |
| --- | --- | --- |
| `securityJsCode` 暴露 | 不发送至浏览器，仅保存在后端 | 通过 `ha_amap/config` 发送至前端内存 |
| 适用场景 | 常规部署、公网访问、多用户共享 | 内网调试或后端无法直连高德公网的场景 |
| 脚本拦截恢复 | 支持回退请求 `/_AMapService/v3/place/text` 与 `v3/direction/*` | 无后端 REST 回退通道 |
| HA 服务器出站要求 | HA 服务器需能访问 `webapi.amap.com` 与 `restapi.amap.com` | 仅浏览器需要访问高德接口 |

修改 `use_proxy` 或凭据后，如遇旧的 JS API 拦截报错，请重启 Home Assistant 并硬刷新浏览器。
安全漏洞报告方式请参阅 [SECURITY.md](https://github.com/Gaotity/ha-amap/blob/main/SECURITY.md)。

## 3. 客户端插件白名单

`src/amap/plugin-allowlist.ts` 仅允许按功能开关加载以下 7 个高德插件：

- `AMap.MarkerCluster`：聚合未在区域内的实体标记。
- `AMap.CircleEditor`：仅在 `enable_zone_edit: true` 且当前用户为管理员时放行。
- `AMap.Geocoder`：仅在 `enable_geocoder: true` 时放行。
- `AMap.Driving`、`AMap.Walking`、`AMap.GraspRoad`：仅在 `enable_road_snap: true` 时放行。
- `AMap.PlaceSearch`：仅在用户主动提交搜索查询时放行。

## 4. 配额上限、本地缓存与串行队列

所有基于 `localStorage` 的配额计数器均按浏览器本地日历日（`YYYY-MM-DD`）重置。
如果高德返回错误码 `10003 (DAILY_QUERY_OVER_LIMIT)` 或 `10004 (ACCESS_TOO_FREQUENT)`，
`GeocoderDailyBudget` 会立即锁定当日后续请求，直到次日零点。

| 服务 | 存储键（缓存 / 预算） | 缓存 TTL | LRU 上限 | 最小间隔 | 单次超时 | 默认日上限（最大） |
| --- | --- | --- | --- | --- | --- | --- |
| `GeocoderService` | `ha-amap-card:geocoder-cache:v1` / `ha-amap-card:geocoder-budget:v1` | `24h`（`86400000 ms`） | `200` 条 | `550 ms` | `8 s` | `100`（上限 `200`） |
| `RoadSnapService` | `ha-amap-card:road-snap-cache:v0.7.7` / `ha-amap-card:road-snap-budget:v5` | `24h`（`86400000 ms`） | `80` 条 | `220 ms` | `10 s` | `150`（上限 `300`） |
| `PlaceSearchService` | `ha-amap-card:place-search-cache:v1` / `ha-amap-card:place-search-budget:v1` | `24h`（`86400000 ms`） | `60` 条 | `200 ms` | `10 s` | `120`（上限 `200`） |
| `CorridorMemoryCache` | 仅内存 `Map`（无 `localStorage` 写入） | `30 min`（`1800000 ms`） | 按实体键 | 复用 HA WS | — | `0` 高德配额（默认回看 `7` 天） |

::: info 浏览器维度统计
客户端配额预算仅在当前浏览器生效。清除浏览器站点数据或使用无痕模式会重置本地计数，
因此请务必在高德控制台同时保持账户余额为 `0.00` 元。
:::

## 5. 地图初始化熔断器（`mapInitCircuitBreaker`）

`src/amap/circuit-breaker.ts` 通过单例状态机防止地图异常时无限重试消耗配额：

- **频率触发**：`60` 秒窗口内初始化尝试达到 `10` 次时，状态切换为 `OPEN`（`rate_limit`）。
- **连续失败触发**：连续初始化失败达到 `3` 次时，状态切换为 `OPEN`（`consecutive_failures`）。
- **超限触发**：一旦捕获 `10003` 或 `DAILY_QUERY_OVER_LIMIT`，立即切换为 `OPEN`（`over_limit`）。
- **恢复方式**：熔断后不会自动恢复，仅在用户排查问题并点击错误卡片上的 **重试** 按钮（调用 `manualReset()`）后才回到 `CLOSED`。
