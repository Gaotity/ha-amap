# Place Search and Zone Editing

This page explains how on-demand place search, map zone editing, blip coalescing, and zoom-adaptive overlays operate.

## 1. Place Search (`AMap.PlaceSearch`)

`PlaceSearchService` (`src/amap/place-search-service.ts`) needs no card flag.
It sends requests only after a user submits a search query:

- **Cache and quota**: keeps `60` lowercase keys in `localStorage` for `24` hours, enforces `200 ms` spacing, times out
  at `10 s`, and limits requests to `120` each day per browser.
- **Page limit**: asks for up to `8` POI items for each query (`pageSize: 8` / `offset: 8`).
- **Proxy backup**: if the SDK plugin stops with an error and `service_host` and `amap_key` are set, it queries
  `/_AMapService/v3/place/text`.
- **One-click zone creation**: administrators can create a zone draft directly at the GCJ-02 coordinates of a selected
  POI.

## 2. Administrator Zone Editor

Administrators (`hass.user.is_admin`) can create, move, resize, and delete zones when `enable_zone_edit` is `true`.

### Shadow-DOM Drag Handles

Nested Shadow DOM roots can drop native AMap circle editor events.
Thus `src/amap/map-renderer.ts` renders custom Shadow-DOM handles:

- **Center handle (`data-circle-handle="center"`)**: uses `setPointerCapture` and disables map pan (`dragEnable: false`)
  during drags.
  A click on the map also moves the zone center to that point.
- **Radius handle (`data-circle-handle="radius"`)**: computes spherical radius live and shows rounded meters in
  `data-zone-radius-pill`.
  The pill flips left or right to stay clear of the handle.

### GCJ-02 to WGS-84 Save and Zone Types

Home Assistant stores zone coordinates in WGS-84.
Before save, `computeDraftWgs84()` calls `gcj02ToWgs84()` and rounds coordinates to `6` decimal places.
`src/data/zones.ts` selects the WebSocket command by zone type:

| Zone Type | Home Assistant WS Commands | Radius Range | Can Delete |
| --- | --- | --- | --- |
| Home zone (`zone.home`) | `config/core/update` | `1–50000 m` | No (rejected by the editor) |
| Storage zones (UI-managed) | `zone/create`, `zone/update`, `zone/delete` | `10–50000 m` | Yes (`config/entity_registry/get`, then `zone/list`) |
| YAML read-only zones | None | Read-only | No (storage ID lookup stops with an error) |

## 3. `45s` Transient Blip Coalescing

Near a zone edge, GPS noise can cause a short jump to `not_home`, `unavailable`, `unknown`, or `0`.
`coalesceTransientBlips()` (`src/data/history.ts`) merges three consecutive activity spans when all conditions hold:

- The middle span is a transient away key (`persons:`, `count:0`, `state:not_home`, `state:unavailable`, or
  `state:unknown`).
- The first and third spans are identical non-transient states.
- The middle span duration is less than `45 s` (`TRANSIENT_BLIP_MAX_MS = 45_000`).

## 4. Zoom-Adaptive Circles and Badge Decluttering

`src/amap/map-renderer.ts` keeps zoomed-out views readable:

- **Circle opacity fade**: `circlePixelRadius()` computes the pixel radius for the current latitude and zoom.
  `circleZoomFade()` fades opacity smoothly from `0` at `<= 28 px` to `1` at `>= 38 px`.
  Playback multiplies opacity by `0.28` during playback or `0.58` when paused.
- **Badge priority order**: orders badges as `selected (4) > zone.home (3) > occupied (2) > active (1) > passive (0)`.
  Each accepted badge keeps `34 px` center clearance (`32 px` badge plus `2 px` gap).
  Occupied zones reserve `34 px` above the badge for person stacks.
  Lower-priority badges that overlap get `data-zone-occluded="true"` and hide.
