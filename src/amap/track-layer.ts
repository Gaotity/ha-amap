import type { HistoryTrackPoint, PlaybackSample, TrackSegment } from "../data/history";
import { ptDist } from "../geo/spline";
import type { AMapMap, AMapMarker, AMapNamespace, AMapPolyline } from "../types/amap";

const MAX_ANCHOR_DOTS = 64;
const PRIMARY_ANCHOR_SPACING_M = 40;
const SECONDARY_ANCHOR_SPACING_M = 75;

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

/** Controls history trajectory polylines and the playback marker on AMap. */
export class AmapTrackLayer {
  private _pl: AMapPolyline[] = [];
  private _sg: string[] = [];
  private _lg: Array<number | undefined> = [];
  private _ac: AMapMarker[] = [];
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;

  setTrack(
    amap: AMapNamespace | null,
    map: AMapMap | null,
    segments: TrackSegment[],
    anchors?: TrackAnchorInput[],
    isDark = true,
    onAnchorClick?: (point: HistoryTrackPoint) => void,
  ): void {
    if (this._mp && this._mp !== map) this.clear(this._mp);
    rmOverlay(map ?? this._mp, this._pl);
    rmOverlay(map ?? this._mp, this._ac);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    if (!amap || !map || typeof amap.Polyline !== "function" || !segments.length) return;
    this._mp = map;
    for (const s of segments) {
      if (s.path.length >= 2) {
        const opts = segOpts(s);
        this._pl.push(new amap.Polyline({ path: s.path, ...opts, lineJoin: "round", lineCap: "round", extData: "track:segment" }));
        this._lg.push(s.legIndex);
        this._sg.push(optSig(opts));
      }
    }
    if (this._pl.length) map.add(this._pl);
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
      }
      if (this._ac.length) map.add(this._ac);
    }
  }

  updateSegmentStyles(segments: TrackSegment[]): void {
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
    if (!sample) {
      rmOverlay(map ?? this._mp, this._mk);
      this._mk = this._el = null;
      return;
    }
    if (!amap || !map) return;
    this._mp = map;
    if (this._mk) {
      this._mk.setPosition([sample.gcjLng, sample.gcjLat]);
      if (this._el && options?.label) this._el.title = options.label;
      return;
    }
    const content = buildDot(options);
    map.add((this._mk = new amap.Marker({ position: [sample.gcjLng, sample.gcjLat], content, anchor: "center", zIndex: 180, extData: "track:playback", clickable: false, title: options?.label })));
    this._el = content;
  }

  clear(map: AMapMap | null): void {
    const t = map ?? this._mp;
    rmOverlay(t, this._pl);
    rmOverlay(t, this._ac);
    rmOverlay(t, this._mk);
    this._pl = [];
    this._sg = [];
    this._lg = [];
    this._ac = [];
    this._mk = this._el = this._mp = null;
  }
}
