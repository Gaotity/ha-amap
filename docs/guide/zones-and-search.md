# 地点搜索与区域编辑

本页说明如何使用按需地点搜索、在地图上创建与编辑 Home Assistant 区域，
以及区域圆圈淡出、徽章避让和驻留记录抖动合并的行为。

## 1. 地点搜索（`AMap.PlaceSearch`）

`PlaceSearchService`（`src/amap/place-search-service.ts`）无需单独配置开关，但**仅在用户主动提交搜索词时**发起请求：

- **本地缓存与限额**：使用 `60` 条、`24` 小时 TTL 的 `localStorage` LRU 缓存（键忽略大小写）、
  `200 ms` 最小调用间隔、`10 s` 超时与每日 `120` 次浏览器上限。
- **单页返回**：每次搜索返回最多 `8` 条 POI 结果（`pageSize: 8` / `offset: 8`）。
- **代理回退**：若 JS API 插件加载或请求失败，且已配置 `service_host` 与 `amap_key`，
  会自动回退请求 `/_AMapService/v3/place/text`。
- **一键创建区域**：管理员可在搜索结果上直接点击创建区域按钮，以该 POI 的 GCJ-02 坐标作为区域草稿中心。

## 2. 管理员区域编辑

在 `enable_zone_edit: true` 且当前登录用户具有管理员权限（`hass.user.is_admin`）时，可新增、移动、缩放或删除区域。

### Shadow-DOM 拖拽手柄

由于高德原生编辑器插件在 Shadow DOM 嵌套场景下容易丢失事件，
`src/amap/map-renderer.ts` 实现了独立的 Shadow-DOM 安全手柄：

- **圆心手柄（`data-circle-handle="center"`）**：支持指针捕获（`setPointerCapture`）拖拽，
  拖动期间临时关闭地图平移（`dragEnable: false`）；也可以直接点击地图空白处将圆心移动至点击位置。
- **半径手柄（`data-circle-handle="radius"`）**：拖动时沿当前方位角实时重算球面半径，
  并在旁侧胶囊（`data-zone-radius-pill`）中实时显示整数米数，自动根据方向左右翻转避免遮挡。

### GCJ-02 到 WGS-84 保存与区域类型限制

Home Assistant 使用 WGS-84 存储区域坐标。保存时 `computeDraftWgs84()` 调用 `gcj02ToWgs84()`
并将结果保留 `6` 位小数，再按区域类型调用不同的 WebSocket 接口（`src/data/zones.ts`）：

| 区域类型 | 编辑接口 | 半径范围 | 是否可删除 |
| --- | --- | --- | --- |
| 默认家区域（`zone.home`） | `config/core/update` | `1–50000 m` | 否（前端与逻辑层均拒绝删除） |
| UI 存储区域（Storage Zones） | `zone/create`、`zone/update`、`zone/delete` | `10–50000 m` | 是（通过 `config/entity_registry/get` 与 `zone/list` 解析 ID） |
| YAML 只读区域 | 不支持 | 只读 | 否（无法解析存储 ID 时会提示错误） |

## 3. `45s` 驻留抖动合并

GPS 处于区域边界时，实体状态或区域人数可能短时闪跳为 `not_home`、`unavailable`、`unknown` 或 `0`。
`coalesceTransientBlips()`（`src/data/history.ts`）会检查相邻三段状态：

- 当中间段属于瞬态离开键（`persons:`、`count:0`、`state:not_home`、`state:unavailable`、`state:unknown`）；
- 前后两段状态完全一致且均非瞬态离开；
- 中间段持续时间 `< 45 s`（`TRANSIENT_BLIP_MAX_MS = 45_000`）；

满足上述条件时，将三段合并为一段连续驻留记录，保持时间轴简洁。

## 4. 缩放自适应圆圈与徽章避让

为避免缩小时多个区域圆圈和图标挤成一团，`src/amap/map-renderer.ts` 随缩放级别动态调整视觉密度：

- **圆圈透明度平滑淡出**：`circlePixelRadius()` 实时换算区域在当前纬度与缩放级别下的像素半径，
  `circleZoomFade()` 在 `<= 28 px` 时将不透明度平滑降为 `0`，在 `>= 38 px` 时恢复为 `1`。
  轨迹回放期间额外乘以 `0.28`（播放中）或 `0.58`（暂停中）。
- **徽章优先级避让**：按 `选中区域 (4) > zone.home (3) > 有人驻留 (2) > 主动区域 (1) > 被动区域 (0)` 排序，
  保证任意两个可见徽章中心距不小于 `34 px`（`32 px` 徽章加 `2 px` 间隙）；
  对于有人驻留的区域，额外预留上方 `34 px` 空间给成员头像堆叠。低优先级重叠徽章会标记 `data-zone-occluded="true"` 并隐藏。
