"""WebSocket API for shared HA AMap frontend configuration."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
import voluptuous as vol

from .const import (
    CONF_AMAP_KEY,
    CONF_AUTO_FIT,
    CONF_CLUSTER_MARKERS,
    CONF_DARK_MAP_STYLE,
    CONF_DEFAULT_SHEET_SNAP,
    CONF_DEFAULT_TAB,
    CONF_DEFAULT_ZOOM,
    CONF_ENABLE_GEOCODER,
    CONF_ENABLE_ROAD_SNAP,
    CONF_ENABLE_ZONE_EDIT,
    CONF_FIT_ZONES,
    CONF_GEOCODER_DAILY_CAP,
    CONF_GEOCODER_GRID_METERS,
    CONF_HOURS_TO_SHOW,
    CONF_LIGHT_MAP_STYLE,
    CONF_NAVIGATION_PROVIDER,
    CONF_ROAD_SNAP_DAILY_CAP,
    CONF_SECURITY_JS_CODE,
    CONF_SHOW_ALL,
    CONF_SHOW_ZONE_RADIUS,
    CONF_SIDEBAR_TITLE,
    CONF_THEME_MODE,
    CONF_USE_PROXY,
    CONF_VIEW_MODE,
    DEFAULT_AUTO_FIT,
    DEFAULT_CLUSTER_MARKERS,
    DEFAULT_DARK_MAP_STYLE,
    DEFAULT_DEFAULT_SHEET_SNAP,
    DEFAULT_DEFAULT_TAB,
    DEFAULT_DEFAULT_ZOOM,
    DEFAULT_ENABLE_GEOCODER,
    DEFAULT_ENABLE_ROAD_SNAP,
    DEFAULT_ENABLE_ZONE_EDIT,
    DEFAULT_FIT_ZONES,
    DEFAULT_GEOCODER_DAILY_CAP,
    DEFAULT_GEOCODER_GRID_METERS,
    DEFAULT_HOURS_TO_SHOW,
    DEFAULT_LIGHT_MAP_STYLE,
    DEFAULT_NAVIGATION_PROVIDER,
    DEFAULT_ROAD_SNAP_DAILY_CAP,
    DEFAULT_SHOW_ALL,
    DEFAULT_SHOW_ZONE_RADIUS,
    DEFAULT_SIDEBAR_TITLE,
    DEFAULT_THEME_MODE,
    DEFAULT_USE_PROXY,
    DEFAULT_VIEW_MODE,
    DOMAIN,
    MAX_GEOCODER_DAILY_CAP,
    MAX_GEOCODER_GRID_METERS,
    MAX_ROAD_SNAP_DAILY_CAP,
    MIN_GEOCODER_GRID_METERS,
    PROXY_PATH_PREFIX,
)


def _clamp_int(value: Any, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, parsed))


def build_frontend_config_payload(entry_data: Mapping[str, Any] | None) -> dict[str, Any]:
    """Build the frontend configuration payload and hide secrets in proxy mode."""
    if not entry_data:
        return {"configured": False}

    amap_key = str(entry_data.get(CONF_AMAP_KEY, "")).strip()
    if not amap_key:
        return {"configured": False}

    raw_scode = str(entry_data.get(CONF_SECURITY_JS_CODE, "")).strip()
    use_proxy = bool(entry_data.get(CONF_USE_PROXY, DEFAULT_USE_PROXY))
    proxy_active = bool(use_proxy and raw_scode)

    return {
        "configured": True,
        CONF_AMAP_KEY: amap_key,
        CONF_SECURITY_JS_CODE: "" if proxy_active else raw_scode,
        "service_host": PROXY_PATH_PREFIX if proxy_active else "",
        CONF_USE_PROXY: use_proxy,
        CONF_SIDEBAR_TITLE: str(
            entry_data.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE)
        ).strip()
        or DEFAULT_SIDEBAR_TITLE,
        CONF_THEME_MODE: entry_data.get(CONF_THEME_MODE, DEFAULT_THEME_MODE),
        CONF_DARK_MAP_STYLE: str(
            entry_data.get(CONF_DARK_MAP_STYLE, DEFAULT_DARK_MAP_STYLE)
        ).strip()
        or DEFAULT_DARK_MAP_STYLE,
        CONF_LIGHT_MAP_STYLE: str(
            entry_data.get(CONF_LIGHT_MAP_STYLE, DEFAULT_LIGHT_MAP_STYLE)
        ).strip()
        or DEFAULT_LIGHT_MAP_STYLE,
        CONF_VIEW_MODE: entry_data.get(CONF_VIEW_MODE, DEFAULT_VIEW_MODE),
        CONF_SHOW_ALL: bool(entry_data.get(CONF_SHOW_ALL, DEFAULT_SHOW_ALL)),
        CONF_AUTO_FIT: bool(entry_data.get(CONF_AUTO_FIT, DEFAULT_AUTO_FIT)),
        CONF_FIT_ZONES: bool(entry_data.get(CONF_FIT_ZONES, DEFAULT_FIT_ZONES)),
        CONF_SHOW_ZONE_RADIUS: bool(
            entry_data.get(CONF_SHOW_ZONE_RADIUS, DEFAULT_SHOW_ZONE_RADIUS)
        ),
        CONF_CLUSTER_MARKERS: bool(
            entry_data.get(CONF_CLUSTER_MARKERS, DEFAULT_CLUSTER_MARKERS)
        ),
        CONF_DEFAULT_ZOOM: _clamp_int(
            entry_data.get(CONF_DEFAULT_ZOOM, DEFAULT_DEFAULT_ZOOM),
            DEFAULT_DEFAULT_ZOOM,
            1,
            20,
        ),
        CONF_DEFAULT_TAB: entry_data.get(CONF_DEFAULT_TAB, DEFAULT_DEFAULT_TAB),
        CONF_DEFAULT_SHEET_SNAP: entry_data.get(
            CONF_DEFAULT_SHEET_SNAP, DEFAULT_DEFAULT_SHEET_SNAP
        ),
        CONF_HOURS_TO_SHOW: _clamp_int(
            entry_data.get(CONF_HOURS_TO_SHOW, DEFAULT_HOURS_TO_SHOW),
            DEFAULT_HOURS_TO_SHOW,
            0,
            168,
        ),
        CONF_NAVIGATION_PROVIDER: entry_data.get(
            CONF_NAVIGATION_PROVIDER, DEFAULT_NAVIGATION_PROVIDER
        ),
        CONF_ENABLE_GEOCODER: bool(
            entry_data.get(CONF_ENABLE_GEOCODER, DEFAULT_ENABLE_GEOCODER)
        ),
        CONF_ENABLE_ROAD_SNAP: bool(
            entry_data.get(CONF_ENABLE_ROAD_SNAP, DEFAULT_ENABLE_ROAD_SNAP)
        ),
        CONF_ENABLE_ZONE_EDIT: bool(
            entry_data.get(CONF_ENABLE_ZONE_EDIT, DEFAULT_ENABLE_ZONE_EDIT)
        ),
        CONF_GEOCODER_GRID_METERS: _clamp_int(
            entry_data.get(CONF_GEOCODER_GRID_METERS, DEFAULT_GEOCODER_GRID_METERS),
            DEFAULT_GEOCODER_GRID_METERS,
            MIN_GEOCODER_GRID_METERS,
            MAX_GEOCODER_GRID_METERS,
        ),
        CONF_GEOCODER_DAILY_CAP: _clamp_int(
            entry_data.get(CONF_GEOCODER_DAILY_CAP, DEFAULT_GEOCODER_DAILY_CAP),
            DEFAULT_GEOCODER_DAILY_CAP,
            0,
            MAX_GEOCODER_DAILY_CAP,
        ),
        CONF_ROAD_SNAP_DAILY_CAP: _clamp_int(
            entry_data.get(CONF_ROAD_SNAP_DAILY_CAP, DEFAULT_ROAD_SNAP_DAILY_CAP),
            DEFAULT_ROAD_SNAP_DAILY_CAP,
            0,
            MAX_ROAD_SNAP_DAILY_CAP,
        ),
    }


@websocket_api.websocket_command({vol.Required("type"): "ha_amap/config"})
@callback
def ws_get_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the active HA AMap frontend configuration."""
    data = hass.data.get(DOMAIN, {})
    cfg = data.get("config")
    if not cfg:
        entries = hass.config_entries.async_entries(DOMAIN)
        if entries:
            entry = entries[0]
            cfg = {**entry.data, **entry.options}
    connection.send_result(msg["id"], build_frontend_config_payload(cfg))
