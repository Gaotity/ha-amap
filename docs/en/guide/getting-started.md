# Getting Started

This guide explains how to get AMap credentials, install `HA AMap`, and do a connectivity test.

## 1. Create AMap Console Credentials

Open the [AMap Open Platform console](https://lbs.amap.com/) and create an application with a key:

1. Select **`Web端(JS API)`** as the key platform type.
2. Record the key (`amap_key`) and the security code (`securityJsCode`).
3. Leave the Referer whitelist empty.
   Home Assistant sends `Referrer-Policy: no-referrer`.
   If you add a domain to the whitelist on a LAN or Tailnet, AMap sends error `10006`.
4. Keep the account balance at `0.00` RMB.
   Do not buy traffic packs or enable automatic charges.

::: warning Why Web Service Keys Cause Error 10009
A Web Service key does not support AMap JS API 2.0 maps or style requests.
If you select a Web Service key, AMap sends error `10009 (USERKEY_PLAT_NOMATCH)`.
:::

## 2. Install the Integration

### Option A: Home Assistant Marketplace or HACS

1. Open **Settings -> Marketplace** (or **HACS**) in Home Assistant.
2. Add `https://github.com/Gaotity/ha-amap` as a custom repository of type **Integration**.
3. Download **HA AMap**.
4. Restart Home Assistant.

### Option B: Manual `ha_amap.zip` Installation

1. Download `ha_amap.zip` from [GitHub Releases](https://github.com/Gaotity/ha-amap/releases).
2. Extract the archive contents directly into `/config/custom_components/ha_amap/`.
3. Make sure that `/config/custom_components/ha_amap/` directly contains `manifest.json`, `__init__.py`, and
   `frontend/ha-amap.js`.
4. Restart Home Assistant.

::: info Version and Runtime Requirements
Version `0.7.7` requires Home Assistant `2024.7.0` or later.
The Python integration has zero external PyPI packages (`requirements: []`).
:::

## 3. Configure the Integration and Sidebar Panel

1. Open **Settings -> Devices & Services -> Add Integration**, and select **HA AMap**.
2. Enter your `amap_key` and `security_js_code`.
   The flow sends one style probe to `https://webapi.amap.com/v4/map/styles` with a `6`-second timeout.
3. Keep **`use_proxy`** enabled (default `true`).
4. Submit the form and refresh your browser.
   The sidebar shows a full-screen map entry with the default title `地图 · 高德` and icon `mdi:map`.

::: tip Default Difference Between Integration and Standalone Card
In integration options, `enable_road_snap` and `enable_zone_edit` default to `true`.
On a standalone Lovelace card without the integration, both options default to `false`.
:::

## 4. Add a Minimal Dashboard Card

The integration registers `ha-amap-card` automatically.
After integration configuration, a dashboard card needs no duplicate keys:

```yaml
type: custom:ha-amap-card
```

To override credentials on one standalone card:

```yaml
type: custom:ha-amap-card
amap_key: YOUR_AMAP_WEB_JS_KEY
security_js_code: YOUR_AMAP_SECURITY_CODE
show_all: true
```

## 5. Do a Connectivity Self-Test

1. Open the visual card editor in Home Assistant.
2. Select **测试高德 Key 与样式连通性**.
3. Wait up to `6` seconds for the probe to `/v4/map/styles` (with `referrerPolicy: "no-referrer"`).
4. Confirm that the result shows status code `10000`.
   If you see `10006`, `10008`, or `10009`, read [Troubleshooting](/en/guide/troubleshooting).

For version history and support channels, read
[CHANGELOG.md](https://github.com/Gaotity/ha-amap/blob/main/CHANGELOG.md) and
[SUPPORT.md](https://github.com/Gaotity/ha-amap/blob/main/SUPPORT.md).
