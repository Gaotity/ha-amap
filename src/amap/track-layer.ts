import type { HistoryTrackPoint, PlaybackSample, TrackSegment } from "../data/history";
import { ptDist } from "../geo/spline";
import type { AMapMap, AMapMarker, AMapNamespace, AMapPolyline } from "../types/amap";

const MAX_ANCHOR_DOTS = 28;
const ANCHOR_MIN_SPACING_M = 220;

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
  el.style.cssText = `width:16px;height:16px;border-radius:50%;background:#03a9f4;border:3px solid ${options?.isDark === false ? "#fff" : "#f8fafc"};box-shadow:0 0 0 4px rgba(3,169,244,.28),0 2px 8px rgba(0,0,0,.38);box-sizing:border-box;pointer-events:none`;
  return el;
}

function buildAnchorDot(isDark: boolean): HTMLElement {
  const el = document.createElement("div");
  el.className = "ha-amap-track-anchor";
  el.setAttribute("data-track-anchor", "true");
  const style = isDark
    ? "background:#0f172a;border:2px solid #7dd3fc;box-shadow:0 1px 4px rgba(0,0,0,.6)"
    : "background:#ffffff;border:2px solid #0284c7";
  el.style.cssText = `width:7px;height:7px;border-radius:50%;${style};box-sizing:border-box;pointer-events:none`;
  return el;
}

function selectAnchorDots(anchors: HistoryTrackPoint[]): HistoryTrackPoint[] {
  if (anchors.length <= 1) {
    return anchors.slice();
  }
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  const deduped: HistoryTrackPoint[] = [first];
  for (let i = 1; i < anchors.length - 1; i += 1) {
    const pt = anchors[i]!;
    if (ptDist(pt, deduped[deduped.length - 1]!) >= ANCHOR_MIN_SPACING_M && ptDist(pt, last) >= ANCHOR_MIN_SPACING_M) {
      deduped.push(pt);
    }
  }
  deduped.push(last);
  if (deduped.length <= MAX_ANCHOR_DOTS) {
    return deduped;
  }
  const capped: HistoryTrackPoint[] = [deduped[0]!];
  const innerCount = MAX_ANCHOR_DOTS - 2;
  for (let k = 1; k <= innerCount; k += 1) {
    capped.push(deduped[Math.round((k * (deduped.length - 1)) / (MAX_ANCHOR_DOTS - 1))]!);
  }
  capped.push(deduped[deduped.length - 1]!);
  return capped;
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

/** Controls history trajectory polylines and the playback marker on AMap. */
export class AmapTrackLayer {
  private _pl: AMapPolyline[] = [];
  private _lg: Array<number | undefined> = [];
  private _ac: AMapMarker[] = [];
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;

  setTrack(
    amap: AMapNamespace | null,
    map: AMapMap | null,
    segments: TrackSegment[],
    anchors?: HistoryTrackPoint[],
    isDark = true,
  ): void {
    if (this._mp && this._mp !== map) this.clear(this._mp);
    rmOverlay(map ?? this._mp, this._pl);
    rmOverlay(map ?? this._mp, this._ac);
    this._pl = [];
    this._lg = [];
    this._ac = [];
    if (!amap || !map || typeof amap.Polyline !== "function" || !segments.length) return;
    this._mp = map;
    for (const s of segments) {
      if (s.path.length >= 2) {
        this._pl.push(new amap.Polyline({ path: s.path, ...segOpts(s), lineJoin: "round", lineCap: "round", extData: "track:segment" }));
        this._lg.push(s.legIndex);
      }
    }
    if (this._pl.length) map.add(this._pl);
    if (typeof amap.Marker === "function" && anchors && anchors.length > 0) {
      for (const anchor of selectAnchorDots(anchors)) {
        this._ac.push(
          new amap.Marker({
            position: [anchor.gcjLng, anchor.gcjLat],
            content: buildAnchorDot(isDark),
            anchor: "center",
            zIndex: 78,
            extData: "track:anchor",
            clickable: false,
          }),
        );
      }
      if (this._ac.length) map.add(this._ac);
    }
  }

  updateSegmentStyles(segments: TrackSegment[]): void {
    if (this._pl.length === segments.length) {
      segments.forEach((s, i) => this._pl[i]?.setOptions?.(segOpts(s)));
    }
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
    this._lg = [];
    this._ac = [];
    this._mk = this._el = this._mp = null;
  }
}
