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

/** Controls history trajectory polylines and the playback marker on AMap. */
export class AmapTrackLayer {
  private _pl: AMapPolyline[] = [];
  private _mk: AMapMarker | null = null;
  private _el: HTMLElement | null = null;
  private _mp: AMapMap | null = null;

  private _rmP(map: AMapMap | null): void {
    if (map && this._pl.length > 0) {
      try {
        map.remove(this._pl);
      } catch {
        // Ignore removal errors when the map instance is inactive.
      }
    }
    this._pl = [];
  }

  private _rmM(map: AMapMap | null): void {
    if (map && this._mk) {
      try {
        map.remove(this._mk);
      } catch {
        // Ignore removal errors when the map instance is inactive.
      }
    }
    this._mk = null;
    this._el = null;
  }

  setTrack(amap: AMapNamespace | null, map: AMapMap | null, segments: TrackSegment[]): void {
    if (this._mp && this._mp !== map) {
      this.clear(this._mp);
    }
    this._rmP(map ?? this._mp);
    if (!amap || !map || typeof amap.Polyline !== "function" || segments.length === 0) {
      return;
    }
    this._mp = map;
    const list: AMapPolyline[] = [];
    for (const s of segments) {
      if (s.path.length >= 2) {
        list.push(
          new amap.Polyline({
            path: s.path,
            strokeColor: s.strokeColor,
            strokeWeight: 7,
            strokeOpacity: 0.92,
            lineJoin: "round",
            lineCap: "round",
            showDir: true,
            zIndex: 45 + s.index,
            extData: "track:segment",
          }),
        );
      }
    }
    if (list.length > 0) {
      map.add(list);
      this._pl = list;
    }
  }

  setPlaybackSample(amap: AMapNamespace | null, map: AMapMap | null, sample: PlaybackSample | null, options?: PlaybackMarkerOptions): void {
    if (this._mp && map && this._mp !== map) {
      this.clear(this._mp);
    }
    if (!sample) {
      this._rmM(map ?? this._mp);
      return;
    }
    if (!amap || !map) {
      return;
    }
    this._mp = map;
    if (this._mk) {
      this._mk.setPosition([sample.gcjLng, sample.gcjLat]);
      if (this._el && options?.label) {
        this._el.title = options.label;
      }
      return;
    }
    const content = buildDot(options);
    const marker = new amap.Marker({
      position: [sample.gcjLng, sample.gcjLat],
      content,
      anchor: "center",
      zIndex: 180,
      extData: "track:playback",
      clickable: false,
      title: options?.label,
    });
    map.add(marker);
    this._mk = marker;
    this._el = content;
  }

  clear(map: AMapMap | null): void {
    const target = map ?? this._mp;
    this._rmP(target);
    this._rmM(target);
    this._mp = null;
  }
}
