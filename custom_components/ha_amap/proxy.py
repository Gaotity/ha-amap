"""Server-side proxy for AMap JS API security requests."""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
import re

from aiohttp import ClientError, ClientTimeout, web
from homeassistant.components.http import HomeAssistantView
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.http import KEY_HASS

from .const import (
    CONF_AMAP_KEY,
    CONF_SECURITY_JS_CODE,
    CONF_USE_PROXY,
    DEFAULT_USE_PROXY,
    DOMAIN,
    PROXY_PATH_PREFIX,
)

_V3_PATH_RE = re.compile(r"^v3/[A-Za-z0-9_/-]+$")
_JSONP_CALLBACK_KEYS = frozenset(("callback", "callback2", "cb", "cbk"))
_JSONP_BODY_RE = re.compile(rb"^\s*[A-Za-z_$][A-Za-z0-9_$.]*\s*\(")
_ALLOWED_CONTENT_TYPES = (
    "application/json",
    "application/javascript",
    "text/javascript",
    "text/plain",
)
_PROXY_TIMEOUT_SECONDS = 10


def resolve_amap_upstream_url(subpath: str) -> str | None:
    """Return the permitted AMap upstream URL for a proxy subpath, or None."""
    if not subpath or subpath != subpath.strip():
        return None
    if any(token in subpath for token in ("..", "\\", "@", "://", "\r", "\n", "\x00")):
        return None

    clean = subpath.lstrip("/")
    if not clean:
        return None
    if clean in ("v4/map/styles", "v4/map/styles2"):
        return f"https://webapi.amap.com/{clean}"
    if clean == "count":
        return "https://webapi.amap.com/count"
    if clean == "v4/grasproad/driving":
        return "https://restapi.amap.com/v4/grasproad/driving"
    if _V3_PATH_RE.match(clean):
        return f"https://restapi.amap.com/{clean}"
    return None


def build_proxied_query(
    incoming_params: Iterable[tuple[str, str]],
    configured_key: str,
    security_js_code: str,
) -> list[tuple[str, str]] | None:
    """Validate incoming query parameters and attach the server security code."""
    filtered: list[tuple[str, str]] = []
    for name, value in incoming_params:
        lower = name.lower()
        if lower == "jscode":
            continue
        if lower == "key" and value != configured_key:
            return None
        filtered.append((name, value))

    if security_js_code:
        filtered.append(("jscode", security_js_code))
    return filtered


def _safe_content_type(raw_header: str) -> str:
    media = raw_header.split(";", 1)[0].strip().lower()
    if media in _ALLOWED_CONTENT_TYPES:
        return raw_header
    return "application/json; charset=utf-8"


def resolve_proxy_content_type(
    raw_header: str,
    incoming_params: Iterable[tuple[str, str]],
    payload: bytes,
) -> str:
    """Return JavaScript MIME type for JSONP responses so nosniff permits script execution."""
    has_callback = any(
        name.lower() in _JSONP_CALLBACK_KEYS and value.strip()
        for name, value in incoming_params
    )
    if has_callback or _JSONP_BODY_RE.match(payload[:96]):
        return "application/javascript; charset=utf-8"
    return _safe_content_type(raw_header)


class AmapServiceProxyView(HomeAssistantView):
    """Forward allowlisted /_AMapService requests with the server security code."""

    url = f"{PROXY_PATH_PREFIX}/{{path:.*}}"
    name = "ha_amap:service_proxy"
    # AMap SDK JSONP and XHR requests cannot include Home Assistant bearer tokens.
    requires_auth = False

    async def get(self, request: web.Request, path: str) -> web.Response:
        """Proxy an allowlisted GET request to AMap."""
        return await self._forward(request, path, method="GET")

    async def post(self, request: web.Request, path: str) -> web.Response:
        """Proxy an allowlisted POST request to AMap."""
        return await self._forward(request, path, method="POST")

    async def _forward(
        self,
        request: web.Request,
        path: str,
        *,
        method: str,
    ) -> web.Response:
        hass = request.app[KEY_HASS]
        data = hass.data.get(DOMAIN, {})
        cfg = data.get("config")
        if not cfg or not cfg.get(CONF_USE_PROXY, DEFAULT_USE_PROXY):
            return web.Response(status=404, text="AMap proxy is disabled")

        upstream_url = resolve_amap_upstream_url(path)
        if upstream_url is None:
            return web.Response(status=404, text="Unsupported AMap proxy path")

        configured_key = str(cfg.get(CONF_AMAP_KEY, "")).strip()
        security_js_code = str(cfg.get(CONF_SECURITY_JS_CODE, "")).strip()
        incoming_items = list(request.query.items())
        params = build_proxied_query(
            incoming_items,
            configured_key=configured_key,
            security_js_code=security_js_code,
        )
        if params is None:
            return web.Response(status=403, text="Key does not match configured AMap key")

        body = await request.read() if method == "POST" else None
        headers: dict[str, str] = {}
        if method == "POST" and "Content-Type" in request.headers:
            headers["Content-Type"] = request.headers["Content-Type"]
        if "Referer" in request.headers:
            headers["Referer"] = request.headers["Referer"]

        session = async_get_clientsession(hass)
        try:
            async with session.request(
                method,
                upstream_url,
                params=params,
                data=body,
                headers=headers or None,
                timeout=ClientTimeout(total=_PROXY_TIMEOUT_SECONDS),
            ) as resp:
                payload = await resp.read()
                content_type = resolve_proxy_content_type(
                    resp.headers.get("Content-Type", "application/json"),
                    incoming_items,
                    payload,
                )
                return web.Response(
                    status=resp.status,
                    body=payload,
                    headers={"Content-Type": content_type},
                )
        except (ClientError, asyncio.TimeoutError):
            return web.Response(status=502, text="Upstream AMap request failed")
