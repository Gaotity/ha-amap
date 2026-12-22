# Troubleshooting

This page lists common AMap error codes, proxy restarts, cache refresh steps, breaker recovery, and privacy checks.

## 1. Common AMap Error Codes

These entries match `AMAP_ERROR_GUIDANCE` (`src/editor/amap-diagnostics.ts`) and `_INFOCODE_ERRORS`
(`custom_components/ha_amap/config_flow.py`):

| Code | Info | Cause | Action |
| --- | --- | --- | --- |
| `10001` | `INVALID_USER_KEY` | Invalid or disabled key | Copy `amap_key` again and enable it in the AMap console. |
| `10002` | `SERVICE_NOT_AVAILABLE` | Service disabled for key | Enable the target service in the AMap console. |
| `10003` | `DAILY_QUERY_OVER_LIMIT` | Daily quota limit hit | Local budget and breaker lock requests until midnight. |
| `10004` | `ACCESS_TOO_FREQUENT` | QPS rate limit hit | Wait and let the daily budget pause extra calls. |
| `10006` | `INVALID_USER_DOMAIN` | Referer whitelist rejected request | Keep the AMap Referer whitelist empty. |
| `10008` | `INVALID_USER_SCODE` | Security code mismatch or late load | Save `amap_key` and `security_js_code` together, then refresh. |
| `10009` | `USERKEY_PLAT_NOMATCH` | Wrong key platform type | Replace the Web Service key with a **`Web端(JS API)`** key. |
| `10012` | `INSUFFICIENT_PRIVILEGES` | Missing style permission | Enable map style permissions for the `Web端(JS API)` key. |

## 2. Proxy Errors (`404`, `502`, or Blocked Scripts)

If road match reports blocked scripts or the browser shows `404` or `502` on `/_AMapService/...`:

1. Restart Home Assistant after each integration update to register `AmapServiceProxyView` again.
2. Confirm that `use_proxy` is `true` and `security_js_code` is not empty.
3. Make sure that the Home Assistant host can reach `webapi.amap.com` and `restapi.amap.com` within `10` seconds.
4. Configure any external reverse proxy to pass `/_AMapService/` queries without cache or query removal.

## 3. Refresh Browser Cache After Updates

The integration serves `/ha_amap_static/ha-amap.js?v=<VERSION>` with `cache_headers=True`.
If an update does not show in the UI:

1. Restart Home Assistant to update the registered module URL.
2. Press `Ctrl+Shift+R` (or `Cmd+Shift+R`) in your desktop browser.
3. In the Home Assistant Companion App, open **Settings -> Debugging -> Reset frontend cache**.

## 4. Circuit Breaker Recovery

The card shows `地图加载已熔断保护` when `mapInitCircuitBreaker` is `OPEN`.
This occurs after `10` attempts in `60` seconds, `3` consecutive errors, or code `10003`.

1. Correct the primary cause (key type, Referer whitelist, security code, or network access).
2. Run **测试高德 Key 与样式连通性** in the card editor and confirm code `10000`.
3. Select **重试** on the breaker card to invoke `manualReset()`.

## 5. Privacy Redaction Before Issues

Remove all items below before you open an issue on [GitHub Issues](https://github.com/Gaotity/ha-amap/issues):

- [ ] Real `amap_key` and `security_js_code` values.
- [ ] Real home, work, or school names and street addresses.
- [ ] Real latitude and longitude values (use synthetic points instead).
- [ ] Real `person.*`, `device_tracker.*`, or `zone.*` entity IDs and avatar URLs.
- [ ] LAN IPs, Tailnet hostnames, public Home Assistant URLs, and tokens.
- [ ] Map screenshots that show personal locations or frequent places.

Read [SUPPORT.md](https://github.com/Gaotity/ha-amap/blob/main/SUPPORT.md) for more support channels.
