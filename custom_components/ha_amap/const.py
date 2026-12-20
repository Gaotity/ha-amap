"""Constants for the HA AMap integration."""

from __future__ import annotations

DOMAIN = "ha_amap"
VERSION = "0.3.1"

PANEL_URL_PATH = "ha-amap"
PANEL_COMPONENT_NAME = "ha-amap-panel"
STATIC_URL_PATH = "/ha_amap_static"
FRONTEND_BUNDLE_FILENAME = "ha-amap.js"
PROXY_PATH_PREFIX = "/_AMapService"

CONF_AMAP_KEY = "amap_key"
CONF_SECURITY_JS_CODE = "security_js_code"
CONF_USE_PROXY = "use_proxy"
CONF_SIDEBAR_ENABLED = "sidebar_enabled"
CONF_SIDEBAR_TITLE = "sidebar_title"
CONF_SIDEBAR_ICON = "sidebar_icon"
CONF_REQUIRE_ADMIN = "require_admin"

CONF_THEME_MODE = "theme_mode"
CONF_DARK_MAP_STYLE = "dark_map_style"
CONF_LIGHT_MAP_STYLE = "light_map_style"
CONF_VIEW_MODE = "view_mode"
CONF_SHOW_ALL = "show_all"
CONF_AUTO_FIT = "auto_fit"
CONF_FIT_ZONES = "fit_zones"
CONF_SHOW_ZONE_RADIUS = "show_zone_radius"
CONF_CLUSTER_MARKERS = "cluster_markers"
CONF_DEFAULT_ZOOM = "default_zoom"
CONF_DEFAULT_TAB = "default_tab"
CONF_DEFAULT_SHEET_SNAP = "default_sheet_snap"
CONF_HOURS_TO_SHOW = "hours_to_show"
CONF_NAVIGATION_PROVIDER = "navigation_provider"
CONF_ENABLE_GEOCODER = "enable_geocoder"
CONF_GEOCODER_GRID_METERS = "geocoder_grid_meters"
CONF_GEOCODER_DAILY_CAP = "geocoder_daily_cap"

DEFAULT_USE_PROXY = True
DEFAULT_SIDEBAR_ENABLED = True
DEFAULT_SIDEBAR_TITLE = "高德地图"
DEFAULT_SIDEBAR_ICON = "mdi:map"
DEFAULT_REQUIRE_ADMIN = False

DEFAULT_THEME_MODE = "auto"
DEFAULT_DARK_MAP_STYLE = "amap://styles/dark"
DEFAULT_LIGHT_MAP_STYLE = "amap://styles/whitesmoke"
DEFAULT_VIEW_MODE = "2D"
DEFAULT_SHOW_ALL = True
DEFAULT_AUTO_FIT = True
DEFAULT_FIT_ZONES = False
DEFAULT_SHOW_ZONE_RADIUS = False
DEFAULT_CLUSTER_MARKERS = True
DEFAULT_DEFAULT_ZOOM = 12
DEFAULT_DEFAULT_TAB = "people"
DEFAULT_DEFAULT_SHEET_SNAP = "half"
DEFAULT_HOURS_TO_SHOW = 24
DEFAULT_NAVIGATION_PROVIDER = "both"
DEFAULT_ENABLE_GEOCODER = False
DEFAULT_GEOCODER_GRID_METERS = 100
DEFAULT_GEOCODER_DAILY_CAP = 100
MAX_GEOCODER_DAILY_CAP = 200
MIN_GEOCODER_GRID_METERS = 10
MAX_GEOCODER_GRID_METERS = 1000
