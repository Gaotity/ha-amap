# 快速开始

本指南说明如何申请高德开放平台凭据、安装 `HA AMap` 集成，并完成连通性自检。

## 1. 申请高德开放平台凭据

在 [高德开放平台控制台](https://lbs.amap.com/) 创建应用并添加 Key：

1. 将 Key 的平台类型选择为 **`Web端(JS API)`**。
2. 记录生成的 Key（对应 `amap_key`）与安全密钥（对应 `securityJsCode`）。
3. **保持域名白名单（Referer）为空**。Home Assistant 发送 `Referrer-Policy: no-referrer`，
   如果在私网 LAN 或 Tailnet 环境中填写域名白名单，高德接口会返回错误码 `10006`。
4. **保持账户余额为 `0.00` 元**，不要开通流量包或自动按量扣费，从源头避免产生费用。

::: warning 为什么不能选「Web服务」Key？
「Web服务」Key 不支持 JS API 2.0 矢量地图与样式接口。如果误选，高德会返回 `10009 (USERKEY_PLAT_NOMATCH)`，
地图与样式探测都会失败。
:::

## 2. 安装集成

### 方式一：Home Assistant Marketplace 或 HACS（推荐）

1. 打开 Home Assistant 的 **设置 -> Marketplace**（或 **HACS**）。
2. 将 `https://github.com/Gaotity/ha-amap` 添加为类型为 **Integration** 的自定义仓库。
3. 下载 **HA AMap**。
4. 重启 Home Assistant。

### 方式二：手动安装 `ha_amap.zip`

1. 从 [GitHub Releases](https://github.com/Gaotity/ha-amap/releases) 下载最新的 `ha_amap.zip`。
2. 将压缩包内容直接解压到 `/config/custom_components/ha_amap/`。
   确保目录下直接包含 `manifest.json`、`__init__.py` 与 `frontend/ha-amap.js`。
3. 重启 Home Assistant。

::: info 版本与运行要求
`ha_amap` 当前版本为 `0.7.9`，要求 Home Assistant `2024.7.0` 及以上，且不包含任何外部 PyPI 依赖（`requirements: []`）。
:::

## 3. 配置集成与侧边栏面板

1. 打开 **设置 -> 设备与服务 -> 添加集成**，搜索并选择 **HA AMap**。
2. 填入 `amap_key` 与 `security_js_code`。配置流程会向
   `https://webapi.amap.com/v4/map/styles` 发送一次探测请求（超时 `6` 秒）以校验凭据。
3. 保持 **使用服务端安全代理（`use_proxy`）** 为开启状态（默认 `true`）。
4. 提交后刷新页面，侧边栏会出现全屏地图入口，默认标题为 `地图 · 高德`，图标为 `mdi:map`。

::: tip 集成与卡片默认差异
在集成选项中，`enable_road_snap` 与 `enable_zone_edit` 默认值为 `true`，方便全屏面板开箱即用；
如果只使用独立 Lovelace 卡片且未配置集成，这两项的卡片级默认值为 `false`。
:::

## 4. 添加仪表盘卡片（最小 YAML）

集成会自动注册 `ha-amap-card` 前端模块。配置好集成后，仪表盘卡片无需重复填写凭据：

```yaml
type: custom:ha-amap-card
```

如需在不依赖集成的独立卡片中覆盖凭据：

```yaml
type: custom:ha-amap-card
amap_key: YOUR_AMAP_WEB_JS_KEY
security_js_code: YOUR_AMAP_SECURITY_CODE
show_all: true
```

## 5. 连通性自检

1. 打开卡片的可视化编辑器。
2. 点击 **测试高德 Key 与样式连通性**。
3. 编辑器会使用 `referrerPolicy: "no-referrer"` 请求 `/v4/map/styles`（或配置的 `service_host`），超时 `6` 秒。
4. 看到状态码 `10000` 表示凭据与样式通路正常。如遇 `10006`、`10008`、`10009` 等错误，请查阅[故障排查](/guide/troubleshooting)。

更多治理与版本信息请参阅仓库中的
[CHANGELOG.md](https://github.com/Gaotity/ha-amap/blob/main/CHANGELOG.md) 与
[SUPPORT.md](https://github.com/Gaotity/ha-amap/blob/main/SUPPORT.md)。
