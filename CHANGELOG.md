# Changelog

All notable changes to `ha-amap` appear in this file.

## Versioning and Release Policy

Before `1.0.0`, `ha-amap` uses these rules:

- `0.Y.0`: new features, layout changes, or configuration changes.
- `0.y.Z`: bug fixes, proxy fixes, and small visual improvements.
- A signed `vX.Y.Z` tag on `main` triggers `.github/workflows/release.yml`, which publishes `ha_amap.zip` and
  `ha-amap.js` for HACS releases.

## [0.7.3] - 2026-12-22

- Add an 81-knot playback zoom profile with morphological opening and closing, a `0.26` deadband latch, and
  speed-multiplier damping.
- Use lower zoom on straight expressways and higher zoom on winding departure streets, arrival streets, and dwells.
- Limit dynamic zoom changes to `0.65 zoom/s` and lock viewport offset compensation during zoom changes.
- Use `map.setCenter` without zoom updates when the dynamic zoom is stable.
- Ignore `zoomchange` collision checks for zoom steps less than `0.04` during playback.

## [0.7.2] - 2026-12-22

- Prefer straight mid-corridor anchors over sharp interchange bends when the service selects `AMap.Driving` waypoints.
- Offset query coordinates of fast, straight driving waypoints by `+7 m` to the right side without changes to stored
  anchors.
- Detect unsupported self-intersections, tight loops, antiparallel double-backs, and flow-reversing block loops in
  snapped routes.
- Keep legal divided-expressway U-turns, grade-separated `90°` cloverleaf ramps, and round-trips with chronological
  anchor support.
- Retry or drop waypoints near unsupported loops once, trim start or end U-turn stems, and bridge mid-route loops with
  zero-waypoint `AMap.Driving` routes.
- Use separate `cacheKeyCoords` cache keys for waypoint and bridge queries to prevent collisions with direct queries.

## [0.7.1] - 2026-12-22

- Decrease the opacity and scale of zone, occupant-stack, person, device, cluster, and picked-place markers during
  playback.
- Set the track canvas `z-index` to `135` during playback so the track stays above zone badges and unselected markers.
- Decrease the opacity more for markers near the playback puck (less than `56px` during playback, less than `46px` when
  paused).
- Keep markers at `46px` or more from the playback puck clickable when paused with a sample.
- Decrease zone circle and accuracy circle opacity during playback (`0.28x`) and when paused with a sample (`0.58x`).
- Keep track anchor dots dim with `pointer-events: none` during playback.
- Set markers and circles back to full opacity when playback clears, while collision-occluded zones stay hidden.

## [0.7.0] - 2026-12-22

- Add `AMap.PlaceSearch` to the plugin allowlist and connect overview and zone editor search with a 60-entry 24-hour
  local cache, a `120` daily browser limit, and a `/_AMapService/v3/place/text` fallback.
- Add a 3-tier layout (`mobile <= 600px`, `tablet 601px..1024px`, `desktop > 1024px`) plus `compact` grid mode.
- Fit panel height to content, keep headers and controls fixed, and use `4px` rounded scrollbars for nested lists.
- Keep playback marker updates locked to animation frames and remove short zone occupancy error states under `45s`
  between identical states.
- Use `es-toolkit`, `nanostores`, `@nanostores/lit`, and `ofetch` for shared utilities, state, and HTTP requests.
- Add `oxlint` (`.oxlintrc.json`, `pnpm lint`), `AGENTS.md`, open-source governance files, `.editorconfig`,
  `renovate.json`, and GitHub issue and pull request templates.
- Replace README preview images with a 2x2 showcase of four dark-mode AMap Retina screenshots.
- Change the default sidebar and panel title to `地图 · 高德` and sync integration entry titles on options updates.

## [0.6.5] - 2026-12-22

- Render a continuous Retina Canvas2D gradient trajectory ribbon through `AMap.CustomLayer`.
- Replace circle editing handles with Shadow-DOM pointer-capture drag handles for zone center and radius.

## [0.6.4] - 2026-12-22

- Keep AMap U-turns in snapped routes, add a playback speed selector, and smooth marker playback motion.

## [0.6.3] - 2026-12-22

- Prevent route loops in road alignment and improve playback interaction controls.

## [0.6.2] - 2026-12-22

- Serve JSONP proxy responses as `application/javascript` and add a JSON fallback path.

## [0.6.1] - 2026-12-21

- Fit history trajectories to AMap navigation routes.

## [0.6.0] - 2026-12-21

- Add four-layer trajectory fusion and confidence-aware road segment rendering.
- Separate timeline switches, refine the zone editor, and score multi-route candidates.
- Fit tracks with centripetal curves, gated road alignment, and playback camera follow.

## [0.4.1] - 2026-12-21

- Pace history playback by distance and compress stationary dwells.

## [0.4.0] - 2026-12-21

- Add the visual zone editor for administrators and improve the timeline detail layout.

## [0.3.1] - 2026-12-21

- Hide exposed map grids, refine logo spacing, and add integration brand assets.

## [0.3.0] - 2026-12-21

- Upgrade to a Home Assistant custom integration with a sidebar panel, `/_AMapService` proxy, and Shadow DOM style
  mirroring.

## [0.2.0] - 2026-12-21

- Add the MIT License, refine marker borders, history playback, cached reverse geocoding, and the visual card editor.

## [0.1.0] - 2026-12-15

- Add the initial `ha-amap-card` MVP, quota safety checks, startup dark style sync, and release workflow.
