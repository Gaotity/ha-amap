import type { PlaybackSample, TrackSegment } from "../data/history";
import type { AMapMap, AMapMarker, AMapNamespace, AMapPolyline } from "../types/amap";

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

function segOpts(s: TrackSegment) {
  return {
    strokeColor: s.strokeColor,
    strokeWeight: s.strokeWeight ?? 5,
    strokeOpacity: s.strokeOpacity ?? 0.86,
    strokeStyle: s.strokeStyle ?? "solid",
    isOutline: s.isOutline ?? true,
    outlineColor: s.outlineColor ?? "#0b1120",
    borderWeight: s.borderWeight ?? 1.5,
    showDir: s.showDir ?? true,
    zIndex: s.zIndex ?? (55 + s.index),
  };
}

function rmOverlay(map: AMapMap | null, target: AMapPolyline[] | AMapMarker | null): void {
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
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;

  setTrack(amap: AMapNamespace | null, map: AMapMap | null, segments: TrackSegment[]): void {
    if (this._mp && this._mp !== map) this.clear(this._mp);
    rmOverlay(map ?? this._mp, this._pl);
    this._pl = [];
    this._lg = [];
    if (!amap || !map || typeof amap.Polyline !== "function" || !segments.length) return;
    this._mp = map;
    for (const s of segments) {
      if (s.path.length >= 2) {
        this._pl.push(new amap.Polyline({ path: s.path, ...segOpts(s), lineJoin: "round", lineCap: "round", extData: "track:segment" }));
        this._lg.push(s.legIndex);
      }
    }
    if (this._pl.length) map.add(this._pl);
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
    rmOverlay(t, this._mk);
    this._pl = [];
    this._lg = [];
    this._mk = this._el = this._mp = null;
  }
}
