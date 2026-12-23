# Changelog

All notable changes to `ha-amap` appear in this file.

## Versioning and Release Policy

Before `1.0.0`, `ha-amap` uses these rules:

- `0.Y.0`: new features, layout changes, or configuration changes.
- `0.y.Z`: bug fixes, proxy fixes, and small visual improvements.
- A signed `vX.Y.Z` tag on `main` triggers `.github/workflows/release.yml`, which publishes `ha_amap.zip` and
  `ha-amap.js` for HACS releases.

## [0.7.9] - 2026-12-23

- Add optional `connected` and `config.state` fields to `HomeAssistant` and `HassConfig` in `src/types/config.ts`.
- Stop `ha_amap/config` WebSocket requests in `<ha-amap-panel>` while `hass.connected` is `false`.
- Wait one microtask when `hass` is set before `panel` in `<ha-amap-panel>` so only one request starts.
- Clear error state and load configuration again when Home Assistant connects again or reaches `RUNNING`.
- Add a button (`data-action="retry-load"`) to try the load again in the error card of `<ha-amap-panel>`.
- Stop credential hydration and map initialization in `<ha-amap-card>` while `hass.connected` is `false`.
- Show no `missing-key` overlay in `<ha-amap-card>` while credentials load or wait for a connection.
- Call `requestUpdate()` when `_hyd` finishes in `<ha-amap-card>` so unconfigured cards show the `missing-key` overlay.
- Start `CorridorMemoryCache` requests in `_loadHist` only after history returns with legs or an off-zone start.
- Add a `config_entries` fallback in `ws_get_config` when `hass.data["ha_amap"]` has no `"config"` entry.
- Compact `HOST_GUARD_CSS` whitespace in `src/amap/shadow-style-sync.ts` and update spacing checks in unit tests.
- Remove whitespace around `!important` and `>` combinators in `collapseCssText` in `vite.config.ts`.
- Shorten internal private member names in the card, panel, gesture, overview, timeline, renderer, and guard modules.
- Update the version of the road-snap cache key to `v0.7.9`.

## [0.7.8] - 2026-12-23

- Extend `<ha-amap-panel>` into the bottom safe area and remove `--safe-area-inset-bottom` from `:host` height.
- Add negative `margin-bottom` on `<ha-amap-panel>` to cancel the bottom padding of `<ha-panel-custom>`.
- Add bottom safe-area padding to `.state-box` when `<ha-amap-panel>` loads or shows an error.
- Add `data-ha-panel` to `<ha-amap-card>` inside `<ha-amap-panel>` to use `--safe-area-inset-bottom` or `env()`.
- Replace `--panel-bleed-bottom` with `--amap-sb` in `<ha-amap-card>` and measure it on `.overlay-root`.
- Add the bottom inset to the bottom clearance of the desktop logo and sidebar overlap checks in `_updLogo`.
- Set `<amap-bottom-sheet>` to `bottom: 0` and add the bottom inset to its collapsed height.
- Fade `.scroll-body` and disable pointer events on it when `<amap-bottom-sheet>` collapses into the safe area.
- Add bottom safe-area padding to mobile lists, detail bodies, and footers, and decrease the maximum height of the
  sidebar.
- Update the road-snap cache key version to `v0.7.8`.

## [0.7.7] - 2026-12-23

- Increase `DWELL_ZONE_RADIUS_M` from `250` to `300` so the dwell radius matches a 150 m zone diameter.
- Replace the fixed dwell-bounce filter in `cleanTrackPoints` with heteroscedastic chi-square checks for coarse and
  ping-pong points.
- Add `maxTrackSpreadMeters` to measure spatial spread across up to six extreme points in linear time.
- Add an online Stop centroid in `splitTrackIntoLegs` that uses precision weights and skips single-sample excursions.
- Export `computeMoveSignificance` to measure displacement, radius of gyration, reduced chi-square, and oscillation, and
  use it in `splitTrackIntoLegs`.
- Export `isUnobservableMicroLeg` to omit short unresolved legs when no error or quota lock exists, and re-index the
  remaining legs.
- Return one settled dwell point from `reassembleTrackPoints` when `legs` is empty and fallback points exist.
- Return no track segments from `fetchEntityHistory` when `legs` is empty.
- Use `_aLegs()` in `_visibleAnchors` so anchor dots agree with the remaining legs and return `[]` when none exist.
- Load prior context when `legs` is empty in `_loadHist`, and start road-snap only after origin recovery creates legs.
- Hide playback controls, follow toggle, speed bar, and legend in `<amap-timeline>` when no moving track exists.
- Show `一直在 <label> · 该时段位置未移动，暂无可回放轨迹` for one stay entry in the stationary timeline status.
- Send no `timeline-sample` event from `_act` when fewer than two track points exist.
- Remove the preset button row from the playback speed bar in `<amap-timeline>`. Keep one row with the continuous
  slider, steppers, wheel control, double-click reset to `1×`, and custom numeric input.
- Update the road-snap cache key version to `v0.7.7`.

## [0.7.6] - 2026-12-22

- Add `entityEntries` to `EntityPriorContext` in `CorridorMemoryCache` without extra WebSocket requests.
- Export `extendInProgressOrigin` to prepend prior origin points when a history window starts mid-trip.
- Rebuild `zoneActivity` with prior entries from the restored trip start through the first history point.
- Keep `fetchEntityHistory` WebSocket query parameters unchanged and start `extendInProgressOrigin` before the
  road-snap step.
- Start `CorridorMemoryCache` queries for non-zone entities also when `enable_road_snap` is disabled.
- Draw earlier trip legs with outline casing, time gradients, and softer direction chevrons in the idle overview.
- Draw `起` and `终` endpoint badges, or one `起·终` pill when endpoints overlap, on the track canvas.
- Move endpoint badges outward with a white leader line when an idle badge is near a zone center.
- Add `setActiveLeg` to `AmapTrackLayer` so anchor dot emphasis follows the active leg without DOM rebuilds.
- Add the `起点 ` prefix to the ready timeline status when playback is idle at `0%` with no focused activity.
- Update the road-snap cache key version to `v0.7.6`.
- Replace chevron arrows on the sidebar toggle with an outlined sidebar-panel icon. Add a `1px` border in the detail
  header so the toggle is clear from the `back` button.

## [0.7.5] - 2026-12-22

- Add the current entity coordinate to track history when it is in the same dwell and at least `12 m` away.
- Select the settled dwell point inside each stay of `5 min` or more and each final zone stay.
- Move the end of each leg that enters a dwell to the settled dwell point with a bounded arrival timestamp.
- Start the next leg at the settled dwell point when the exit point is at least `18 m` away.
- Cut overshoot at the start and end of a route before terminal connection and before direct closure to the exact
  coordinate.
- Connect terminal gaps between `22 m` and `550 m` through `AMap.Walking` for `AMap.Driving` and `AMap.GraspRoad`
  routes.
- Remove street-side backtrack segments when an `AMap.Walking` route meets the earlier road path within `16 m`.
- Close remaining terminal gaps between `3 m` and `320 m` directly to the exact origin or destination coordinate.
- Send no extra `AMap.Walking` requests when a route starts and ends within `12 m` of the track endpoints.
- Limit confidence scores below `0.72` (`inferred`) for terminal vertices more than `18 m` from the base route.
- Update the road-snap cache key version to `v0.7.5`.

## [0.7.4] - 2026-12-22

- Keep playback active and hold the timestamp position when road-snap updates replace the track.
- Show `正在拟合路线…` in the ready timeline status while `roadSnapLoading` and `roadSnapActive` are true.
- Move the playback marker to the interpolated point on the new track immediately when the track changes.
- Request multi-day prior context at the same time as entity history, with a `900 ms` time limit.
- Emit `trackSwapped` on track updates and move the camera smoothly across lateral jumps of `0.0025°` or more.
- Set playback back to `0` when the entity changes, `hoursToShow` changes, `loading` becomes true, or time windows do
  not overlap.
- Remove unsupported viaduct and garage S-coils at the start and end of snapped routes without extra API calls.
- Find backward-flow loops on two-anchor chunks and find mid-route S-pretzel coils up to `3000 m`.
- Use `AMap.DrivingPolicy.LEAST_DISTANCE` first for loop bridges, then `MULTI_POLICIES`, and use `LEAST_TIME` only if
  both give no route.
- Increase bridge padding to `[280, 680, 1350]` m and use chunk endpoints when `1350 m` reaches an end.
- Accept each loop heal across five passes when total loop length decreases by at least `65%` of that loop span.
- Replace the timeline speed popover with an inline speed bar (`0.1×`–`16×`), logarithmic slider, stepper buttons,
  custom numeric input, and octave ticks (`0.25×`–`8×`).
- Change playback speed while animation runs without a stop, and keep the selected speed across track updates and
  resets.
- Replace discrete damping steps for playback zoom with a continuous curve (`s^-0.82`, clamped to `[0.22, 1]`).
- Update playback state before follow moves the camera so synchronous `CustomLayer.render()` calls draw the current
  puck once.
- Project track frames with a 4-corner Web-Mercator homography and 8 center offset samples to stay sub-pixel with 12
  map projection calls.
- Pin direction chevrons to cached arc lengths in meters with octave crossfades, viewport culling, and 96-bucket
  gradient path batching.
- Remove the manual `贴路` switch so `enable_road_snap` controls road-snapping with automatic fallback.
- Widen the desktop (`412px`) and tablet (`372px`) entity detail sidebar and raise the split scroll query to `700px`.
- Add custom progress-filled range sliders, move status above the speed bar, and add a `.cfb` composition bar to
  `<amap-timeline>`.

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
