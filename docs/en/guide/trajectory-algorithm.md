# Trajectory Algorithm and Rendering

This page explains how `ha-amap` converts coordinates locally, segments stops and moves, matches routes, and renders
tracks at 60fps on Canvas2D.

## 1. Local Coordinate Conversion

`src/geo/coord-transform.ts` converts `wgs84`, `gcj02`, and `bd09` locally with zero AMap API requests:

- **China boundary**: `outOfChina()` checks `[72.004, 137.8347]` by `[0.8293, 55.8271]` and leaves outside points
  unchanged.
- **WGS-84 and GCJ-02**: forward offset uses Krasovsky parameters ($a = 6378245.0$, $e^2 = 0.006693421622965943$).
  `gcj02ToWgs84()` uses up to `6` fixed-point iterations and stops below `1e-9` degrees.
- **BD-09 and GCJ-02**: uses the standard polar offset with `X_PI = π × 3000 / 180`.

## 2. Four-Stage Stop–Move and Observability Pipeline

Raw tracker logs contain indoor Wi-Fi jumps, cell-tower spikes, and short bounces.
`src/data/history.ts` and `src/amap/road-snap-service.ts` use four stages to keep stationary noise out of trip tracks.

### Stage 1: Heteroscedastic Variance and Chi-Square Filter (`cleanTrackPoints`)

Each point combines reported GPS accuracy with an intrinsic building-scale variance ($\sigma_0 = 15\text{ m}$):

$$
\sigma_i = \operatorname{clamp}(a_i,\ 8,\ 500), \qquad v_i = \sigma_i^2 + \sigma_0^2 = \sigma_i^2 + 225
$$

When accuracy is absent, $a_i$ defaults to `18 m`.
For three consecutive points $(\text{prev}, \text{cur}, \text{next})$, define
$v_{\text{sum}} = v_{\text{prev}} + v_{\text{next}}$ and $\chi^2_{2,0.95} = 5.991$:

$$
\text{sameSpot} \iff \frac{d_{\text{span}}^2}{v_{\text{prev}} + v_{\text{next}}} \le 5.991 \ \lor\ \text{sameDwell}(\text{prev}, \text{next})
$$

`sameDwell` is true when points are within `45 m`, or inside the same zone within `300 m`.
The filter always keeps endpoints and removes three spike classes:

- **Coarse fixes**: accuracy `> 160 m` with a neighbor `<= 100 m` and `dSpan < 0.8 * minJump`, or `sameSpot` with
  accuracy `>= 55 m`, `minJump > 45 m`, and `dSpan < 0.35 * minJump`.
- **Single-point V-spikes**: span `<= 10 min`, both jumps `> 350 m`, and `dSpan < min(120 m, 0.25 * minJump)`.
- **Ping-pong bounces**: span `<= 10 min`, `sameSpot`, `minJump > max(55 m, sqrt(5.991 * vSum))`, and
  `dSpan < min(45 m, 0.25 * minJump)`.

### Stage 2: Online Precision-Weighted Stop Centroid (`splitTrackIntoLegs`)

The splitter maintains an online centroid weighted by inverse variance ($w_k = 1 / v_k$):

$$
W = \sum_{k} w_k, \qquad \mu = \frac{1}{W}\sum_{k} w_k \mathbf{x}_k
$$

A point belongs to the active stop if it is in the same zone within `300 m` or satisfies:

$$
\|\mathbf{x} - \mu\|_2 \le \max\!\left(45,\ \sqrt{5.991\left(v + \frac{1}{W}\right)}\right)
$$

A one-point lookahead within `5 min` (`DWELL_CLUSTER_MS`) stops single spikes from a false break of a valid stop.
A stop confirms when its span reaches `5 min` (or ends inside the same zone).

`pickSettledDwellPoint()` selects a stable interior anchor with accuracy `<= 65 m` with cost
`1.5 * sigma + (k === start ? 35 : 0) + sum(dist)`.
If departure or arrival points sit `>= 18 m` from that anchor, the code adds a transition at `4.5 m/s` (min `15 s`).
The splitter also breaks legs on gaps `>= 10 min` with a zone change or speed `< 1500 m/h`.
Sharp reversals (`dPrev >= 400 m`, `dNext >= 400 m`, `dt >= 240 s`, cosine `< -0.45`) also split a leg.

### Stage 3: Move Significance Gate (`computeMoveSignificance`)

For each candidate leg ($m \ge 2$ points), the gate calculates centroid $(\mu_x, \mu_y)$, chi-square, effective sigma,
radius of gyration, and reduced chi-square:

$$
\chi^2 = \sum_{k=1}^{m} \frac{(x_k - \mu_x)^2 + (y_k - \mu_y)^2}{v_k}, \qquad
\sigma_{\text{eff}} = \sqrt{\frac{m}{W}}, \qquad
R_g = \sqrt{\frac{\chi^2}{W}}, \qquad
\chi^2_{\nu} = \frac{\chi^2}{2(m - 1)}
$$

When $m \ge 5$ and `span < 250 m`, the gate measures steps `>= 8 m` for straightness
$\eta = \text{span} / \max(1, \text{gross})$ and mean turn cosine $\overline{\cos\theta}$.
If `turnCount >= 2`, $\eta < 0.22$, and $\overline{\cos\theta} < -0.2$, the leg is oscillation (`isOscillation`).

A leg is significant only when all five rules are true:

1. `grossM >= 45 m`.
2. `spanMeters >= max(45, sqrt(5.991) * sigma_eff)`.
3. `rgMeters >= max(18, 0.95 * sigma_eff)`.
4. `reducedChi2 >= 1.15`.
5. `isOscillation` is `false`.

### Stage 4: Road-Network Observability Loop (`isUnobservableMicroLeg`)

Inside mainland China, a leg with no road match (and no quota lock or proxy error) enters `isUnobservableMicroLeg()`:

- Drop the leg if `spanM < 130 m`.
- Drop the leg if `spanM < 220 m` and every point sits inside the same zone.

Then the list of remaining legs receives new sequential indices.
Devices that stay near one building naturally show the stay-only view instead of short indoor jumps.

## 3. Three-Hour Origin Lookback and Seven-Day Corridor Memory

- **Origin lookback (`extendInProgressOrigin`)**: When a track starts outside a zone within `45 min` of the window edge
  without a `5`-minute stop, the code reads up to `3` prior hours from `CorridorMemoryCache.entityEntries`.
  This recovers trip origins with zero extra WebSocket requests.
- **Corridor memory (`CorridorMemoryCache`)**: The cache keeps `7` days of entity history in memory for `30 min`.
  It merges `device_tracker` telemetry (`±20 s` window, gap splice `> 90 s` for accuracy `<= 65 m` and offset `> 45 m`)
  and deduplicates corridor samples at `35 m` (accuracy `<= 100 m`).
- **Support ratio**: `computeCorridorSupport()` checks how many of up to `64` route samples sit within `140 m` of prior
  history (outside a `±120 s` exclusion pad).

## 4. RTS Smoother and G1 Clothoid Backup

- **RTS smoother (`src/geo/kinematics.ts`)**: Two decoupled constant-velocity filters smooth East and North axes with
  process acceleration `0.35`, sigma clamped to `[6, 180] m` (default `22 m`), and velocity variance `6.25` at speeds
  `>= 0.8 m/s`.
  Interior shifts stay within $\min(0.65\sigma_i,\ 35\text{ m})$, and endpoints and zone points stay fixed.
- **Bertolazzi–Frego G1 clothoid (`src/geo/clothoid.ts`)**: Provides smooth curves when road match is off or empty.
  It uses `8`-point Gauss–Legendre quadrature and `4` Newton steps (max angle `1.35 rad`, min cosine integral `0.28`).
  Gaps `> 3500 m` or `> 480 s` skip interpolation, and non-convergent pairs use centripetal Hermite curves.

## 5. Multi-Mode Road Match and Loop Repair

When `enable_road_snap` is `true`, `RoadSnapService` chooses one mode for each leg:

- **Walking (`AMap.Walking`)**: total distance `<= 2200 m`, max step `<= 1200 m`, peak speed `< 9.0 km/h`, and average
  speed `< 7.0 km/h`.
  Uses `25 m` RDP reduction capped at `5` anchors, with `/_AMapService/v3/direction/walking` as backup.
- **Dense correction (`AMap.GraspRoad`)**: `5..200` points with every step `<= 45 s` and `<= 400 m`.
  Accepts results only when max adjacent gap `<= 180 m`, RMS `<= 120 m`, and the fidelity gate is true.
- **Multi-policy driving (`AMap.Driving`)**: requests `MULTI_POLICIES` (policy `5`, proxy backup `strategy: "10"`), in
  chunks of up to `120` points or `80 km`.
  `selectMacroViaSpecs()` picks up to `6` straight waypoints that deviate `> 450 m` (accuracy `<= 75 m`, `>= 850 m`
  from ends).
  On straight fast roads (turn `<= 20°`, speed `>= 7.5 m/s`, legs `>= 220 m`), the query offsets `+7 m` right onto the
  forward carriageway.

`pickBestRoute()` selects the route candidate with the lowest cost:

$$
S = \text{RMS}_{600} + P_{\text{prism}} + P_{\text{heading}} + 10 \cdot T_{\text{km}} - 16 \cos(\Delta\psi_{\text{adj}})
  + 35\left|\ln\frac{t_{\text{route}}}{t_{\text{obs}}}\right| - 45 \cdot r_{\text{hist}} + 16 \cdot \text{rank} + P_{\text{loop}}
$$

- **Viaduct coil trim and loop repair (`trimTerminalViaductCoils` / `healSyntheticLoops`)**: Trims terminal ramp coils
  (`>= 300°` turn, detour ratio `>= 2.35`, backward distance `>= 120 m`, within `360 m` of endpoint).
  A `160 m` spatial grid detects unsupported crossings, near-closed loops, antiparallel pairs, and S-pretzels, while
  cloverleaf ramps stay exempt.
  Up to `5` repair passes trim U-turn stems or bridge loops with `LEAST_DISTANCE`, `MULTI_POLICIES`, or `LEAST_TIME`
  (`280/680/1350 m` pads), and pinch only same-direction necks `<= 15 m`.
- **Terminal walkway splice (`connectTerminalEndpoints`)**: Trims overshoot, then requests `AMap.Walking` for gaps
  between `22 m` and `550 m` and joins backtracks within `16 m`.
  `capTerminalConfidence()` limits walkway confidence to `0.70` and linear connectors to `0.64` (high threshold `0.72`).

## 6. 60fps Retina Canvas2D Playback and Timeline Controls

`src/amap/track-layer.ts` and `src/geo/camera-math.ts` render smooth tracks at low CPU cost:

- **Retina scratch canvas**: `AMap.CustomLayer` uses `dpr = min(2, devicePixelRatio)` and composites each full-opacity
  layer once to avoid dark joint beads.
- **Four-corner homography (`buildFrameProjector`)**: Samples `4` viewport corners and `8` center dither points to solve
  an `8×8` projection that cancels `Math.round` quantization bias.
- **Gradient buckets and decimation**: Groups edges into `96` color buckets with `24 px` viewport clip and `1.25 px`
  edge decimation.
- **Octave direction arrows (`drawWorldChevrons`)**: Uses power-of-two spacing `stepM = 2^ceil(log2(max(0.25, 52 *
  metersPerPx)))`, odd-index fade, and a `4000`-arrow cap.
- **Start and end badges**: Draws green `起` (`#10b981`) and indigo `终` (`#6366f1`), or merges them into `起·终`
  (`#0f172a`) below `22 px` separation.
- **Damped follow zoom (`buildPlaybackZoomProfile`)**: Builds an `81`-knot profile with open and close filters,
  `0.26` deadband plateau latch, two smooth passes, and speed damping `clamp(speed^-0.82, 0.22, 1)`.

### Timeline Panel (`src/components/amap-timeline.ts`)

- **Time windows**: Switches between `6h`, `12h`, `24h`, and `48h`.
- **Single-row speed bar**: Offers a logarithmic slider (`0.25×–8×`, `5` octaves), `−`/`+` steppers, an editable numeric
  value (`0.1×–16×`), wheel control, and double-click reset to `1×`.
- **Stay-only view**: When only `1` settled point remains, the panel hides playback, speed, and confidence controls and
  shows the zone stay list.
- **Confidence card**: Shows distance-weighted overall score, `实测` and `导航模拟` bars, optional `历史走廊校准` pill,
  and a backup notice when road match drops back to a smooth curve.

## 7. References

- Han, S., & Rizos, C. (1995). *Standardization of the variance-covariance matrix for GPS rapid static positioning*.
  Geomatics Research Australasia, 62, 37–54.
- Benhamou, S. (2004). *How to reliably estimate the tortuosity of an animal's path: straightness, sinuosity, or fractal
  dimension?* Journal of Theoretical Biology, 229(2), 209–220.
- González, M. C., Hidalgo, C. A., & Barabási, A.-L. (2008). *Understanding individual human mobility patterns*.
  Nature, 453(7196), 779–782.
- Spaccapietra, S., Parent, C., Damiani, M. L., de Macêdo, J. A. F., Porto, F., & Vangenot, C. (2008).
  *A conceptual view on trajectories*. Data & Knowledge Engineering, 65(1), 126–146.
- Palma, A. T., Bogorny, V., Kuijpers, B., & Alvares, L. O. (2008). *A clustering-based approach for discovering
  interesting places in trajectories*. Proceedings of the 2008 ACM Symposium on Applied Computing (SAC), 863–868.
- Newson, P., & Krumm, J. (2009). *Hidden Markov map matching through noise and sparseness*.
  Proceedings of the 17th ACM SIGSPATIAL International Conference on Advances in Geographic Information Systems.
- Bertolazzi, E., & Frego, M. (2015). *G1 fitting with clothoids*.
  Mathematical Methods in the Applied Sciences, 38(5), 881–897.
- Aslak, U., & Alessandretti, L. (2020). *Infostop: Scalable stop-location detection in multi-user mobility data*.
  arXiv:2003.14370.
