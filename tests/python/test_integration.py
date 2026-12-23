"""Unit tests for the HA AMap custom integration."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
import types
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
COMPONENT_DIR = REPO_ROOT / "custom_components" / "ha_amap"


def _install_stubs() -> dict[str, list[object]]:
    recorded: dict[str, list[object]] = {
        "static_paths": [],
        "extra_js": [],
        "removed_extra_js": [],
        "panels": [],
        "removed_panels": [],
        "ws_cmds": [],
        "views": [],
        "reloads": [],
    }

    aiohttp_mod = types.ModuleType("aiohttp")

    class ClientError(Exception):
        pass

    class ClientTimeout:
        def __init__(self, total: float | None = None) -> None:
            self.total = total

    class Response:
        def __init__(
            self,
            status: int = 200,
            text: str = "",
            body: bytes | None = None,
            headers: dict[str, str] | None = None,
        ) -> None:
            self.status = status
            self.text = text
            self.body = body
            self.headers = headers or {}

    class Request:
        pass

    web_mod = types.ModuleType("aiohttp.web")
    web_mod.Response = Response
    web_mod.Request = Request
    aiohttp_mod.ClientError = ClientError
    aiohttp_mod.ClientTimeout = ClientTimeout
    aiohttp_mod.web = web_mod

    vol_mod = types.ModuleType("voluptuous")
    vol_mod.Required = lambda key, default=None: key
    vol_mod.Optional = lambda key, default=None: key
    vol_mod.Schema = lambda mapping: mapping

    ha_mod = types.ModuleType("homeassistant")
    components_mod = types.ModuleType("homeassistant.components")

    frontend_mod = types.ModuleType("homeassistant.components.frontend")
    frontend_mod.add_extra_js_url = lambda hass, url: recorded["extra_js"].append(url)
    frontend_mod.remove_extra_js_url = lambda hass, url: recorded["removed_extra_js"].append(url)
    frontend_mod.async_remove_panel = lambda hass, path, warn_if_unknown=True: recorded[
        "removed_panels"
    ].append(path)

    panel_custom_mod = types.ModuleType("homeassistant.components.panel_custom")

    async def async_register_panel(hass, **kwargs):
        recorded["panels"].append(kwargs)

    panel_custom_mod.async_register_panel = async_register_panel

    http_mod = types.ModuleType("homeassistant.components.http")

    class StaticPathConfig:
        def __init__(self, url_path: str, path: str, cache_headers: bool = True) -> None:
            self.url_path = url_path
            self.path = path
            self.cache_headers = cache_headers

    class HomeAssistantView:
        pass

    http_mod.StaticPathConfig = StaticPathConfig
    http_mod.HomeAssistantView = HomeAssistantView

    ws_mod = types.ModuleType("homeassistant.components.websocket_api")
    ws_mod.ActiveConnection = object
    ws_mod.websocket_command = lambda schema: (lambda fn: fn)
    ws_mod.async_register_command = lambda hass, cmd: recorded["ws_cmds"].append(cmd)

    config_entries_mod = types.ModuleType("homeassistant.config_entries")

    class ConfigEntry:
        pass

    class ConfigFlow:
        def __init_subclass__(cls, domain: str | None = None, **kwargs) -> None:
            super().__init_subclass__(**kwargs)
            cls.domain = domain

    class OptionsFlow:
        pass

    config_entries_mod.ConfigEntry = ConfigEntry
    config_entries_mod.ConfigFlow = ConfigFlow
    config_entries_mod.ConfigFlowResult = dict
    config_entries_mod.OptionsFlow = OptionsFlow

    core_mod = types.ModuleType("homeassistant.core")
    core_mod.HomeAssistant = object
    core_mod.callback = lambda fn: fn

    helpers_mod = types.ModuleType("homeassistant.helpers")
    aiohttp_client_mod = types.ModuleType("homeassistant.helpers.aiohttp_client")
    aiohttp_client_mod.async_get_clientsession = lambda hass: None

    helpers_http_mod = types.ModuleType("homeassistant.helpers.http")
    helpers_http_mod.KEY_HASS = "hass"

    selector_mod = types.ModuleType("homeassistant.helpers.selector")
    for name in (
        "BooleanSelector",
        "IconSelector",
        "NumberSelector",
        "NumberSelectorConfig",
        "SelectSelector",
        "SelectSelectorConfig",
        "TextSelector",
        "TextSelectorConfig",
    ):
        setattr(selector_mod, name, lambda *args, **kwargs: (args, kwargs))

    class _Mode:
        BOX = "box"
        DROPDOWN = "dropdown"
        TEXT = "text"
        PASSWORD = "password"

    selector_mod.NumberSelectorMode = _Mode
    selector_mod.SelectSelectorMode = _Mode
    selector_mod.TextSelectorType = _Mode

    modules = {
        "aiohttp": aiohttp_mod,
        "aiohttp.web": web_mod,
        "voluptuous": vol_mod,
        "homeassistant": ha_mod,
        "homeassistant.components": components_mod,
        "homeassistant.components.frontend": frontend_mod,
        "homeassistant.components.panel_custom": panel_custom_mod,
        "homeassistant.components.http": http_mod,
        "homeassistant.components.websocket_api": ws_mod,
        "homeassistant.config_entries": config_entries_mod,
        "homeassistant.core": core_mod,
        "homeassistant.helpers": helpers_mod,
        "homeassistant.helpers.aiohttp_client": aiohttp_client_mod,
        "homeassistant.helpers.http": helpers_http_mod,
        "homeassistant.helpers.selector": selector_mod,
    }
    sys.modules.update(modules)
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    return recorded


RECORDED = _install_stubs()

import custom_components.ha_amap as ha_amap  # noqa: E402
from custom_components.ha_amap import config_flow, const, proxy, websocket  # noqa: E402


def _collect_keys(obj: object, prefix: str = "") -> set[str]:
    keys: set[str] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            full = f"{prefix}.{k}" if prefix else k
            keys.add(full)
            keys.update(_collect_keys(v, full))
    return keys


class _FakeHttp:
    def __init__(self) -> None:
        pass

    async def async_register_static_paths(self, configs) -> None:
        RECORDED["static_paths"].extend(configs)

    def register_view(self, view) -> None:
        RECORDED["views"].append(view)


class _FakeConfigEntries:
    async def async_reload(self, entry_id: str) -> None:
        RECORDED["reloads"].append(entry_id)


class _FakeHass:
    def __init__(self) -> None:
        self.data: dict[str, object] = {}
        self.http = _FakeHttp()
        self.config_entries = _FakeConfigEntries()


class _FakeEntry:
    def __init__(self, data: dict[str, object], options: dict[str, object] | None = None) -> None:
        self.entry_id = "entry-1"
        self.data = data
        self.options = options or {}
        self.unload_cbs: list[object] = []

    def async_on_unload(self, cb) -> None:
        self.unload_cbs.append(cb)

    def add_update_listener(self, cb):
        return cb


class IntegrationMetadataTests(unittest.TestCase):
    def test_manifest_key_order_and_version_parity(self) -> None:
        manifest = json.loads((COMPONENT_DIR / "manifest.json").read_text("utf-8"))
        pkg = json.loads((REPO_ROOT / "package.json").read_text("utf-8"))
        keys = list(manifest.keys())
        self.assertEqual(keys[:2], ["domain", "name"])
        self.assertEqual(keys[2:], sorted(keys[2:]))
        self.assertEqual(manifest["domain"], const.DOMAIN)
        self.assertEqual(manifest["version"], pkg["version"])
        self.assertEqual(manifest["version"], const.VERSION)
        self.assertEqual(manifest["categories"], ["presence_location"])
        self.assertTrue((COMPONENT_DIR / "brand" / "icon.png").is_file())
        self.assertTrue((COMPONENT_DIR / "brand" / "icon@2x.png").is_file())
        self.assertTrue((COMPONENT_DIR / "brand" / "logo.png").is_file())
        self.assertTrue((COMPONENT_DIR / "brand" / "logo@2x.png").is_file())
        self.assertTrue((COMPONENT_DIR / "brand" / "dark_logo.png").is_file())
        self.assertTrue((COMPONENT_DIR / "brand" / "dark_logo@2x.png").is_file())
        self.assertTrue(manifest["config_flow"])
        self.assertTrue(manifest["single_config_entry"])

    def test_translations_parity(self) -> None:
        strings = json.loads((COMPONENT_DIR / "strings.json").read_text("utf-8"))
        en = json.loads((COMPONENT_DIR / "translations" / "en.json").read_text("utf-8"))
        zh = json.loads((COMPONENT_DIR / "translations" / "zh-Hans.json").read_text("utf-8"))
        self.assertEqual(strings, en)
        self.assertEqual(_collect_keys(strings), _collect_keys(zh))


class ProxyHelperTests(unittest.TestCase):
    def test_resolve_amap_upstream_url_allowlist_and_ssrf_guards(self) -> None:
        self.assertEqual(
            proxy.resolve_amap_upstream_url("v4/map/styles"),
            "https://webapi.amap.com/v4/map/styles",
        )
        self.assertEqual(
            proxy.resolve_amap_upstream_url("v4/map/styles2"),
            "https://webapi.amap.com/v4/map/styles2",
        )
        self.assertEqual(
            proxy.resolve_amap_upstream_url("count"),
            "https://webapi.amap.com/count",
        )
        self.assertEqual(
            proxy.resolve_amap_upstream_url("v3/geocode/regeo"),
            "https://restapi.amap.com/v3/geocode/regeo",
        )
        self.assertEqual(
            proxy.resolve_amap_upstream_url("v4/grasproad/driving"),
            "https://restapi.amap.com/v4/grasproad/driving",
        )
        for bad in (
            "",
            "../etc/passwd",
            "v3/../../secret",
            "v3/foo\\bar",
            "https://evil.example/v3/x",
            "v3/a@b",
            "v4/other",
            "v3/foo\nbar",
        ):
            self.assertIsNone(proxy.resolve_amap_upstream_url(bad), bad)

    def test_build_proxied_query_guards_key_and_replaces_jscode(self) -> None:
        params = proxy.build_proxied_query(
            [("key", "my-key"), ("jscode", "spoofed"), ("styleid", "dark")],
            configured_key="my-key",
            security_js_code="real-secret",
        )
        self.assertEqual(
            params,
            [("key", "my-key"), ("styleid", "dark"), ("jscode", "real-secret")],
        )
        self.assertIsNone(
            proxy.build_proxied_query(
                [("key", "other-key"), ("styleid", "dark")],
                configured_key="my-key",
                security_js_code="real-secret",
            )
        )

    def test_resolve_proxy_content_type_for_jsonp(self) -> None:
        self.assertEqual(
            proxy.resolve_proxy_content_type(
                "application/json",
                [("callback", "jsonp_123_")],
                b'jsonp_123_({"status":"1"})',
            ),
            "application/javascript; charset=utf-8",
        )
        self.assertEqual(
            proxy.resolve_proxy_content_type(
                "application/json; charset=utf-8",
                [("callback2", "__amap_jsonp2_callback__")],
                b'{"status":"1"}',
            ),
            "application/javascript; charset=utf-8",
        )
        self.assertEqual(
            proxy.resolve_proxy_content_type(
                "application/json",
                [],
                b'jsonp_99_({"status":"1"})',
            ),
            "application/javascript; charset=utf-8",
        )
        self.assertEqual(
            proxy.resolve_proxy_content_type(
                "application/json",
                [],
                b'{"status":"1"}',
            ),
            "application/json",
        )


class WebsocketPayloadTests(unittest.TestCase):
    def test_payload_redacts_scode_in_proxy_mode(self) -> None:
        payload = websocket.build_frontend_config_payload(
            {
                const.CONF_AMAP_KEY: "test-key",
                const.CONF_SECURITY_JS_CODE: "test-scode",
                const.CONF_USE_PROXY: True,
                const.CONF_GEOCODER_DAILY_CAP: 999,
                const.CONF_ROAD_SNAP_DAILY_CAP: 999,
            }
        )
        self.assertTrue(payload["configured"])
        self.assertEqual(payload[const.CONF_AMAP_KEY], "test-key")
        self.assertEqual(payload[const.CONF_SECURITY_JS_CODE], "")
        self.assertEqual(payload["service_host"], "/_AMapService")
        self.assertEqual(payload[const.CONF_GEOCODER_DAILY_CAP], 200)
        self.assertEqual(payload[const.CONF_ROAD_SNAP_DAILY_CAP], 300)
        self.assertTrue(payload[const.CONF_ENABLE_ROAD_SNAP])
        self.assertTrue(payload[const.CONF_ENABLE_ZONE_EDIT])

    def test_payload_exposes_scode_when_proxy_disabled(self) -> None:
        payload = websocket.build_frontend_config_payload(
            {
                const.CONF_AMAP_KEY: "test-key",
                const.CONF_SECURITY_JS_CODE: "test-scode",
                const.CONF_USE_PROXY: False,
                const.CONF_ENABLE_ROAD_SNAP: False,
                const.CONF_ENABLE_ZONE_EDIT: False,
            }
        )
        self.assertTrue(payload["configured"])
        self.assertEqual(payload[const.CONF_SECURITY_JS_CODE], "test-scode")
        self.assertEqual(payload["service_host"], "")
        self.assertFalse(payload[const.CONF_ENABLE_ROAD_SNAP])
        self.assertEqual(payload[const.CONF_ROAD_SNAP_DAILY_CAP], 150)
        self.assertFalse(payload[const.CONF_ENABLE_ZONE_EDIT])

    def test_payload_unconfigured(self) -> None:
        self.assertEqual(websocket.build_frontend_config_payload(None), {"configured": False})

    def test_ws_get_config_falls_back_to_config_entries(self) -> None:
        entry = _FakeEntry(
            data={const.CONF_AMAP_KEY: "entry-key", const.CONF_SECURITY_JS_CODE: "entry-scode"},
            options={const.CONF_USE_PROXY: True, const.CONF_SIDEBAR_TITLE: "Fallback Map"},
        )

        class _EntriesWithLookup:
            def async_entries(self, domain: str) -> list[_FakeEntry]:
                return [entry] if domain == const.DOMAIN else []

        class _FakeConn:
            def __init__(self) -> None:
                self.results: list[tuple[int, dict[str, object]]] = []

            def send_result(self, msg_id: int, payload: dict[str, object]) -> None:
                self.results.append((msg_id, payload))

        hass = _FakeHass()
        hass.data[const.DOMAIN] = {}
        hass.config_entries = _EntriesWithLookup()
        conn = _FakeConn()

        websocket.ws_get_config(hass, conn, {"id": 7, "type": "ha_amap/config"})
        self.assertEqual(len(conn.results), 1)
        msg_id, payload = conn.results[0]
        self.assertEqual(msg_id, 7)
        self.assertTrue(payload["configured"])
        self.assertEqual(payload[const.CONF_AMAP_KEY], "entry-key")
        self.assertEqual(payload[const.CONF_SECURITY_JS_CODE], "")
        self.assertEqual(payload["service_host"], "/_AMapService")
        self.assertEqual(payload[const.CONF_SIDEBAR_TITLE], "Fallback Map")


class ConfigFlowProbeTests(unittest.TestCase):
    def test_classify_probe_responses(self) -> None:
        self.assertIsNone(
            config_flow.classify_amap_probe_response(200, '{"status":"1","infocode":"10000"}')
        )
        self.assertEqual(
            config_flow.classify_amap_probe_response(200, '{"status":"0","infocode":"10001"}'),
            "invalid_key",
        )
        self.assertEqual(
            config_flow.classify_amap_probe_response(200, '{"status":"0","infocode":"10006"}'),
            "domain_whitelist",
        )
        self.assertEqual(
            config_flow.classify_amap_probe_response(200, '{"status":"0","infocode":"10008"}'),
            "invalid_scode",
        )
        self.assertEqual(
            config_flow.classify_amap_probe_response(200, '{"status":"0","infocode":"10009"}'),
            "wrong_key_platform",
        )
        self.assertEqual(
            config_flow.classify_amap_probe_response(200, '{"status":"0","infocode":"10012"}'),
            "insufficient_privileges",
        )
        self.assertEqual(config_flow.classify_amap_probe_response(500, ""), "cannot_connect")


class SetupLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        for bucket in RECORDED.values():
            bucket.clear()

    def test_setup_and_unload_entry(self) -> None:
        hass = _FakeHass()
        entry = _FakeEntry(
            {
                const.CONF_AMAP_KEY: "test-key",
                const.CONF_SECURITY_JS_CODE: "test-scode",
                const.CONF_USE_PROXY: True,
                const.CONF_SIDEBAR_ENABLED: True,
                const.CONF_SIDEBAR_TITLE: "地图 · 高德",
                const.CONF_SIDEBAR_ICON: "mdi:map",
                const.CONF_REQUIRE_ADMIN: False,
            }
        )

        ok_setup = asyncio.run(ha_amap.async_setup(hass, {}))
        ok_entry = asyncio.run(ha_amap.async_setup_entry(hass, entry))
        self.assertTrue(ok_setup)
        self.assertTrue(ok_entry)
        self.assertEqual(len(RECORDED["ws_cmds"]), 1)
        self.assertEqual(len(RECORDED["views"]), 1)
        self.assertEqual(len(RECORDED["extra_js"]), 1)
        self.assertEqual(len(RECORDED["panels"]), 1)
        panel_kwargs = RECORDED["panels"][0]
        self.assertEqual(panel_kwargs["frontend_url_path"], "ha-amap")
        self.assertEqual(panel_kwargs["webcomponent_name"], "ha-amap-panel")
        self.assertEqual(panel_kwargs["sidebar_title"], "地图 · 高德")
        self.assertEqual(len(entry.unload_cbs), 1)

        ok_unload = asyncio.run(ha_amap.async_unload_entry(hass, entry))
        self.assertTrue(ok_unload)
        self.assertEqual(len(RECORDED["removed_extra_js"]), 1)
        self.assertIn("ha-amap", RECORDED["removed_panels"])
        self.assertNotIn("config", hass.data[const.DOMAIN])


if __name__ == "__main__":
    unittest.main()
