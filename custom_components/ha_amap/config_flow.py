"""Config flow and options flow for the HA AMap integration."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from aiohttp import ClientError, ClientTimeout
from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    BooleanSelector,
    IconSelector,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)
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
    CONF_REQUIRE_ADMIN,
    CONF_ROAD_SNAP_DAILY_CAP,
    CONF_SECURITY_JS_CODE,
    CONF_SHOW_ALL,
    CONF_SHOW_ZONE_RADIUS,
    CONF_SIDEBAR_ENABLED,
    CONF_SIDEBAR_ICON,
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
    DEFAULT_REQUIRE_ADMIN,
    DEFAULT_ROAD_SNAP_DAILY_CAP,
    DEFAULT_SHOW_ALL,
    DEFAULT_SHOW_ZONE_RADIUS,
    DEFAULT_SIDEBAR_ENABLED,
    DEFAULT_SIDEBAR_ICON,
    DEFAULT_SIDEBAR_TITLE,
    DEFAULT_THEME_MODE,
    DEFAULT_USE_PROXY,
    DEFAULT_VIEW_MODE,
    DOMAIN,
    MAX_GEOCODER_DAILY_CAP,
    MAX_GEOCODER_GRID_METERS,
    MAX_ROAD_SNAP_DAILY_CAP,
    MIN_GEOCODER_GRID_METERS,
)

_STYLE_PREFIX = "amap://styles/"
_PROBE_URL = "https://webapi.amap.com/v4/map/styles"
_PROBE_TIMEOUT_SECONDS = 6

_INFOCODE_ERRORS = {
    "10001": "invalid_key",
    "10006": "domain_whitelist",
    "10008": "invalid_scode",
    "10009": "wrong_key_platform",
    "10012": "insufficient_privileges",
}


def classify_amap_probe_response(status_code: int, body_text: str) -> str | None:
    """Map an AMap style probe response to an error key, or None when valid."""
    text = (body_text or "").strip()
    if text.startswith("{"):
        try:
            payload = json.loads(text)
        except ValueError:
            payload = None
        if isinstance(payload, dict):
            infocode = str(payload.get("infocode", "")).strip()
            status = str(payload.get("status", "")).strip()
            if infocode and infocode != "10000":
                return _INFOCODE_ERRORS.get(infocode, "cannot_connect")
            if status == "0":
                return "cannot_connect"

    if 200 <= status_code < 300:
        return None
    return "cannot_connect"


async def async_validate_amap_credentials(
    hass: HomeAssistant,
    amap_key: str,
    security_js_code: str,
    map_style: str = DEFAULT_DARK_MAP_STYLE,
) -> str | None:
    """Send one style request to verify AMap key and security code."""
    key = amap_key.strip()
    if not key:
        return "invalid_key"

    raw_style = map_style.strip()
    if raw_style and not raw_style.startswith(_STYLE_PREFIX):
        return "invalid_style"
    style_id = raw_style[len(_STYLE_PREFIX) :].strip() if raw_style else "dark"
    params = {"key": key, "styleid": style_id or "dark"}
    scode = security_js_code.strip()
    if scode:
        params["jscode"] = scode

    session = async_get_clientsession(hass)
    try:
        async with session.get(
            _PROBE_URL,
            params=params,
            timeout=ClientTimeout(total=_PROBE_TIMEOUT_SECONDS),
        ) as resp:
            body = await resp.text()
            return classify_amap_probe_response(resp.status, body)
    except (ClientError, asyncio.TimeoutError):
        return "cannot_connect"


def _build_user_schema(defaults: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_AMAP_KEY, default=defaults.get(CONF_AMAP_KEY, "")): TextSelector(
                TextSelectorConfig(type=TextSelectorType.TEXT)
            ),
            vol.Optional(
                CONF_SECURITY_JS_CODE,
                default=defaults.get(CONF_SECURITY_JS_CODE, ""),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD)),
            vol.Optional(
                CONF_USE_PROXY,
                default=defaults.get(CONF_USE_PROXY, DEFAULT_USE_PROXY),
            ): BooleanSelector(),
            vol.Optional(
                CONF_SIDEBAR_ENABLED,
                default=defaults.get(CONF_SIDEBAR_ENABLED, DEFAULT_SIDEBAR_ENABLED),
            ): BooleanSelector(),
            vol.Optional(
                CONF_SIDEBAR_TITLE,
                default=defaults.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.TEXT)),
            vol.Optional(
                CONF_SIDEBAR_ICON,
                default=defaults.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON),
            ): IconSelector(),
            vol.Optional(
                CONF_REQUIRE_ADMIN,
                default=defaults.get(CONF_REQUIRE_ADMIN, DEFAULT_REQUIRE_ADMIN),
            ): BooleanSelector(),
        }
    )


def _build_options_schema(current: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_AMAP_KEY, default=current.get(CONF_AMAP_KEY, "")): TextSelector(
                TextSelectorConfig(type=TextSelectorType.TEXT)
            ),
            vol.Optional(
                CONF_SECURITY_JS_CODE,
                default=current.get(CONF_SECURITY_JS_CODE, ""),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD)),
            vol.Optional(
                CONF_USE_PROXY,
                default=current.get(CONF_USE_PROXY, DEFAULT_USE_PROXY),
            ): BooleanSelector(),
            vol.Optional(
                CONF_SIDEBAR_ENABLED,
                default=current.get(CONF_SIDEBAR_ENABLED, DEFAULT_SIDEBAR_ENABLED),
            ): BooleanSelector(),
            vol.Optional(
                CONF_SIDEBAR_TITLE,
                default=current.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.TEXT)),
            vol.Optional(
                CONF_SIDEBAR_ICON,
                default=current.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON),
            ): IconSelector(),
            vol.Optional(
                CONF_REQUIRE_ADMIN,
                default=current.get(CONF_REQUIRE_ADMIN, DEFAULT_REQUIRE_ADMIN),
            ): BooleanSelector(),
            vol.Optional(
                CONF_THEME_MODE,
                default=current.get(CONF_THEME_MODE, DEFAULT_THEME_MODE),
            ): SelectSelector(
                SelectSelectorConfig(
                    options=["auto", "dark", "light"],
                    mode=SelectSelectorMode.DROPDOWN,
                )
            ),
            vol.Optional(
                CONF_DARK_MAP_STYLE,
                default=current.get(CONF_DARK_MAP_STYLE, DEFAULT_DARK_MAP_STYLE),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.TEXT)),
            vol.Optional(
                CONF_LIGHT_MAP_STYLE,
                default=current.get(CONF_LIGHT_MAP_STYLE, DEFAULT_LIGHT_MAP_STYLE),
            ): TextSelector(TextSelectorConfig(type=TextSelectorType.TEXT)),
            vol.Optional(
                CONF_VIEW_MODE,
                default=current.get(CONF_VIEW_MODE, DEFAULT_VIEW_MODE),
            ): SelectSelector(
                SelectSelectorConfig(
                    options=["2D", "3D"],
                    mode=SelectSelectorMode.DROPDOWN,
                )
            ),
            vol.Optional(
                CONF_SHOW_ALL,
                default=current.get(CONF_SHOW_ALL, DEFAULT_SHOW_ALL),
            ): BooleanSelector(),
            vol.Optional(
                CONF_AUTO_FIT,
                default=current.get(CONF_AUTO_FIT, DEFAULT_AUTO_FIT),
            ): BooleanSelector(),
            vol.Optional(
                CONF_FIT_ZONES,
                default=current.get(CONF_FIT_ZONES, DEFAULT_FIT_ZONES),
            ): BooleanSelector(),
            vol.Optional(
                CONF_SHOW_ZONE_RADIUS,
                default=current.get(CONF_SHOW_ZONE_RADIUS, DEFAULT_SHOW_ZONE_RADIUS),
            ): BooleanSelector(),
            vol.Optional(
                CONF_CLUSTER_MARKERS,
                default=current.get(CONF_CLUSTER_MARKERS, DEFAULT_CLUSTER_MARKERS),
            ): BooleanSelector(),
            vol.Optional(
                CONF_DEFAULT_ZOOM,
                default=current.get(CONF_DEFAULT_ZOOM, DEFAULT_DEFAULT_ZOOM),
            ): NumberSelector(
                NumberSelectorConfig(min=1, max=20, step=1, mode=NumberSelectorMode.BOX)
            ),
            vol.Optional(
                CONF_DEFAULT_TAB,
                default=current.get(CONF_DEFAULT_TAB, DEFAULT_DEFAULT_TAB),
            ): SelectSelector(
                SelectSelectorConfig(
                    options=["people", "devices", "zones"],
                    mode=SelectSelectorMode.DROPDOWN,
                )
            ),
            vol.Optional(
                CONF_DEFAULT_SHEET_SNAP,
                default=current.get(CONF_DEFAULT_SHEET_SNAP, DEFAULT_DEFAULT_SHEET_SNAP),
            ): SelectSelector(
                SelectSelectorConfig(
                    options=["collapsed", "half", "full"],
                    mode=SelectSelectorMode.DROPDOWN,
                )
            ),
            vol.Optional(
                CONF_HOURS_TO_SHOW,
                default=current.get(CONF_HOURS_TO_SHOW, DEFAULT_HOURS_TO_SHOW),
            ): NumberSelector(
                NumberSelectorConfig(min=0, max=168, step=1, mode=NumberSelectorMode.BOX)
            ),
            vol.Optional(
                CONF_NAVIGATION_PROVIDER,
                default=current.get(CONF_NAVIGATION_PROVIDER, DEFAULT_NAVIGATION_PROVIDER),
            ): SelectSelector(
                SelectSelectorConfig(
                    options=["both", "amap", "apple"],
                    mode=SelectSelectorMode.DROPDOWN,
                )
            ),
            vol.Optional(
                CONF_ENABLE_GEOCODER,
                default=current.get(CONF_ENABLE_GEOCODER, DEFAULT_ENABLE_GEOCODER),
            ): BooleanSelector(),
            vol.Optional(
                CONF_ENABLE_ROAD_SNAP,
                default=current.get(CONF_ENABLE_ROAD_SNAP, DEFAULT_ENABLE_ROAD_SNAP),
            ): BooleanSelector(),
            vol.Optional(
                CONF_ENABLE_ZONE_EDIT,
                default=current.get(CONF_ENABLE_ZONE_EDIT, DEFAULT_ENABLE_ZONE_EDIT),
            ): BooleanSelector(),
            vol.Optional(
                CONF_GEOCODER_GRID_METERS,
                default=current.get(CONF_GEOCODER_GRID_METERS, DEFAULT_GEOCODER_GRID_METERS),
            ): NumberSelector(
                NumberSelectorConfig(
                    min=MIN_GEOCODER_GRID_METERS,
                    max=MAX_GEOCODER_GRID_METERS,
                    step=10,
                    mode=NumberSelectorMode.BOX,
                )
            ),
            vol.Optional(
                CONF_GEOCODER_DAILY_CAP,
                default=current.get(CONF_GEOCODER_DAILY_CAP, DEFAULT_GEOCODER_DAILY_CAP),
            ): NumberSelector(
                NumberSelectorConfig(
                    min=0,
                    max=MAX_GEOCODER_DAILY_CAP,
                    step=10,
                    mode=NumberSelectorMode.BOX,
                )
            ),
            vol.Optional(
                CONF_ROAD_SNAP_DAILY_CAP,
                default=current.get(CONF_ROAD_SNAP_DAILY_CAP, DEFAULT_ROAD_SNAP_DAILY_CAP),
            ): NumberSelector(
                NumberSelectorConfig(
                    min=0,
                    max=MAX_ROAD_SNAP_DAILY_CAP,
                    step=10,
                    mode=NumberSelectorMode.BOX,
                )
            ),
        }
    )


class HaAmapConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle the initial configuration flow for HA AMap."""

    VERSION = 1

    async def async_step_user(
        self,
        user_input: dict[str, Any] | None = None,
    ) -> ConfigFlowResult:
        """Collect credentials and sidebar preferences for HA AMap."""
        if self._async_current_entries():
            return self.async_abort(reason="already_configured")

        errors: dict[str, str] = {}
        defaults = user_input or {}

        if user_input is not None:
            amap_key = str(user_input.get(CONF_AMAP_KEY, "")).strip()
            scode = str(user_input.get(CONF_SECURITY_JS_CODE, "")).strip()
            error = await async_validate_amap_credentials(self.hass, amap_key, scode)
            if error is not None:
                errors["base"] = error
            else:
                title = (
                    str(user_input.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE)).strip()
                    or DEFAULT_SIDEBAR_TITLE
                )
                clean_data = {
                    CONF_AMAP_KEY: amap_key,
                    CONF_SECURITY_JS_CODE: scode,
                    CONF_USE_PROXY: bool(user_input.get(CONF_USE_PROXY, DEFAULT_USE_PROXY)),
                    CONF_SIDEBAR_ENABLED: bool(
                        user_input.get(CONF_SIDEBAR_ENABLED, DEFAULT_SIDEBAR_ENABLED)
                    ),
                    CONF_SIDEBAR_TITLE: title,
                    CONF_SIDEBAR_ICON: str(
                        user_input.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON)
                    ).strip()
                    or DEFAULT_SIDEBAR_ICON,
                    CONF_REQUIRE_ADMIN: bool(
                        user_input.get(CONF_REQUIRE_ADMIN, DEFAULT_REQUIRE_ADMIN)
                    ),
                }
                return self.async_create_entry(title=title, data=clean_data)

        return self.async_show_form(
            step_id="user",
            data_schema=_build_user_schema(defaults),
            errors=errors,
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """Return the options flow handler."""
        return HaAmapOptionsFlow()


class HaAmapOptionsFlow(OptionsFlow):
    """Handle options updates for HA AMap."""

    async def async_step_init(
        self,
        user_input: dict[str, Any] | None = None,
    ) -> ConfigFlowResult:
        """Update integration credentials, sidebar entry, and map defaults."""
        current = {**self.config_entry.data, **self.config_entry.options}
        errors: dict[str, str] = {}

        if user_input is not None:
            amap_key = str(user_input.get(CONF_AMAP_KEY, "")).strip()
            scode = str(user_input.get(CONF_SECURITY_JS_CODE, "")).strip()
            prev_key = str(current.get(CONF_AMAP_KEY, "")).strip()
            prev_scode = str(current.get(CONF_SECURITY_JS_CODE, "")).strip()
            dark_style = (
                str(user_input.get(CONF_DARK_MAP_STYLE, DEFAULT_DARK_MAP_STYLE)).strip()
                or DEFAULT_DARK_MAP_STYLE
            )
            if amap_key != prev_key or scode != prev_scode:
                error = await async_validate_amap_credentials(
                    self.hass, amap_key, scode, map_style=dark_style
                )
                if error is not None:
                    errors["base"] = error
            elif not dark_style.startswith(_STYLE_PREFIX):
                errors["base"] = "invalid_style"

            if not errors:
                cleaned = dict(user_input)
                cleaned[CONF_AMAP_KEY] = amap_key
                cleaned[CONF_SECURITY_JS_CODE] = scode
                cleaned[CONF_SIDEBAR_TITLE] = (
                    str(user_input.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE)).strip()
                    or DEFAULT_SIDEBAR_TITLE
                )
                cleaned[CONF_SIDEBAR_ICON] = (
                    str(user_input.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON)).strip()
                    or DEFAULT_SIDEBAR_ICON
                )
                cleaned[CONF_DARK_MAP_STYLE] = dark_style
                cleaned[CONF_LIGHT_MAP_STYLE] = (
                    str(user_input.get(CONF_LIGHT_MAP_STYLE, DEFAULT_LIGHT_MAP_STYLE)).strip()
                    or DEFAULT_LIGHT_MAP_STYLE
                )
                if (
                    cleaned[CONF_SIDEBAR_TITLE] != getattr(self.config_entry, "title", None)
                    and hasattr(self.hass, "config_entries")
                    and hasattr(self.hass.config_entries, "async_update_entry")
                ):
                    self.hass.config_entries.async_update_entry(
                        self.config_entry, title=cleaned[CONF_SIDEBAR_TITLE]
                    )
                return self.async_create_entry(title="", data=cleaned)
            current = {**current, **user_input}

        return self.async_show_form(
            step_id="init",
            data_schema=_build_options_schema(current),
            errors=errors,
        )
