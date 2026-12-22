# 配置参考

本页完整列出 `HA AMap` 集成选项与 `ha-amap-card` 卡片 YAML 参数，所有默认值与范围均与源代码保持一致。

## 1. 集成配置与选项（`custom_components/ha_amap`）

首次添加集成时填写核心凭据与侧边栏设置；后续可在 **设置 -> 设备与服务 -> HA AMap -> 配置** 中修改全部选项。
修改后集成会自动重载（`_async_update_listener`）。

| 键名 | 类型 | 默认值（集成） | 说明 |
| --- | --- | --- | --- |
| `amap_key` | `string` | `""`（必填） | 高德 `Web端(JS API)` Key。 |
| `security_js_code` | `string` | `""` | 与 `amap_key` 配对的安全密钥 `securityJsCode`。 |
| `use_proxy` | `boolean` | `true` | 启用 `/_AMapService` 后端代理并在前端隐藏 `securityJsCode`。 |
| `sidebar_enabled` | `boolean` | `true` | 是否在 Home Assistant 侧边栏注册全屏面板。 |
| `sidebar_title` | `string` | `地图 · 高德` | 侧边栏入口标题与面板标题。 |
| `sidebar_icon` | `string` | `mdi:map` | 侧边栏图标。 |
| `require_admin` | `boolean` | `false` | 是否仅允许管理员访问侧边栏面板。 |
| `theme_mode` | `auto \| dark \| light` | `auto` | 地图主题跟随策略。 |
| `dark_map_style` | `string` | `amap://styles/dark` | 暗色地图样式 URL。 |
| `light_map_style` | `string` | `amap://styles/whitesmoke` | 浅色地图样式 URL。 |
| `view_mode` | `2D \| 3D` | `2D` | 初始地图视角模式。 |
| `show_all` | `boolean` | `true` | 自动显示所有 `person`、`zone` 与独立 `device_tracker`。 |
| `auto_fit` | `boolean` | `true` | 自动调整视口框选实体。 |
| `fit_zones` | `boolean` | `false` | 自动框选时是否包含区域。 |
| `show_zone_radius` | `boolean` | `false` | 在「人员」标签页显示区域半径圆圈。 |
| `cluster_markers` | `boolean` | `true` | 使用 `AMap.MarkerCluster` 聚合未入区标记。 |
| `default_zoom` | `number` | `12` | 初始缩放级别（范围 `1–20`）。 |
| `default_tab` | `people \| devices \| zones` | `people` | 默认打开的标签页。 |
| `default_sheet_snap` | `collapsed \| half \| full` | `half` | 移动端底部抽屉默认停靠档位。 |
| `hours_to_show` | `number` | `24` | 历史轨迹默认回看小时数（范围 `0–168`）。 |
| `navigation_provider` | `amap \| apple \| both` | `both` | 详情视图中的外部导航按钮。 |
| `enable_geocoder` | `boolean` | `false` | 允许调用 `AMap.Geocoder` 反地理编码。 |
| `enable_road_snap` | `boolean` | `true` | **集成默认开启**。启用历史轨迹道路拟合。 |
| `enable_zone_edit` | `boolean` | `true` | **集成默认开启**。允许管理员编辑区域。 |
| `geocoder_grid_meters` | `number` | `100` | 逆地理编码缓存网格边长（米，范围 `10–1000`）。 |
| `geocoder_daily_cap` | `number` | `100` | 单浏览器每日 Geocoder 上限（范围 `0–200`）。 |
| `road_snap_daily_cap` | `number` | `150` | 单浏览器每日贴路请求上限（范围 `0–300`）。 |

## 2. 卡片 YAML 参数（`src/config/schema.ts`）

仪表盘卡片未填写 `amap_key` 时，会自动从集成 `ha_amap/config` 继承凭据与默认项；
卡片中显式声明的字段优先级更高。

| 键名 | 类型 | 默认值（卡片） | 校验范围 / 备注 |
| --- | --- | --- | --- |
| `type` | `string` | `custom:ha-amap-card` | 卡片类型标识。 |
| `amap_key` | `string` | `""` | 高德 Web JS API Key；留空时继承集成配置。 |
| `security_js_code` | `string` | `""` | 与卡片 `amap_key` 配对的安全密钥。 |
| `service_host` | `string` | — | 可选代理路径，如 `/_AMapService`。 |
| `theme_mode` | `auto \| dark \| light` | `auto` | 自动跟随 HA 主题或固定暗/亮色。 |
| `dark_map_style` | `string` | `amap://styles/dark` | 支持内置样式或已发布的 GeoHUB 样式 ID。 |
| `light_map_style` | `string` | `amap://styles/whitesmoke` | 浅色地图样式 URL。 |
| `show_all` | `boolean` | `true` | 为 `false` 时仅显示 `entities` 列表中的实体。 |
| `entities` | `array` | `[]` | 实体 ID 字符串数组或对象数组（见下节）。 |
| `auto_fit` | `boolean` | `true` | 初始加载或切换标签页时自动缩放居中。 |
| `fit_zones` | `boolean` | `false` | 自动框选是否计入区域圆圈与图标。 |
| `show_zone_radius` | `boolean` | `false` | 在 `people` 标签页默认绘制区域半径圆圈。 |
| `cluster_markers` | `boolean` | `true` | 聚合不在区域内的人员或设备标记。 |
| `default_zoom` | `number` | `12` | `normalizeConfig` 范围 `1–20`（`ha-form` 输入框为 `3–18`）。 |
| `aspect_ratio` | `string` | — | 紧凑网格卡片宽高比，如 `16:9` 或 `4/3`。 |
| `default_tab` | `people \| devices \| zones` | `people` | 默认总览标签页。 |
| `default_sheet_snap` | `collapsed \| half \| full` | `half` | 移动端抽屉初始位置。 |
| `hours_to_show` | `number` | `24` | 最小 `0`（`0` 表示关闭历史与时间轴）；`ha-form` 范围 `0–168`。 |
| `view_mode` | `2D \| 3D` | `2D` | `3D` 模式下初始俯仰角 `45°` 并显示楼块。 |
| `default_layers` | `object` | `{ satellite: false, road_net: false, traffic: false }` | 若仅设 `satellite: true`，`road_net` 默认同步为 `true`。 |
| `enable_geocoder` | `boolean` | `false` | 关闭时 `AMap.Geocoder` 零配额消耗。 |
| `geocoder_grid_meters` | `number` | `100` | 最小值 `10`（`ha-form` 范围 `10–1000`）。 |
| `geocoder_daily_cap` | `number` | `100` | 代码钳制在 `0–200`。 |
| `enable_road_snap` | `boolean` | `false` | 独立卡片默认 `false`；继承集成时默认 `true`。 |
| `road_snap_daily_cap` | `number` | `150` | 代码钳制在 `0–300`。 |
| `enable_zone_edit` | `boolean` | `false` | 独立卡片默认 `false`；继承集成时默认 `true`。 |
| `navigation_provider` | `amap \| apple \| both` | `both` | 外部导航跳转按钮选项。 |

`AMap.PlaceSearch` 不需要 YAML 开关，固定使用 `60` 条 `24` 小时缓存与每日 `120` 次浏览器上限。

## 3. 实体对象配置与 `coord_type`

`entities` 数组支持混合字符串 ID 与对象条目。对象条目支持以下字段：

| 字段 | 类型 | 可选值 / 范围 | 说明 |
| --- | --- | --- | --- |
| `entity` | `string` | 必填 | `person.*`、`device_tracker.*` 或 `zone.*` 实体 ID。 |
| `name` | `string` | — | 自定义显示名称（当前登录用户固定显示为「我」）。 |
| `coord_type` | `string` | `auto \| wgs84 \| gcj02 \| bd09` | 原始坐标制式。`auto` 按 `wgs84` 处理并转换至 `gcj02`。 |
| `focus_zoom` | `number` | `1–20` | 聚焦该实体时的目标缩放级别。 |
| `label_mode` | `string` | `avatar \| icon \| name` | 实体标记样式覆盖。 |

## 4. 复制即用的 YAML 示例

### 示例 1：继承集成配置（最简）

```yaml
type: custom:ha-amap-card
```

### 示例 2：指定实体与混合坐标系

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

### 示例 3：紧凑网格仪表盘卡片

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

### 示例 4：独立凭据与严格配额上限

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
