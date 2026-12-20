"""HA AMap custom integration setup and lifecycle hooks."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from homeassistant.components import frontend, panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    CONF_REQUIRE_ADMIN,
    CONF_SIDEBAR_ENABLED,
    CONF_SIDEBAR_ICON,
    CONF_SIDEBAR_TITLE,
    DEFAULT_REQUIRE_ADMIN,
    DEFAULT_SIDEBAR_ENABLED,
    DEFAULT_SIDEBAR_ICON,
    DEFAULT_SIDEBAR_TITLE,
    DOMAIN,
    FRONTEND_BUNDLE_FILENAME,
    PANEL_COMPONENT_NAME,
    PANEL_URL_PATH,
    STATIC_URL_PATH,
    VERSION,
)
from .proxy import AmapServiceProxyView
from .websocket import ws_get_config

_LOGGER = logging.getLogger(__name__)


def _module_url() -> str:
    return f"{STATIC_URL_PATH}/{FRONTEND_BUNDLE_FILENAME}?v={VERSION}"


async def async_setup(hass: HomeAssistant, config: dict[str, Any]) -> bool:
    """Register shared WebSocket commands and the AMap proxy route once."""
    data = hass.data.setdefault(DOMAIN, {})
    if not data.get("ws_registered"):
        websocket_api.async_register_command(hass, ws_get_config)
        data["ws_registered"] = True
    if not data.get("proxy_registered"):
        hass.http.register_view(AmapServiceProxyView())
        data["proxy_registered"] = True
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up HA AMap from a config entry."""
    data = hass.data.setdefault(DOMAIN, {})
    if not data.get("ws_registered"):
        websocket_api.async_register_command(hass, ws_get_config)
        data["ws_registered"] = True
    if not data.get("proxy_registered"):
        hass.http.register_view(AmapServiceProxyView())
        data["proxy_registered"] = True

    merged = {**entry.data, **entry.options}
    data["config"] = merged
    data["entry_id"] = entry.entry_id

    if not data.get("static_registered"):
        frontend_dir = Path(__file__).parent / "frontend"
        if frontend_dir.is_dir():
            await hass.http.async_register_static_paths(
                [StaticPathConfig(STATIC_URL_PATH, str(frontend_dir), cache_headers=True)]
            )
            data["static_registered"] = True
        else:
            _LOGGER.warning("Frontend directory is missing: %s", frontend_dir)

    module_url = _module_url()
    frontend.add_extra_js_url(hass, module_url)
    data["module_url"] = module_url

    frontend.async_remove_panel(hass, PANEL_URL_PATH, warn_if_unknown=False)
    if merged.get(CONF_SIDEBAR_ENABLED, DEFAULT_SIDEBAR_ENABLED):
        sidebar_title = (
            str(merged.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE)).strip()
            or DEFAULT_SIDEBAR_TITLE
        )
        sidebar_icon = (
            str(merged.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON)).strip()
            or DEFAULT_SIDEBAR_ICON
        )
        require_admin = bool(merged.get(CONF_REQUIRE_ADMIN, DEFAULT_REQUIRE_ADMIN))
        await panel_custom.async_register_panel(
            hass,
            frontend_url_path=PANEL_URL_PATH,
            webcomponent_name=PANEL_COMPONENT_NAME,
            sidebar_title=sidebar_title,
            sidebar_icon=sidebar_icon,
            module_url=module_url,
            embed_iframe=False,
            trust_external=False,
            require_admin=require_admin,
            config={
                "entry_id": entry.entry_id,
                "title": sidebar_title,
                "version": VERSION,
            },
        )

    entry.async_on_unload(entry.add_update_listener(_async_update_listener))
    return True


async def _async_update_listener(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Reload the integration when options change."""
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a HA AMap config entry and remove UI registrations."""
    frontend.async_remove_panel(hass, PANEL_URL_PATH, warn_if_unknown=False)
    data = hass.data.get(DOMAIN, {})
    module_url = data.pop("module_url", None)
    if module_url:
        try:
            frontend.remove_extra_js_url(hass, module_url)
        except KeyError:
            pass
    data.pop("config", None)
    data.pop("entry_id", None)
    return True
