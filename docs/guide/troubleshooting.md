# 故障排查

本页汇总常见高德错误码、代理重启步骤、缓存清理与熔断恢复方式，并提供提交 Issue 前的隐私脱敏清单。

## 1. 常见高德错误码

对应源代码中的 `AMAP_ERROR_GUIDANCE`（`src/editor/amap-diagnostics.ts`）与 `_INFOCODE_ERRORS`
（`custom_components/ha_amap/config_flow.py`）：

| 错误码 | 标识 | 含义与原因 | 处理方式 |
| --- | --- | --- | --- |
| `10001` | `INVALID_USER_KEY` | Key 无效或未启用 | 核对 `amap_key` 是否完整复制，并在高德控制台确认 Key 处于启用状态。 |
| `10002` | `SERVICE_NOT_AVAILABLE` | 当前服务不可用 | 检查高德控制台是否已为该应用开通相应服务权限。 |
| `10003` | `DAILY_QUERY_OVER_LIMIT` | 当日配额已耗尽 | 浏览器预算与地图熔断器会自动锁定；等待次日零点重置后再试。 |
| `10004` | `ACCESS_TOO_FREQUENT` | 请求频率超限（QPS） | 稍候片刻再操作；浏览器当日预算会锁定以防止持续触发限流。 |
| `10006` | `INVALID_USER_DOMAIN` | 域名白名单校验失败 | 清空高德控制台的 Referer 白名单（留空），仅使用 `securityJsCode` 或 `/_AMapService`。 |
| `10008` | `INVALID_USER_SCODE` | 安全密钥不匹配或注入过晚 | 确认 `amap_key` 与 `security_js_code` 成对保存；保存后硬刷新浏览器。 |
| `10009` | `USERKEY_PLAT_NOMATCH` | Key 平台类型错误 | 误用了「Web服务」Key，请重新申请 **`Web端(JS API)`** Key。 |
| `10012` | `INSUFFICIENT_PRIVILEGES` | 权限不足 | 在高德控制台确认该 `Web端(JS API)` Key 已启用地图样式相关权限。 |

## 2. 代理路径或脚本加载异常

如果轨迹拟合提示「高德算路脚本被浏览器拦截（请重启 HA 更新代理）」，或浏览器控制台出现 `/_AMapService/...` 返回 `404` / `502`：

1. **重启 Home Assistant**：更新集成文件后，必须重启 HA 才能重新注册 `AmapServiceProxyView` 与静态资源路径。
2. **确认 `use_proxy` 状态**：在集成选项中检查 `use_proxy` 是否开启，以及 `security_js_code` 是否非空。
3. **核对出站连通性**：代理转发超时为 `10` 秒；如果 HA 宿主机无法访问 `webapi.amap.com` 或 `restapi.amap.com`，
   代理会返回 HTTP `502`。
4. **检查反向代理配置**：如果 Home Assistant 前端挂在 Nginx、Caddy 或 Cloudflare 后方，请确保未拦截或缓存
   `/_AMapService/` 前缀请求，也未剥离查询参数。

## 3. 升级后资源仍是旧版本（强制刷新）

集成通过 `/ha_amap_static/ha-amap.js?v=<VERSION>` 注册前端模块，并开启了 `cache_headers=True`。
升级集成后如界面未生效：

1. 重启 Home Assistant（刷新后端模块 URL 与版本号）。
2. 在桌面浏览器执行硬刷新（`Ctrl+Shift+R` 或 `Cmd+Shift+R`）。
3. 在 Home Assistant Companion App 中打开 **设置 -> 调试 -> 重置前端缓存**（或完全退出后重开）。

## 4. 地图初始化熔断恢复

当卡片显示「地图加载已熔断保护」时，说明 `mapInitCircuitBreaker` 已进入 `OPEN` 状态：

- 原因可能是 `60` 秒内尝试超过 `10` 次、连续失败 `3` 次，或遇到错误码 `10003`。
- 先修正底层问题（Key 类型、白名单、`securityJsCode` 或网络连通性）。
- 在卡片编辑器运行 **测试高德 Key 与样式连通性**，确认返回 `10000`。
- 点击错误遮罩卡片上的 **重试** 按钮，调用 `manualReset()` 恢复加载。

## 5. 提交 Issue 前的隐私脱敏清单

在 [GitHub Issues](https://github.com/Gaotity/ha-amap/issues) 提交缺陷报告前，请逐项检查并删除以下敏感信息：

- [ ] 移除真实 `amap_key` 与 `security_js_code`。
- [ ] 移除家庭、公司或学校等真实名称与完整街道地址。
- [ ] 移除真实经纬度坐标（请使用合成测试坐标代替）。
- [ ] 移除真实 `person.*`、`device_tracker.*`、`zone.*` 实体 ID 与头像 URL。
- [ ] 移除局域网 IP、Tailnet 域名、公网 Home Assistant URL 与访问令牌。
- [ ] 截图前遮挡地图上的个人位置与常去地点。

更多支持渠道请参阅 [SUPPORT.md](https://github.com/Gaotity/ha-amap/blob/main/SUPPORT.md)。
