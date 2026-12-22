import {
  computeNormT,
  findBlackoutGaps,
  resolvePrimaryLegIndex,
  sampleTrackGradientColor,
  type HistoryTrackPoint,
  type HistoryTripLeg,
  type PlaybackSample,
  type TrackSegment,
} from "../data/history";
import { ptDist } from "../geo/spline";
import type {
  AMapCustomLayer,
  AMapMap,
  AMapMarker,
  AMapNamespace,
  AMapPixel,
  AMapPolyline,
} from "../types/amap";

const MAX_ANCHOR_DOTS = 64;
const PRIMARY_ANCHOR_SPACING_M = 40;
const SECONDARY_ANCHOR_SPACING_M = 75;
const CHEV_STEP = 92;
const CHEV_ARM = 4.2;

export interface TrackRibbonState {
  legs: HistoryTripLeg[];
  points?: HistoryTrackPoint[];
  isDark: boolean;
  focusedLegIndex?: number | null;
  activeTimestampMs?: number | null;
}

// Tuple: [x0, y0, x1, y1, t0, t1, isSimulated].
type Edge = [number, number, number, number, number, number, boolean];

export interface TrackAnchorDot {
  point: HistoryTrackPoint;
  primary: boolean;
}

export type TrackAnchorInput = HistoryTrackPoint | TrackAnchorDot;

export interface PlaybackMarkerOptions {
  label?: string;
  isDark?: boolean;
}

function buildDot(options?: PlaybackMarkerOptions): HTMLElement {
  const el = document.createElement("div");
  el.className = "ha-amap-playback-marker";
  el.setAttribute("data-playback-marker", "true");
  if (options?.label) {
    el.title = options.label;
  }
  el.style.cssText = `width:16px;height:16px;border-radius:50%;background:#03a9f4;border:3px solid ${options?.isDark === false ? "#fff" : "#f8fafc"};box-shadow:0 0 0 4px rgba(3,169,244,.28),0 2px 8px rgba(0,0,0,.38);box-sizing:border-box;pointer-events:none;will-change:transform`;
  return el;
}

function formatAnchorTooltip(pt: HistoryTrackPoint): string {
  const d = new Date(pt.timestampMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const parts = [`实测上报 ${sameDay ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`}`];
  if (typeof pt.gpsAccuracy === "number" && Number.isFinite(pt.gpsAccuracy)) {
    parts.push(`精度 ±${Math.round(pt.gpsAccuracy)}m`);
  }
  if (typeof pt.speedMps === "number" && Number.isFinite(pt.speedMps) && pt.speedMps >= 0.5) {
    parts.push(`${Math.round(pt.speedMps * 3.6)} km/h`);
  }
  return parts.join(" · ");
}

function buildAnchorDot(pt: HistoryTrackPoint, primary: boolean, isDark: boolean): HTMLElement {
  const el = document.createElement("div");
  el.className = "ha-amap-track-anchor";
  el.setAttribute("data-track-anchor", "true");
  el.setAttribute("data-anchor-primary", String(primary));
  el.title = formatAnchorTooltip(pt);
  el.style.cssText = primary
    ? `width:10px;height:10px;border-radius:50%;background:#fff;border:2.5px solid ${isDark ? "#0ea5e9" : "#0284c7"};box-shadow:${isDark ? "0 0 0 1.5px rgba(15,23,42,.88),0 1px 4px rgba(0,0,0,.55)" : "0 0 0 1.5px rgba(255,255,255,.92),0 1px 4px rgba(15,23,42,.28)"};box-sizing:border-box;cursor:pointer`
    : `width:8px;height:8px;border-radius:50%;background:#fff;border:2px solid ${isDark ? "#38bdf8" : "#0284c7"};opacity:0.78;box-shadow:0 0 0 1px rgba(15,23,42,.72);box-sizing:border-box;cursor:pointer`;
  return el;
}

function dedupeRun(run: TrackAnchorDot[], minSpacingM: number): TrackAnchorDot[] {
  if (run.length <= 2) {
    return run.slice();
  }
  const first = run[0]!;
  const last = run[run.length - 1]!;
  const out: TrackAnchorDot[] = [first];
  for (let i = 1; i < run.length - 1; i += 1) {
    const item = run[i]!;
    if (
      ptDist(item.point, out[out.length - 1]!.point) >= minSpacingM
      && ptDist(item.point, last.point) >= minSpacingM
    ) {
      out.push(item);
    }
  }
  out.push(last);
  return out;
}

function evenSubsample(items: TrackAnchorDot[], cap: number): TrackAnchorDot[] {
  if (cap <= 0) return [];
  if (items.length <= cap) return items;
  if (cap === 1) return [items[0]!];
  return Array.from({ length: cap }, (_, k) => items[Math.round((k * (items.length - 1)) / (cap - 1))]!);
}

function selectAnchorDots(anchors: TrackAnchorInput[]): TrackAnchorDot[] {
  if (anchors.length === 0) {
    return [];
  }
  const normalized: TrackAnchorDot[] = anchors.map((a) => ("point" in a ? a : { point: a, primary: true }));
  const deduped: TrackAnchorDot[] = [];
  let i = 0;
  while (i < normalized.length) {
    const primary = normalized[i]!.primary;
    let j = i + 1;
    while (j < normalized.length && normalized[j]!.primary === primary) {
      j += 1;
    }
    deduped.push(...dedupeRun(normalized.slice(i, j), primary ? PRIMARY_ANCHOR_SPACING_M : SECONDARY_ANCHOR_SPACING_M));
    i = j;
  }
  if (deduped.length <= MAX_ANCHOR_DOTS) {
    return deduped;
  }
  const keepPrimary = new Set(evenSubsample(deduped.filter((d) => d.primary), MAX_ANCHOR_DOTS));
  const keepSecondary = new Set(evenSubsample(deduped.filter((d) => !d.primary), Math.max(0, MAX_ANCHOR_DOTS - keepPrimary.size)));
  return deduped.filter((d) => keepPrimary.has(d) || keepSecondary.has(d));
}

function segOpts(s: TrackSegment) {
  return {
    strokeColor: s.strokeColor,
    strokeWeight: s.strokeWeight ?? 5,
    strokeOpacity: s.strokeOpacity ?? 0.86,
    strokeStyle: s.strokeStyle ?? "solid",
    ...(s.strokeDasharray ? { strokeDasharray: s.strokeDasharray } : {}),
    isOutline: s.isOutline ?? true,
    outlineColor: s.outlineColor ?? "#0b1120",
    borderWeight: s.borderWeight ?? 1.5,
    showDir: s.showDir ?? true,
    zIndex: s.zIndex ?? (55 + s.index),
  };
}

function rmOverlay(map: AMapMap | null, target: AMapPolyline[] | AMapMarker[] | AMapMarker | null): void {
  if (map && target && (!Array.isArray(target) || target.length > 0)) {
    try {
      map.remove(target);
    } catch {
      // Ignore removal errors when the map instance is inactive.
    }
  }
}

const optSig = (o: ReturnType<typeof segOpts>) =>
  `${o.strokeColor}|${o.strokeWeight}|${o.strokeOpacity}|${o.strokeStyle}|${o.zIndex}|${o.showDir}`;

const hy = Math.hypot;
const near = (ax: number, ay: number, bx: number, by: number) => hy(ax - bx, ay - by) < 0.01;
const pxX = (p: AMapPixel) => p.getX?.() ?? p.x;
const pxY = (p: AMapPixel) => p.getY?.() ?? p.y;

function decimate(edges: Edge[]): Edge[] {
  const out: Edge[] = [];
  let c: Edge | undefined;
  for (const e of edges) {
    if (c && near(e[0], e[1], c[2], c[3]) && e[6] === c[6] && hy(c[2] - c[0], c[3] - c[1]) < 1.25) {
      c[2] = e[2];
      c[3] = e[3];
      c[5] = e[5];
    } else {
      if (c) out.push(c);
      c = [...e];
    }
  }
  if (c) out.push(c);
  return out;
}

function drawEdges(c: CanvasRenderingContext2D, edges: Edge[], w: number, dk: boolean, solid?: string): void {
  c.lineWidth = w;
  if (solid) {
    c.strokeStyle = solid;
    c.beginPath();
    let lx = NaN, ly = NaN;
    for (const [x0, y0, x1, y1] of edges) {
      if (!near(x0, y0, lx, ly)) c.moveTo(x0, y0);
      c.lineTo(x1, y1);
      lx = x1;
      ly = y1;
    }
    c.stroke();
    return;
  }
  for (const [x0, y0, x1, y1, t0, t1] of edges) {
    if (near(x0, y0, x1, y1)) continue;
    const g = c.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, sampleTrackGradientColor(t0, dk));
    g.addColorStop(1, sampleTrackGradientColor(t1, dk));
    c.strokeStyle = g;
    c.beginPath();
    c.moveTo(x0, y0);
    c.lineTo(x1, y1);
    c.stroke();
  }
}

function drawChevrons(c: CanvasRenderingContext2D, edges: Edge[]): void {
  let carry = 0, next = CHEV_STEP * 0.5, lx = NaN, ly = NaN;
  c.strokeStyle = "#fff";
  c.lineWidth = 1.65;
  c.lineCap = c.lineJoin = "round";
  for (const [x0, y0, x1, y1, , , sim] of edges) {
    if (!near(x0, y0, lx, ly)) {
      carry = 0;
      next = CHEV_STEP * 0.5;
    }
    const dx = x1 - x0, dy = y1 - y0, len = hy(dx, dy);
    if (len >= 1) {
      const a = Math.atan2(dy, dx);
      c.globalAlpha = sim ? 0.68 : 0.9;
      for (; carry + len >= next; next += CHEV_STEP) {
        const f = (next - carry) / len, px = x0 + dx * f, py = y0 + dy * f;
        c.beginPath();
        c.moveTo(px + Math.cos(a + 2.4) * CHEV_ARM, py + Math.sin(a + 2.4) * CHEV_ARM);
        c.lineTo(px, py);
        c.lineTo(px + Math.cos(a - 2.4) * CHEV_ARM, py + Math.sin(a - 2.4) * CHEV_ARM);
        c.stroke();
      }
      carry += len;
    }
    lx = x1;
    ly = y1;
  }
  c.globalAlpha = 1;
}

/** Controls history trajectory ribbons, leg-bounds polylines, and playback markers on AMap. */
export class AmapTrackLayer {
  private _pl: AMapPolyline[] = [];
  private _sg: string[] = [];
  private _lg: Array<number | undefined> = [];
  private _ac: AMapMarker[] = [];
  private _ap: Array<{ el: HTMLElement; lng: number; lat: number; primary: boolean; occ: boolean }> = [];
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;
  private _cl: AMapCustomLayer | null = null;
  private _cv: HTMLCanvasElement | null = null;
  private _sc: HTMLCanvasElement | null = null;
  private _rb: TrackRibbonState | null = null;
  private _as: PlaybackSample | null = null;
  private _dk = true;
  private _dr = false;
  private _rq = false;
  private _pbOn = false;

  private _syncAnchors(): void {
    for (const dot of this._ap) {
      if (dot.occ && !this._pbOn && !this._as) {
        dot.el.style.opacity = "0";
        dot.el.style.pointerEvents = "none";
        dot.el.setAttribute("data-anchor-occluded", "true");
      } else if (this._pbOn) {
        dot.el.style.opacity = dot.primary ? "0.38" : "0.26";
        dot.el.style.pointerEvents = "none";
        dot.el.removeAttribute("data-anchor-occluded");
      } else {
        dot.el.style.opacity = dot.primary ? "1" : "0.78";
        dot.el.style.pointerEvents = "auto";
        dot.el.removeAttribute("data-anchor-occluded");
      }
    }
  }

  setPlaybackActive(playing: boolean): void {
    this._pbOn = playing;
    if (this._cv) {
      this._cv.style.zIndex = playing ? "135" : "";
      this._cl?.setzIndex?.(playing ? 135 : 65);
    }
    this._syncAnchors();
  }

  private _syncDotVis(): void {
    if (!this._el) return;
    const s = this._el.style;
    if (this._cl) {
      s.background = "transparent";
      s.borderColor = "transparent";
      s.boxShadow = "none";
    } else {
      s.background = "#03a9f4";
      s.borderColor = this._dk ? "#f8fafc" : "#fff";
      s.boxShadow = "0 0 0 4px rgba(3,169,244,.28),0 2px 8px rgba(0,0,0,.38)";
    }
  }

  private _rmCl(map: AMapMap | null): void {
    const { _cl: cl, _cv: cv } = this;
    this._cl = this._cv = this._rb = null;
    this._dr = false;
    if (cl) {
      try {
        map?.remove(cl);
      } catch {}
      try {
        cl.setMap?.(null);
      } catch {}
    }
    cv?.remove();
  }

  private _sched(): void {
    this._dr = true;
    if (this._rq) return;
    this._rq = true;
    queueMicrotask(() => {
      this._rq = false;
      if (this._dr && this._cl && this._mp) this._draw();
    });
  }

  private _draw(): void {
    this._dr = false;
    const { _cv: cv, _mp: map, _rb: rb } = this;
    const ctx = cv?.getContext("2d");
    if (!cv || !map || !rb || !ctx) return;

    const sz = map.getSize?.();
    let w = sz ? (sz.getWidth?.() ?? sz.width) : 0;
    let h = sz ? (sz.getHeight?.() ?? sz.height) : 0;
    if (w <= 1 || h <= 1) {
      const r = cv.parentElement?.getBoundingClientRect();
      w = r?.width || 1;
      h = r?.height || 1;
    }
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const dpr = Math.min(2, (typeof window < "u" ? window.devicePixelRatio : 1) || 1);
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph || !cv.style.width) {
      cv.width = pw;
      cv.height = ph;
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    }
    const sc = this._sc ?? (this._sc = document.createElement("canvas"));
    if (sc.width !== pw || sc.height !== ph) {
      sc.width = pw;
      sc.height = ph;
    }
    const sCtx = sc.getContext("2d");
    if (!sCtx) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pw, ph);

    const hasCtn = typeof map.lngLatToContainer === "function";
    const z = hasCtn ? 0 : map.getZoom();
    const cPx = hasCtn ? null : map.lngLatToPixel(map.getCenter(), z);
    const cX = cPx ? pxX(cPx) : 0, cY = cPx ? pxY(cPx) : 0;
    const proj = (lng: number, lat: number): [number, number] => {
      if (hasCtn) {
        const p = map.lngLatToContainer!([lng, lat]);
        return [pxX(p), pxY(p)];
      }
      const p = map.lngLatToPixel([lng, lat], z);
      return [w * 0.5 + pxX(p) - cX, h * 0.5 + pxY(p) - cY];
    };
    const projExact = (lng: number, lat: number): [number, number] => {
      const lng6 = Math.round(lng * 1e6) / 1e6;
      const lat6 = Math.round(lat * 1e6) / 1e6;
      const [x0, y0] = proj(lng6, lat6);
      if (lng === lng6 && lat === lat6) return [x0, y0];
      const [xLng, yLng] = proj(lng6 + 1e-4, lat6);
      const [xLat, yLat] = proj(lng6, lat6 + 1e-4);
      const dl = lng - lng6;
      const da = lat - lat6;
      return [
        x0 + ((xLng - x0) * dl + (xLat - x0) * da) * 1e4,
        y0 + ((yLng - y0) * dl + (yLat - y0) * da) * 1e4,
      ];
    };

    // Draw each layer at full opacity on the scratch canvas to prevent joint beads.
    const comp = (a: number, fn: (c: CanvasRenderingContext2D) => void) => {
      sCtx.setTransform(1, 0, 0, 1, 0, 0);
      sCtx.clearRect(0, 0, pw, ph);
      sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sCtx.globalAlpha = 1;
      sCtx.lineCap = sCtx.lineJoin = "round";
      fn(sCtx);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = a;
      ctx.drawImage(sc, 0, 0);
      ctx.globalAlpha = 1;
    };

    const legs: HistoryTripLeg[] = rb.legs.length
      ? rb.legs
      : (rb.points?.length ?? 0) >= 2
        ? [{ index: 0, startMs: rb.points![0]!.timestampMs, endMs: rb.points!.at(-1)!.timestampMs, distanceMeters: 0, points: rb.points! }]
        : [];
    if (!legs.length) return;

    const activeTs = this._as?.timestampMs ?? rb.activeTimestampMs ?? null;
    const { primaryIdx, dimOthers } = resolvePrimaryLegIndex(legs, rb.focusedLegIndex, activeTs);
    const dk = rb.isDark;

    if (legs.length > 1) {
      comp(dimOthers ? 0.16 : 0.42, (c) => {
        c.strokeStyle = dk ? "#475569" : "#94a3b8";
        c.lineWidth = 3.4;
        for (let li = 0; li < legs.length; li += 1) {
          const pts = legs[li]!.points;
          if (li === primaryIdx || pts.length < 2) continue;
          c.beginPath();
          let [lx, ly] = proj(pts[0]!.gcjLng, pts[0]!.gcjLat);
          c.moveTo(lx, ly);
          for (let i = 1; i < pts.length; i += 1) {
            const [x, y] = proj(pts[i]!.gcjLng, pts[i]!.gcjLat);
            if (i === pts.length - 1 || hy(x - lx, y - ly) >= 1.25) {
              c.lineTo(x, y);
              lx = x;
              ly = y;
            }
          }
          c.stroke();
        }
      });
    }

    const primary = legs[primaryIdx]!;
    const pts = primary.points;
    const puck = this._as ? projExact(this._as.gcjLng, this._as.gcjLat) : null;
    const drawPuck = () => {
      if (!puck) return;
      const [sx, sy] = puck;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "rgba(3,169,244,.28)";
      ctx.beginPath();
      ctx.arc(sx, sy, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = dk ? "#f8fafc" : "#fff";
      ctx.shadowColor = "rgba(0,0,0,.38)";
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = "#03a9f4";
      ctx.beginPath();
      ctx.arc(sx, sy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };
    if (pts.length < 2) {
      drawPuck();
      return;
    }

    const normT = computeNormT(pts);
    const scPts = pts.map((p) => proj(p.gcjLng, p.gcjLat));
    const gaps = findBlackoutGaps(primary.anchors ?? pts).filter(([g0, g1]) => {
      const sp = pts.filter((p) => p.timestampMs >= g0 && p.timestampMs <= g1);
      return !(sp.length > 2 && sp.some((p) => p.confidence !== "gap"));
    });

    const travR: Edge[] = [], upR: Edge[] = [];
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!, b = pts[i + 1]!;
      const [x0, y0] = scPts[i]!, [x1, y1] = scPts[i + 1]!;
      const t0 = normT[i]!, t1 = normT[i + 1]!;
      const mid = (a.timestampMs + b.timestampMs) * 0.5;
      const sim = gaps.some(([g0, g1]) => a.timestampMs < g1 && b.timestampMs > g0 && ((mid >= g0 && mid <= g1) || (g0 >= a.timestampMs && g1 <= b.timestampMs)))
        || (a.confidence ?? b.confidence) === "inferred";
      if (activeTs === null || b.timestampMs <= activeTs) travR.push([x0, y0, x1, y1, t0, t1, sim]);
      else if (a.timestampMs >= activeTs) upR.push([x0, y0, x1, y1, t0, t1, sim]);
      else {
        const dx = x1 - x0, dy = y1 - y0, lenSq = dx * dx + dy * dy;
        const f = puck && lenSq > 1e-6
          ? Math.max(0, Math.min(1, ((puck[0] - x0) * dx + (puck[1] - y0) * dy) / lenSq))
          : (activeTs - a.timestampMs) / Math.max(1, b.timestampMs - a.timestampMs);
        const xm = x0 + dx * f, ym = y0 + dy * f, tm = t0 + (t1 - t0) * f;
        travR.push([x0, y0, xm, ym, t0, tm, sim]);
        upR.push([xm, ym, x1, y1, tm, t1, sim]);
      }
    }

    const trav = decimate(travR), up = decimate(upR);
    if (up.length) comp(0.24, (c) => drawEdges(c, up, 3.6, dk));
    const simE = trav.filter((e) => e[6]), verE = trav.filter((e) => !e[6]);
    if (simE.length) {
      comp(0.22, (c) => drawEdges(c, simE, 11, dk));
      comp(0.58, (c) => drawEdges(c, simE, 4.2, dk));
    }
    if (verE.length) {
      comp(dk ? 0.84 : 0.92, (c) => drawEdges(c, verE, 8, dk, dk ? "#0b1120" : "#fff"));
      comp(0.96, (c) => drawEdges(c, verE, 5.2, dk));
    }
    if (trav.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawChevrons(ctx, trav);
    }
    drawPuck();
  }

  setTrack(
    amap: AMapNamespace | null,
    map: AMapMap | null,
    segments: TrackSegment[],
    anchors?: TrackAnchorInput[],
    isDark = true,
    onAnchorClick?: (point: HistoryTrackPoint) => void,
    ribbon?: TrackRibbonState,
  ): void {
    if (this._mp && this._mp !== map) this.clear(this._mp);
    const target = map ?? this._mp;
    this._rmCl(target);
    rmOverlay(target, this._pl);
    rmOverlay(target, this._ac);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    this._ap = [];
    this._dk = isDark;
    const useCanvas = Boolean(
      amap
      && map
      && typeof amap.CustomLayer === "function"
      && ribbon
      && (ribbon.legs.length > 0 || (ribbon.points?.length ?? 0) >= 2),
    );
    if (!amap || !map || !segments.length || (!useCanvas && typeof amap.Polyline !== "function")) {
      this._syncDotVis();
      return;
    }
    this._mp = map;
    if (useCanvas && ribbon) {
      this._rb = ribbon;
      if (typeof amap.Polyline === "function") {
        const legList = ribbon.legs.length > 0
          ? ribbon.legs.map((l) => ({ index: l.index, points: l.points }))
          : [{ index: 0, points: ribbon.points! }];
        for (const leg of legList) {
          if (leg.points.length < 2) continue;
          this._pl.push(
            new amap.Polyline({
              path: leg.points.map((p) => [p.gcjLng, p.gcjLat]),
              strokeOpacity: 0,
              strokeWeight: 1,
              isOutline: false,
              showDir: false,
              clickable: false,
              bubble: true,
              zIndex: 1,
              extData: "track:leg-bounds",
            }),
          );
          this._lg.push(leg.index);
        }
        if (this._pl.length) map.add(this._pl);
      }
      const zIndex = this._pbOn ? 135 : 65;
      const cv = document.createElement("canvas");
      cv.setAttribute("data-track-canvas", "true");
      const cl = new amap.CustomLayer!(cv, { zIndex, zooms: [2, 22], alwaysRender: true });
      if (this._pbOn) {
        cv.style.zIndex = "135";
      }
      cl.render = () => this._draw();
      this._cv = cv;
      this._cl = cl;
      map.add(cl);
      this._draw();
    } else if (typeof amap.Polyline === "function") {
      for (const s of segments) {
        if (s.path.length >= 2) {
          const opts = segOpts(s);
          this._pl.push(new amap.Polyline({ path: s.path, ...opts, lineJoin: "round", lineCap: "round", extData: "track:segment" }));
          this._lg.push(s.legIndex);
          this._sg.push(optSig(opts));
        }
      }
      if (this._pl.length) map.add(this._pl);
    }
    this._syncDotVis();
    if (typeof amap.Marker === "function" && anchors && anchors.length > 0) {
      for (const { point, primary } of selectAnchorDots(anchors)) {
        const content = buildAnchorDot(point, primary, isDark);
        let fireAt = -Infinity;
        const fire = onAnchorClick
          ? () => {
              const now = Date.now();
              if (now - fireAt < 50) {
                return;
              }
              fireAt = now;
              onAnchorClick(point);
            }
          : null;
        if (fire) {
          content.addEventListener("click", (ev) => {
            ev.stopPropagation();
            fire();
          });
        }
        const marker = new amap.Marker({
          position: [point.gcjLng, point.gcjLat],
          content,
          anchor: "center",
          zIndex: primary ? 92 : 86,
          extData: "track:anchor",
          clickable: Boolean(fire),
          title: content.title,
        });
        if (fire) {
          marker.on?.("click", fire);
        }
        this._ac.push(marker);
        this._ap.push({ el: content, lng: point.gcjLng, lat: point.gcjLat, primary, occ: false });
      }
      if (this._ac.length) map.add(this._ac);
      if (this._ap.length) this._syncAnchors();
    }
  }

  syncZoneClearance(map: AMapMap | null, zoneCenters: ReadonlyArray<[number, number]>): void {
    if (!map || this._ap.length === 0) return;
    const hasCtn = typeof map.lngLatToContainer === "function";
    const hasPx = typeof map.lngLatToPixel === "function";
    if (!hasCtn && !hasPx) {
      this._syncAnchors();
      return;
    }
    const z = hasCtn ? 0 : map.getZoom();
    const proj = (lng: number, lat: number): { x: number; y: number } => {
      const p = hasCtn ? map.lngLatToContainer!([lng, lat]) : map.lngLatToPixel([lng, lat], z);
      return { x: pxX(p), y: pxY(p) };
    };
    const zPts = zoneCenters.map(([lng, lat]) => proj(lng, lat));
    for (const dot of this._ap) {
      const dPt = proj(dot.lng, dot.lat);
      dot.occ = zPts.some((zp) => hy(dPt.x - zp.x, dPt.y - zp.y) < 22);
    }
    this._syncAnchors();
  }

  updateSegmentStyles(segments: TrackSegment[], ribbon?: TrackRibbonState): void {
    if (this._cl) {
      if (ribbon) this._rb = ribbon;
      this._sched();
      return;
    }
    if (this._pl.length !== segments.length) {
      return;
    }
    segments.forEach((s, i) => {
      const opts = segOpts(s);
      const sig = optSig(opts);
      if (this._sg[i] !== sig) {
        this._sg[i] = sig;
        this._pl[i]?.setOptions?.(opts);
      }
    });
  }

  getPolylinesForLeg(legIndex: number): AMapPolyline[] {
    return this._pl.filter((_, i) => this._lg[i] === legIndex);
  }

  setPlaybackSample(amap: AMapNamespace | null, map: AMapMap | null, sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    if (this._mp && map && this._mp !== map) this.clear(this._mp);
    const prevTs = this._as?.timestampMs ?? null;
    const prevLng = this._as?.gcjLng ?? null;
    const prevLat = this._as?.gcjLat ?? null;
    const hadSample = this._as !== null;
    this._as = sample;
    if (hadSample !== (sample !== null)) this._syncAnchors();
    if (options?.isDark !== undefined) this._dk = options.isDark;
    if (!sample) {
      rmOverlay(map ?? this._mp, this._mk);
      this._mk = this._el = null;
      if (this._cl && prevTs !== null) this._sched();
      return;
    }
    if (!amap || !map) return;
    this._mp = map;
    if (this._cl && (prevTs !== sample.timestampMs || prevLng !== sample.gcjLng || prevLat !== sample.gcjLat)) this._sched();
    if (this._mk) {
      this._mk.setPosition([sample.gcjLng, sample.gcjLat]);
      if (this._el && options?.label) this._el.title = options.label;
      this._syncDotVis();
      return;
    }
    const content = buildDot({ ...options, isDark: this._dk });
    map.add((this._mk = new amap.Marker({ position: [sample.gcjLng, sample.gcjLat], content, anchor: "center", zIndex: 180, extData: "track:playback", clickable: false, title: options?.label })));
    this._el = content;
    this._syncDotVis();
  }

  clear(map: AMapMap | null): void {
    const t = map ?? this._mp;
    this._rmCl(t);
    rmOverlay(t, this._pl);
    rmOverlay(t, this._ac);
    rmOverlay(t, this._mk);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    this._ap = [];
    this._sc = null;
    this._as = null;
    this._pbOn = false;
    this._mk = this._el = this._mp = null;
  }
}
