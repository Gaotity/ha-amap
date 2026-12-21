import type { HistoryTrackPoint } from "../data/history";
import { isBlackoutGap, mkTrackPt, planeScale, type SplineOptions } from "./spline";

const M_LAT = 111_320;
const LONG_GAP_M = 3500;
const LONG_GAP_MS = 480_000;
const MAX_CLOTHOID_ANGLE_RAD = 1.35;
const MIN_CHORD_COS_INTEGRAL = 0.28;
const NEWTON_STEPS = 4;

// 8-point Gauss-Legendre quadrature nodes and weights mapped from [-1, 1] to [0, 1].
const GL_HALF_NODES = [
  0.1834346424956498,
  0.525532409916329,
  0.7966664774136267,
  0.9602898564975363,
] as const;
const GL_HALF_WEIGHTS = [
  0.362683783378362,
  0.3137066458778873,
  0.2223810344533745,
  0.1012285362903763,
] as const;

const GL_U: number[] = [];
const GL_W: number[] = [];
for (let i = GL_HALF_NODES.length - 1; i >= 0; i -= 1) {
  GL_U.push((1 - GL_HALF_NODES[i]!) * 0.5);
  GL_W.push(GL_HALF_WEIGHTS[i]! * 0.5);
}
for (let i = 0; i < GL_HALF_NODES.length; i += 1) {
  GL_U.push((1 + GL_HALF_NODES[i]!) * 0.5);
  GL_W.push(GL_HALF_WEIGHTS[i]! * 0.5);
}

function wrapPi(angle: number): number {
  let r = (angle + Math.PI) % (2 * Math.PI);
  if (r < 0) r += 2 * Math.PI;
  return r - Math.PI;
}

function evalDelta(u: number, d0: number, d1: number, coeffA: number): number {
  return (1 - u) * d0 + u * d1 + coeffA * u * (1 - u);
}

function quadXY(d0: number, d1: number, coeffA: number): { x: number; y: number; dy: number } {
  let x = 0;
  let y = 0;
  let dy = 0;
  for (let k = 0; k < GL_U.length; k += 1) {
    const u = GL_U[k]!;
    const w = GL_W[k]!;
    const delta = evalDelta(u, d0, d1, coeffA);
    const c = Math.cos(delta);
    x += w * c;
    y += w * Math.sin(delta);
    dy += w * u * (1 - u) * c;
  }
  return { x, y, dy };
}

function centripetalTan(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dt1: number,
): [number, number] {
  const ux = bx - ax;
  const uy = by - ay;
  const wx = cx - bx;
  const wy = cy - by;
  const c0 = Math.hypot(ux, uy);
  const c1 = Math.hypot(wx, wy);
  const d0 = Math.sqrt(Math.max(1, c0));
  const d2 = Math.sqrt(Math.max(1, c1));
  const w = d0 + d2;
  let mx = ((d2 * ux) / d0 + (d0 * wx) / d2) * (dt1 / w);
  let my = ((d2 * uy) / d0 + (d0 * wy) / d2) * (dt1 / w);
  const lo = Math.min(c0, c1);
  const m = Math.hypot(mx, my);
  const cap = 0.5 * lo;
  // Clamp tangents on sharp reversals (>135 deg) and asymmetric chords (>6:1).
  if (
    m > cap
    && (lo <= 0 || Math.max(c0, c1) / lo > 6 || (ux * wx + uy * wy) / (c0 * c1) < -Math.SQRT1_2)
  ) {
    mx *= cap / m;
    my *= cap / m;
  }
  return [mx, my];
}

function solveClothoidA(d0: number, d1: number): { coeffA: number; xInt: number } | null {
  let coeffA = -3 * (d0 + d1);
  for (let iter = 0; iter < NEWTON_STEPS; iter += 1) {
    const { y, dy } = quadXY(d0, d1, coeffA);
    if (!Number.isFinite(y) || !Number.isFinite(dy) || Math.abs(dy) < 1e-9) {
      return null;
    }
    coeffA -= y / dy;
  }
  const { x, y } = quadXY(d0, d1, coeffA);
  if (!Number.isFinite(coeffA) || !Number.isFinite(x) || x <= MIN_CHORD_COS_INTEGRAL || Math.abs(y) > 1e-2) {
    return null;
  }
  return { coeffA, xInt: x };
}

function sampleFallbackChord(
  xs: number[],
  ys: number[],
  gap: boolean[],
  i: number,
  subs: number,
  a: HistoryTrackPoint,
  b: HistoryTrackPoint,
  lng0: number,
  lat0: number,
  mLng: number,
  out: HistoryTrackPoint[],
): void {
  const n = xs.length;
  const cAt = (r: number[], idx: number) =>
    idx < 0 ? 2 * r[0]! - r[1]! : idx >= n ? 2 * r[n - 1]! - r[n - 2]! : r[idx]!;
  const x1 = xs[i]!;
  const y1 = ys[i]!;
  const x2 = xs[i + 1]!;
  const y2 = ys[i + 1]!;
  const c = Math.hypot(x2 - x1, y2 - y1);
  const dt = Math.sqrt(Math.max(1, c));
  const gL = i > 0 && gap[i - 1];
  const gR = i + 2 < n && gap[i + 1];
  const [m1x, m1y] = centripetalTan(
    gL ? 2 * x1 - x2 : cAt(xs, i - 1),
    gL ? 2 * y1 - y2 : cAt(ys, i - 1),
    x1,
    y1,
    x2,
    y2,
    dt,
  );
  const [m2x, m2y] = centripetalTan(
    x1,
    y1,
    x2,
    y2,
    gR ? 2 * x2 - x1 : cAt(xs, i + 2),
    gR ? 2 * y2 - y1 : cAt(ys, i + 2),
    dt,
  );
  for (let k = 1; k <= subs; k += 1) {
    const u = k / (subs + 1);
    const h = u * u * (3 - 2 * u);
    const um = u - 1;
    const q = u * um;
    const px = (1 - h) * x1 + h * x2 + q * (um * m1x + u * m2x);
    const py = (1 - h) * y1 + h * y2 + q * (um * m1y + u * m2y);
    out.push(
      mkTrackPt(
        Math.round(a.timestampMs + (b.timestampMs - a.timestampMs) * u),
        lng0 + px / mLng,
        lat0 + py / M_LAT,
        a,
      ),
    );
  }
}

/**
 * Fits a Bertolazzi-Frego G1 Hermite clothoid through observed track anchors.
 * Angles use navigation convention Math.atan2(dxEast, dyNorth), clockwise from North.
 */
export function fitClothoidTrack(points: HistoryTrackPoint[], opts: SplineOptions = {}): HistoryTrackPoint[] {
  const n = points.length;
  if (n < 2) {
    return points.slice();
  }
  const hasBothEndHeadings =
    n === 2
    && typeof points[0]!.headingRad === "number"
    && Number.isFinite(points[0]!.headingRad)
    && typeof points[1]!.headingRad === "number"
    && Number.isFinite(points[1]!.headingRad);
  if (n < 3 && !hasBothEndHeadings) {
    return points.slice();
  }

  const maxSub = opts.maxSubdivisions ?? 8;
  const minC = opts.minChordMeters ?? 40;
  const maxM = opts.longGapMeters ?? LONG_GAP_M;
  const maxMs = opts.longGapMs ?? LONG_GAP_MS;
  const lng0 = points[0]!.gcjLng;
  const lat0 = points[0]!.gcjLat;
  const mLng = planeScale(lat0);

  const xs: number[] = [];
  const ys: number[] = [];
  const gap: boolean[] = [];
  for (let i = 0; i < n; i += 1) {
    xs.push((points[i]!.gcjLng - lng0) * mLng);
    ys.push((points[i]!.gcjLat - lat0) * M_LAT);
    if (i > 0) {
      gap.push(isBlackoutGap(points[i - 1]!, points[i]!, maxM, maxMs));
    }
  }

  const cAt = (r: number[], idx: number) =>
    idx < 0 ? 2 * r[0]! - r[1]! : idx >= n ? 2 * r[n - 1]! - r[n - 2]! : r[idx]!;
  const thetas = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const h = points[i]!.headingRad;
    if (typeof h === "number" && Number.isFinite(h)) {
      thetas[i] = wrapPi(h);
      continue;
    }
    const gL = i > 0 && gap[i - 1];
    const gR = i < n - 1 && gap[i];
    const px = gL ? 2 * xs[i]! - xs[i + 1]! : cAt(xs, i - 1);
    const py = gL ? 2 * ys[i]! - ys[i + 1]! : cAt(ys, i - 1);
    const nx = gR ? 2 * xs[i]! - xs[i - 1]! : cAt(xs, i + 1);
    const ny = gR ? 2 * ys[i]! - ys[i - 1]! : cAt(ys, i + 1);
    const [mx, my] = centripetalTan(px, py, xs[i]!, ys[i]!, nx, ny, 1);
    thetas[i] = Math.hypot(mx, my) > 1e-9 ? Math.atan2(mx, my) : 0;
  }

  const out: HistoryTrackPoint[] = [points[0]!];
  for (let i = 0; i < n - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const x1 = xs[i]!;
    const y1 = ys[i]!;
    const dx = xs[i + 1]! - x1;
    const dy = ys[i + 1]! - y1;
    const chord = Math.hypot(dx, dy);
    const subs =
      maxSub > 0 && !gap[i] && chord >= minC && chord <= maxM
        ? Math.min(maxSub, Math.max(2, Math.round(chord / 180)))
        : 0;

    if (subs > 0) {
      // Chord azimuth in navigation convention (0 = North, +PI/2 = East).
      const phi = Math.atan2(dx, dy);
      const d0 = wrapPi(thetas[i]! - phi);
      const d1 = wrapPi(thetas[i + 1]! - phi);
      const solved =
        Math.abs(d0) <= MAX_CLOTHOID_ANGLE_RAD && Math.abs(d1) <= MAX_CLOTHOID_ANGLE_RAD
          ? solveClothoidA(d0, d1)
          : null;

      if (solved) {
        const scale = chord / solved.xInt;
        let curX = x1;
        let curY = y1;
        let uPrev = 0;
        for (let k = 1; k <= subs; k += 1) {
          const u = k / (subs + 1);
          const span = u - uPrev;
          for (let q = 0; q < GL_U.length; q += 1) {
            const t = uPrev + span * GL_U[q]!;
            const w = span * GL_W[q]!;
            const ang = phi + evalDelta(t, d0, d1, solved.coeffA);
            curX += scale * w * Math.sin(ang);
            curY += scale * w * Math.cos(ang);
          }
          const pt = mkTrackPt(
            Math.round(a.timestampMs + (b.timestampMs - a.timestampMs) * u),
            lng0 + curX / mLng,
            lat0 + curY / M_LAT,
            a,
          );
          pt.headingRad = wrapPi(phi + evalDelta(u, d0, d1, solved.coeffA));
          out.push(pt);
          uPrev = u;
        }
      } else {
        sampleFallbackChord(xs, ys, gap, i, subs, a, b, lng0, lat0, mLng, out);
      }
    }
    out.push(b);
  }
  return out;
}
