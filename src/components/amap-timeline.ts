import { clamp } from "es-toolkit";
import { LitElement, css, html, nothing } from "lit";
import {
  buildPlaybackSchedule,
  formatDurationZh,
  formatTimeHm,
  interpolateTrackAtProgress,
  interpolateTrackAtTime,
  progressForTimestamp,
  type HistoryTrackPoint,
  type PlaybackSample,
  type PlaybackSchedule,
  type TrackConfidenceSummary,
  type ZoneActivityItem,
} from "../data/history";
import {
  buildPlaybackZoomProfile,
  samplePlaybackTargetZoom,
  type PlaybackZoomProfile,
} from "../geo/camera-math";
import { haversineDistanceMeters } from "../geo/coord-transform";
import { renderCardIcon } from "../icons";

const HOURS = [6, 12, 24, 48] as const;
const SPEED_TICKS = [0.25, 0.5, 1, 2, 4, 8] as const;
const MIN_SPEED = 0.1;
const MAX_SPEED = 16;
const SLIDER_MIN_SPEED = 0.25;
const SLIDER_OCTAVES = 5;
const basePlaybackMs = (totalDistM: number) => Math.min(36_000, Math.max(12_000, 12_000 + Math.max(0, totalDistM - 2_000) * 0.6));
const MAX_DT = 100;
const STEPS = 1000;

function clampSpeed(v: number): number {
  if (!Number.isFinite(v)) {
    return 1;
  }
  return Math.round(clamp(v, MIN_SPEED, MAX_SPEED) * 100) / 100;
}

function sliderToSpeed(raw: number): number {
  const u = clamp(Number.isFinite(raw) ? raw / STEPS : 0.4, 0, 1);
  const s = SLIDER_MIN_SPEED * Math.pow(2, SLIDER_OCTAVES * u);
  const step = s < 2 ? 0.05 : 0.1;
  return clampSpeed(Math.round(s / step) * step);
}

function speedToSlider(spd: number): number {
  return Math.round(clamp(Math.log2(clamp(spd, SLIDER_MIN_SPEED, 8) / SLIDER_MIN_SPEED) / SLIDER_OCTAVES, 0, 1) * STEPS);
}

function stepSpeed(spd: number, dir: -1 | 1): number {
  const cur = clampSpeed(spd);
  const step = cur < 1 || (cur === 1 && dir === -1)
    ? 0.05
    : cur < 3 || (cur === 3 && dir === -1)
      ? 0.1
      : cur < 8
        ? 0.25
        : 0.5;
  return clampSpeed(cur + dir * step);
}

function formatSpeed(spd: number): string {
  return Number(spd.toFixed(2)).toString();
}

export interface HistoryHoursChangeDetail {
  hours: number;
}

export interface TimelineSampleDetail {
  sample: PlaybackSample | null;
  lookAhead?: [number, number] | null;
  frameDtMs?: number;
  targetZoom?: number;
  trackSwapped?: boolean;
}

export interface TimelinePlayStateDetail {
  playing: boolean;
  sample: PlaybackSample | null;
  targetZoom?: number;
}

export interface TimelineFocusPointDetail {
  gcjLng: number;
  gcjLat: number;
  item: ZoneActivityItem;
}

function sampleLabel(s: PlaybackSample): string {
  if (s.zoneLabel) {
    return s.zoneLabel;
  }
  if (s.state === "not_home") {
    return "离家";
  }
  if (s.state === "home") {
    return "家";
  }
  if (s.state === "unavailable") {
    return "不可用";
  }
  return s.state && s.state !== "unknown" ? s.state : "未知";
}

export class AmapTimeline extends LitElement {
  static properties = {
    entityId: { type: String },
    hoursToShow: { type: Number },
    loading: { type: Boolean },
    error: { type: String },
    points: { type: Array },
    zoneActivity: { type: Array },
    isZone: { type: Boolean },
    darkMode: { type: Boolean },
    roadSnapAvailable: { type: Boolean },
    roadSnapLoading: { type: Boolean },
    trackConfidence: { type: Object },
    focusedActivityKey: { type: String },
    followActive: { type: Boolean },
    followPaused: { type: Boolean },
    seekRequest: { type: Object },
    reportedPointCount: { type: Number },
    legCount: { type: Number },
    _pl: { state: true },
    _spd: { state: true },
    _pr: { state: true },
    _se: { state: true },
  };

  static styles = css`:host{display:flex;flex-direction:column;min-height:0;font-family:inherit;color-scheme:dark;--f:var(--primary-text-color,#e1e1e1);--s:var(--secondary-text-color,#9ca3af);--b:var(--divider-color,rgba(255,255,255,.1));--g:var(--secondary-background-color,rgba(255,255,255,.04));--n:rgba(127,127,127,.14);--a:var(--primary-color,#03a9f4);--tr:rgba(0,0,0,.26);--tk:rgba(148,163,184,.28);--af:#38bdf8;--pm:var(--card-background-color,#232631)}:host([data-theme=light]){color-scheme:light;--f:var(--primary-text-color,#212121);--s:var(--secondary-text-color,#6b7280);--b:var(--divider-color,rgba(0,0,0,.1));--g:var(--secondary-background-color,#f3f4f6);--tr:rgba(0,0,0,.06);--tk:rgba(15,23,42,.14);--af:#0284c7;--pm:#fff}.card{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column;gap:12px;padding:14px 16px;border-radius:14px;background:var(--g);color:var(--f)}.h,.c{display:flex;align-items:center}.h,.c,.spb,.sb,.cf{flex:0 0 auto}.h{justify-content:space-between;gap:8px}.c{gap:10px}.t{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;white-space:nowrap;flex-shrink:0}.seg{display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:3px;border-radius:9px;background:var(--tr)}.hb{height:26px;min-width:40px;padding:0 9px;border:0;border-radius:7px;background:transparent;color:var(--s);font-size:11.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background-color .14s ease,color .14s ease}.hb.on{background:var(--a);color:#fff;box-shadow:0 1px 3px #0004}.ab{border:0;border-radius:10px;background:var(--n);color:inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;width:34px;height:34px;flex:0 0 auto;font-size:12px;font-weight:700;transition:background-color .12s ease,color .12s ease}.ab:hover:not(:disabled){background:#03a9f424;color:var(--af)}.ab.on{background:#03a9f42e;color:var(--a)}.ab:disabled{opacity:.4;cursor:default}.sl{-webkit-appearance:none;appearance:none;flex:1 1 auto;min-width:0;height:6px;margin:0;border-radius:999px;background:linear-gradient(90deg,var(--a) var(--p,0%),var(--tr) var(--p,0%));outline:none;touch-action:none;cursor:pointer}.sl:disabled{opacity:.45;cursor:default}.sl::-webkit-slider-runnable-track{height:6px;border-radius:999px;background:transparent}.sl::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:16px;height:16px;margin-top:-5px;border-radius:50%;background:#fff;border:2.5px solid var(--a);box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box;transition:transform .12s ease}.sl:not(:disabled):hover::-webkit-slider-thumb{transform:scale(1.08)}.sl::-moz-range-track{height:6px;border-radius:999px;background:transparent}.sl::-moz-range-progress{height:6px;border-radius:999px;background:var(--a)}.sl::-moz-range-thumb{width:16px;height:16px;border-radius:50%;background:#fff;border:2.5px solid var(--a);box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box}.sb{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;min-height:28px}.st{flex:1 1 120px;min-width:0;font-size:12px;color:var(--s);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.st.er{color:#ef4444}.tgs{display:inline-flex;align-items:center;gap:6px;margin-inline-start:auto;flex:0 0 auto}.tg{height:28px;padding:0 12px;border-radius:999px;border:1px solid var(--b);background:transparent;color:var(--s);font-size:11.5px;font-weight:600;display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease}.tg:hover{background:var(--n)}.tg.on{border-color:#38bdf873;background:#03a9f426;color:var(--af)}.td{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.38;flex:0 0 6px}.tg.on .td{opacity:1;box-shadow:0 0 6px currentColor}.spb{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:11px;background:var(--tr)}.spr{display:flex;align-items:center;gap:8px}.spl{font-size:12px;font-weight:600;color:var(--s);white-space:nowrap;flex:0 0 auto;user-select:none}.spn{width:26px;height:26px;flex:0 0 26px;padding:0;border:0;border-radius:7px;background:var(--n);color:var(--f);font:inherit;font-size:14px;font-weight:700;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .12s ease,color .12s ease}.spn:hover:not(:disabled){background:#03a9f426;color:var(--af)}.spn:disabled{opacity:.38;cursor:default}.spsl{-webkit-appearance:none;appearance:none;flex:1 1 auto;min-width:0;height:4px;margin:0;border-radius:999px;background:linear-gradient(90deg,var(--a) var(--p,40%),var(--tk) var(--p,40%));outline:none;touch-action:none;cursor:pointer}.spsl::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:transparent}.spsl::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5px;border-radius:50%;background:#fff;border:2px solid var(--a);box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box;transition:transform .12s ease}.spsl:hover::-webkit-slider-thumb{transform:scale(1.08)}.spsl::-moz-range-track{height:4px;border-radius:999px;background:transparent}.spsl::-moz-range-progress{height:4px;border-radius:999px;background:var(--a)}.spsl::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid var(--a);box-shadow:0 1px 4px rgba(0,0,0,.32);box-sizing:border-box}.spv{min-width:52px;width:52px;height:26px;flex:0 0 52px;padding:0 6px;border:1px solid transparent;border-radius:7px;background:var(--n);color:var(--f);font:inherit;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color .12s ease,border-color .12s ease,color .12s ease}.spv:hover{border-color:#38bdf873;color:var(--af)}.spv.on{background:#03a9f426;border-color:#38bdf873;color:var(--af)}.spi{min-width:52px;width:52px;height:26px;flex:0 0 52px;padding:0 6px;border:1px solid var(--a);border-radius:7px;background:var(--pm);color:var(--f);font:inherit;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;text-align:center;box-sizing:border-box;outline:none;-moz-appearance:textfield}.spi::-webkit-outer-spin-button,.spi::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}.spt{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:4px}.spk{min-width:0;height:24px;padding:0 2px;border:0;border-radius:6px;background:rgba(127,127,127,.08);color:var(--s);font:inherit;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease,box-shadow .12s ease}.spk:hover{background:var(--n);color:var(--f)}.spk.on{background:#03a9f426;color:var(--af);box-shadow:inset 0 0 0 1px #38bdf873}.al{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior-y:contain;padding-inline-end:2px;display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--b);padding-top:8px;scrollbar-width:thin;scrollbar-color:rgba(148,163,184,.26) transparent}.al::-webkit-scrollbar{width:4px;height:4px}.al::-webkit-scrollbar-track{background:transparent}.al::-webkit-scrollbar-thumb{background:rgba(148,163,184,.24);border-radius:999px}.al:hover::-webkit-scrollbar-thumb{background:rgba(148,163,184,.42)}.act-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;width:100%;padding:6px 7px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:12px;text-align:start;cursor:pointer}.act-row:hover{background:var(--n)}.act-row.on{background:#03a9f429}.ap{display:inline-flex;align-items:flex-start;gap:6px;min-width:0;flex:1 1 auto}.dt{width:8px;height:8px;border-radius:50%;flex:0 0 8px;margin-top:4px}.an{font-weight:600;white-space:normal;word-break:break-word;line-height:1.3}.am{font-size:11px;color:var(--s);white-space:nowrap;flex:0 0 auto;line-height:1.3;padding-top:1px}.cf{display:flex;flex-direction:column;gap:8px;padding:11px 13px;border-radius:11px;border:1px solid var(--b);background:var(--tr);font-size:11.5px;line-height:1.4;color:var(--s)}.cfh{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 8px}.cfhl{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}.cftt{color:var(--f);font-size:12.5px;font-weight:600}.cfp{color:var(--af);font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0}.cfb{display:flex;height:4px;border-radius:999px;overflow:hidden;background:var(--tk);gap:1px}.cfb-v{background:var(--a)}.cfb-s{background:rgba(56,189,248,.48)}:host([data-theme=light]) .cfb-s{background:rgba(2,132,199,.42)}.cfn{font-size:11px;line-height:1.4;color:var(--s);opacity:.82}.cfl{display:flex;align-items:center;flex-wrap:wrap;gap:6px 14px}.cft{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}.sw{display:inline-block;flex:0 0 auto}.sw.g{width:16px;height:4px;border-radius:999px;background:linear-gradient(90deg,#38bdf8,#2563eb,#818cf8)}:host([data-theme=light]) .sw.g{background:linear-gradient(90deg,#0ea5e9,#0284c7,#4f46e5)}.sw.s{width:14px;height:3.5px;border-radius:999px;background:var(--af);box-shadow:0 0 0 1px rgba(11,17,32,.85)}:host([data-theme=light]) .sw.s{box-shadow:0 0 0 1px rgba(255,255,255,.95)}.sw.r{width:16px;height:4px;border-radius:999px;background:rgba(56,189,248,.68);box-shadow:0 0 0 2px rgba(56,189,248,.22)}:host([data-theme=light]) .sw.r{background:rgba(2,132,199,.68);box-shadow:0 0 0 2px rgba(2,132,199,.18)}.sw.m{width:14px;height:3px;border-radius:999px;background:#475569;opacity:.85}:host([data-theme=light]) .sw.m{background:#94a3b8}.sw.p{width:8px;height:8px;border-radius:50%;background:#fff;border:2px solid var(--af);box-sizing:border-box}.ct{padding:2px 7px;border-radius:999px;border:1px solid #38bdf866;background:#03a9f41f;color:var(--af);font-size:10.5px;font-weight:600;white-space:nowrap}`;

  entityId: string | null = null;
  hoursToShow = 24;
  loading = false;
  error: string | null = null;
  points: HistoryTrackPoint[] = [];
  zoneActivity: ZoneActivityItem[] = [];
  isZone = false;
  darkMode = true;
  roadSnapAvailable = false;
  roadSnapLoading = false;
  trackConfidence: TrackConfidenceSummary | null = null;
  focusedActivityKey: string | null = null;
  followActive = true;
  followPaused = false;
  seekRequest: { seq: number; timestampMs: number } | null = null;
  reportedPointCount = 0;
  legCount = 1;

  private _pl = false;
  private _spd = 1;
  private _pr = 0;
  private _se = false;
  private _sch: PlaybackSchedule | null = null;
  private _zp: PlaybackZoomProfile | null = null;
  private _rf: number | null = null;
  private _lt: number | null = null;
  private _lastSeekSeq: number | null = null;
  private _pendingSeek: { sample: PlaybackSample; lookAhead: [number, number] | null } | null = null;
  private _pendingSwap: { sample: PlaybackSample | null; lookAhead: [number, number] | null } | null = null;

  private _setSpeed(next: number): void {
    this._spd = clampSpeed(next);
  }

  private _onSpdInp = (e: Event): void => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement)) {
      return;
    }
    this._setSpeed(sliderToSpeed(Number(el.value)));
  };

  private _onSpdWheel = (e: WheelEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    this._setSpeed(stepSpeed(this._spd, e.deltaY < 0 ? 1 : -1));
  };

  private _commitSpdInput = (e: Event): void => {
    // Ignore blur after Enter or Escape already closed the input.
    if (!this._se) {
      return;
    }
    const el = e.target;
    if (el instanceof HTMLInputElement) {
      const raw = el.value.trim();
      const parsed = raw === "" ? NaN : Number(raw);
      if (Number.isFinite(parsed)) {
        this._setSpeed(parsed);
      }
    }
    this._se = false;
  };

  private _onSpdKey = (e: KeyboardEvent): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      this._commitSpdInput(e);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this._se = false;
    }
  };

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._se = false;
    this._stop();
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    const prevPoints = changed.get("points") as HistoryTrackPoint[] | undefined;
    const prevSch = this._sch;
    const entityChanged = changed.has("entityId") && changed.get("entityId") !== undefined;
    const hoursChanged = changed.has("hoursToShow") && (this.hoursToShow <= 0 || changed.get("hoursToShow") !== undefined);
    const loadingStarted = Boolean(changed.has("loading") && this.loading);
    const disjointWindow = Boolean(
      prevPoints &&
      prevPoints.length >= 2 &&
      this.points.length >= 2 &&
      (this.points[this.points.length - 1]!.timestampMs < prevPoints[0]!.timestampMs - 60_000 ||
        this.points[0]!.timestampMs > prevPoints[prevPoints.length - 1]!.timestampMs + 60_000),
    );
    const hardReset =
      entityChanged ||
      hoursChanged ||
      loadingStarted ||
      (changed.has("points") && (this.points.length < 2 || disjointWindow));

    if (changed.has("points") && !hardReset) {
      let activeTs: number | null = null;
      if ((this._pl || this._pr > 0) && prevPoints && prevPoints.length >= 2) {
        activeTs = interpolateTrackAtProgress(prevPoints, this._pr, prevSch ?? undefined)?.timestampMs ?? null;
      }
      this._sch = buildPlaybackSchedule(this.points);
      this._zp = buildPlaybackZoomProfile(this.points, this._sch);
      if (activeTs !== null) {
        const mapped = progressForTimestamp(this.points, activeTs, this._sch);
        this._pr = this._pl ? Math.min(0.998, Math.max(0, mapped)) : Math.min(1, Math.max(0, mapped));
        const sample = this._at(this._pr);
        this._pendingSwap = { sample, lookAhead: this._la(this._pr, sample) };
      }
    } else if (hardReset) {
      if (changed.has("points")) {
        this._sch = buildPlaybackSchedule(this.points);
        this._zp = buildPlaybackZoomProfile(this.points, this._sch);
      }
      this._pendingSwap = null;
      this._stop();
      this._pr = 0;
      this._se = false;
    }

    if (changed.has("seekRequest")) {
      if (!this.seekRequest) {
        this._lastSeekSeq = null;
      } else if (this.seekRequest.seq !== this._lastSeekSeq && this.points.length > 0) {
        this._lastSeekSeq = this.seekRequest.seq;
        this._pendingSeek = this._applySeek(this.seekRequest.timestampMs);
        this._pendingSwap = null;
      }
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }
    if (changed.has("_se") && this._se && changed.get("_se") === false) {
      const input = this.shadowRoot?.querySelector('[data-control="timeline-speed-input"]') as HTMLInputElement | null;
      input?.focus();
      input?.select();
    }
    if (this._pendingSeek) {
      const pending = this._pendingSeek;
      this._pendingSeek = null;
      this._pendingSwap = null;
      this._emitS(pending.sample, pending.lookAhead);
    } else if (this._pendingSwap) {
      const swap = this._pendingSwap;
      this._pendingSwap = null;
      this._emitS(swap.sample, swap.lookAhead, undefined, this._pr, true);
    }
  }

  private _applySeek(timestampMs: number): { sample: PlaybackSample; lookAhead: [number, number] | null } | null {
    if (this.points.length === 0) {
      return null;
    }
    this._stop();
    const s = this.points[0]!.timestampMs;
    const e = this.points[this.points.length - 1]!.timestampMs;
    const clamped = Math.max(s, Math.min(e, timestampMs));
    this._pr = this.points.length >= 2 ? progressForTimestamp(this.points, clamped, this._getSch()) : 0;
    const sample = interpolateTrackAtTime(this.points, clamped);
    return sample ? { sample, lookAhead: this._la(this._pr, sample) } : null;
  }

  /** Stops playback and moves the slider to the specified timestamp. */
  seekToTimestamp(timestampMs: number): void {
    const applied = this._applySeek(timestampMs);
    if (applied) {
      this._emitS(applied.sample, applied.lookAhead);
    }
  }

  private _stop(): void {
    const wasPlaying = this._pl;
    if (this._rf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._rf);
    }
    this._rf = null;
    this._lt = null;
    this._pl = false;
    if (wasPlaying) {
      this._em("timeline-play-state", {
        playing: false,
        sample: this._at(this._pr),
      } satisfies TimelinePlayStateDetail);
    }
  }

  private _getSch(): PlaybackSchedule {
    if (!this._sch || this._sch.cumProgress.length !== this.points.length) {
      this._sch = buildPlaybackSchedule(this.points);
      this._zp = null;
    }
    return this._sch;
  }

  private _getZp(): PlaybackZoomProfile {
    if (!this._zp) {
      this._zp = buildPlaybackZoomProfile(this.points, this._getSch());
    }
    return this._zp;
  }

  private _at(progress: number): PlaybackSample | null {
    return this.points.length === 0 ? null : interpolateTrackAtProgress(this.points, progress, this._getSch());
  }

  private _em(name: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private _la(progress: number, baseSample?: PlaybackSample | null): [number, number] | null {
    const d = this._getSch().totalDistanceMeters;
    const step = d > 1 ? Math.min(0.025, Math.max(0.003, 90 / d)) : 0.015;
    const s = this._at(Math.min(1, progress + step));
    if (!s) return null;
    const base = baseSample === undefined ? this._at(progress) : baseSample;
    if (!base) return [s.gcjLng, s.gcjLat];
    const dist = haversineDistanceMeters(base.gcjLng, base.gcjLat, s.gcjLng, s.gcjLat);
    if (dist > 120) {
      const f = 120 / dist;
      return [base.gcjLng + (s.gcjLng - base.gcjLng) * f, base.gcjLat + (s.gcjLat - base.gcjLat) * f];
    }
    return [s.gcjLng, s.gcjLat];
  }

  private _emitS(
    sample: PlaybackSample | null,
    lookAhead: [number, number] | null = null,
    frameDtMs?: number,
    progress = this._pr,
    trackSwapped = false,
  ): void {
    const targetZoom = samplePlaybackTargetZoom(this._getZp(), progress, this._spd);
    const detail: TimelineSampleDetail = frameDtMs === undefined
      ? { sample, lookAhead, targetZoom }
      : { sample, lookAhead, frameDtMs, targetZoom };
    if (trackSwapped) {
      detail.trackSwapped = true;
    }
    this._em("timeline-sample", detail);
  }

  private _onFrame = (t: number): void => {
    this._rf = null;
    if (!this._pl || !this.isConnected || this.hoursToShow <= 0 || this.points.length < 2) {
      this._stop();
      return;
    }
    if (this._lt === null) {
      this._lt = t;
      this._rf = requestAnimationFrame(this._onFrame);
      return;
    }
    const dt = Math.min(MAX_DT, Math.max(0, t - this._lt));
    this._lt = t;
    const next = Math.min(1, this._pr + (dt * this._spd) / basePlaybackMs(this._getSch().totalDistanceMeters));
    this._pr = next;
    const sample = this._at(next);
    this._emitS(sample, this._la(next, sample), dt);
    if (next >= 1) {
      this._stop();
      return;
    }
    this._rf = requestAnimationFrame(this._onFrame);
  };

  private _play(): void {
    if (this.points.length < 2 || this.loading) {
      return;
    }
    if (this._pl) {
      this._stop();
      return;
    }
    if (this._pr >= 1) {
      this._pr = 0;
    }
    this._pl = true;
    this._lt = null;
    const sample = this._at(this._pr);
    const targetZoom = samplePlaybackTargetZoom(this._getZp(), this._pr, this._spd);
    this._em("timeline-play-state", { playing: true, sample, targetZoom } satisfies TimelinePlayStateDetail);
    this._emitS(sample, this._la(this._pr, sample));
    if (typeof requestAnimationFrame === "function") {
      this._rf = requestAnimationFrame(this._onFrame);
    }
  }

  private _rst(): void {
    this._stop();
    this._pr = 0;
    this._se = false;
    this._emitS(null);
    this._em("timeline-reset-focus", {});
  }

  private _inp(e: Event): void {
    const el = e.target;
    if (!(el instanceof HTMLInputElement)) {
      return;
    }
    this._stop();
    const raw = Number(el.value);
    const next = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw / STEPS)) : 0;
    this._pr = next;
    const sample = this._at(next);
    this._emitS(sample, this._la(next, sample));
  }

  private _act(item: ZoneActivityItem): void {
    this._stop();
    const mkDirect = (lng: number, lat: number): PlaybackSample => ({
      timestampMs: item.startMs,
      gcjLng: lng,
      gcjLat: lat,
      state: item.label,
      zoneId: item.zoneId,
      zoneLabel: item.zoneId ? item.label : null,
    });

    let sample: PlaybackSample | null = null;
    if (this.points.length >= 2) {
      const s = this.points[0]!.timestampMs;
      const e = this.points[this.points.length - 1]!.timestampMs;
      const c = Math.max(s, Math.min(e, item.startMs));
      this._pr = progressForTimestamp(this.points, c, this._getSch());
      sample =
        (item.startMs < s || item.startMs > e) && item.gcjLng !== null && item.gcjLat !== null
          ? mkDirect(item.gcjLng, item.gcjLat)
          : interpolateTrackAtTime(this.points, c);
    } else if (item.gcjLng !== null && item.gcjLat !== null) {
      sample = mkDirect(item.gcjLng, item.gcjLat);
    } else if (this.points.length === 1) {
      this._pr = 0;
      sample = interpolateTrackAtTime(this.points, this.points[0]!.timestampMs);
    }

    if (sample) {
      this._emitS(sample);
    }
    const lng = item.gcjLng ?? sample?.gcjLng ?? null;
    const lat = item.gcjLat ?? sample?.gcjLat ?? null;
    if (lng !== null && lat !== null) {
      this._em("timeline-focus-point", { gcjLng: lng, gcjLat: lat, item } satisfies TimelineFocusPointDetail);
    }
  }

  private _status() {
    if (this.loading) {
      return html`<div class="st" data-timeline-status="loading">${this.isZone ? "正在加载驻留记录…" : "正在加载历史轨迹…"}</div>`;
    }
    if (this.error) {
      return html`<div class="st er" data-timeline-status="error">${this.error}</div>`;
    }
    if (this.isZone) {
      if (this.zoneActivity.length > 0) {
        const top = this.zoneActivity[0]!;
        return html`<div class="st" data-timeline-status="activity">${formatTimeHm(top.startMs)} · ${top.label}</div>`;
      }
      return html`<div class="st" data-timeline-status="empty">该时段暂无驻留记录</div>`;
    }
    if (this.points.length >= 2) {
      const s = this._at(this._pr);
      if (s) {
        const ref = new Date(this.points[this.points.length - 1]!.timestampMs);
        const dt = new Date(s.timestampMs);
        const diffDay = dt.getFullYear() !== ref.getFullYear() || dt.getMonth() !== ref.getMonth() || dt.getDate() !== ref.getDate();
        const hm = formatTimeHm(s.timestampMs);
        const tsLabel = this.hoursToShow > 24 || diffDay
          ? `${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")} ${hm}`
          : hm;
        const inf = s.confidence === "inferred" ? ` · 模拟推演 (${Math.round((s.confidenceScore ?? 0.55) * 100)}%)` : "";
        const suffix = this.roadSnapLoading && this.roadSnapAvailable ? " · 正在拟合路线…" : inf;
        const prefix = !this._pl && this._pr === 0 && !this.focusedActivityKey ? "起点 " : "";
        return html`<div class="st" data-timeline-status="ready">${prefix}${tsLabel} · ${sampleLabel(s)}${suffix}</div>`;
      }
    }
    if (this.points.length === 1) {
      const s = this._at(0);
      if (s) {
        const inf = s.confidence === "inferred" ? ` · 模拟推演 (${Math.round((s.confidenceScore ?? 0.55) * 100)}%)` : "";
        return html`<div class="st" data-timeline-status="stationary">${formatTimeHm(s.timestampMs)} · ${sampleLabel(s)}${inf} · 该时段位置未移动，暂无可回放轨迹</div>`;
      }
    }
    if (this.zoneActivity.length > 0) {
      const top = this.zoneActivity[0]!;
      return html`<div class="st" data-timeline-status="activity">${formatTimeHm(top.startMs)} · ${top.label} · 暂无坐标点可回放</div>`;
    }
    return html`<div class="st" data-timeline-status="empty">该时段暂无轨迹记录</div>`;
  }

  protected render() {
    if (this.hoursToShow <= 0) {
      return nothing;
    }
    const followOn = this.followActive && !this.followPaused;
    const stopProp = (e: Event) => e.stopPropagation();
    const spdPct = speedToSlider(this._spd) / 10;
    const sw = (cls: string, txt: string) => html`<span class="cft"><span class="sw ${cls}" aria-hidden="true"></span><span>${txt}</span></span>`;
    const baseLeg = (mid?: unknown) => html`<div class="cfl">${sw("g", "时间 早→晚")}${mid ?? nothing}${this.reportedPointCount > 0 ? sw("p", `上报点 ${this.reportedPointCount}`) : nothing}${this.legCount > 1 ? sw("m", "较早行程") : nothing}</div>`;
    return html`<div class="card"><div class="h"><span class="t">${renderCardIcon("history", 16)}<span>${this.isZone ? "驻留记录" : "历史轨迹"}</span></span><div class="seg" role="radiogroup" aria-label="历史时段">${HOURS.map(
              (h) => html`<button type="button" role="radio" aria-checked=${String(this.hoursToShow === h)} class=${this.hoursToShow === h ? "hb on" : "hb"} data-hours=${h} @click=${() => this._em("history-hours-change", { hours: h } satisfies HistoryHoursChangeDetail)}>${h}h</button>`,
            )}</div></div>${this.isZone
          ? nothing
          : html`<div class="c"><button type="button" class="ab" data-action="timeline-play" aria-label=${this._pl ? "暂停回放" : "播放轨迹"} ?disabled=${this.points.length < 2 || this.loading} @click=${this._play}>${renderCardIcon(this._pl ? "pause" : "play", 16)}</button><input type="range" class="sl" data-control="timeline-slider" min="0" max=${String(STEPS)} step="0.1" style=${`--p:${this._pr * 100}%`} .value=${String(Math.round(this._pr * STEPS * 10) / 10)} ?disabled=${this.points.length < 2} aria-label="轨迹时间轴" @pointerdown=${stopProp} @touchstart=${stopProp} @input=${this._inp} /><button type="button" class="ab" data-action="timeline-reset" aria-label="重置轨迹" ?disabled=${this.points.length === 0} @click=${this._rst}>${renderCardIcon("refresh", 16)}</button></div>`}<div class="sb">${this._status()}${this.isZone
          ? nothing
          : html`<div class="tgs" role="group" aria-label="轨迹开关"><button type="button" class=${followOn ? "tg on" : "tg"} data-action="timeline-follow" aria-pressed=${String(followOn)} title=${this.followPaused ? "已手动暂停跟随，点击恢复自动跟随" : this.followActive ? "自动跟随中，点击关闭跟随" : "开启回放自动跟随"} @click=${() => this._em("timeline-follow-toggle", {})}><span class="td"></span><span>跟随</span></button></div>`}</div>${this.isZone
          ? nothing
          : html`<div class="spb" data-speed-bar><div class="spr"><span class="spl">倍速</span><button type="button" class="spn" data-action="timeline-speed-down" aria-label="降低回放倍速" ?disabled=${this._spd <= MIN_SPEED + 1e-4} @click=${() => this._setSpeed(stepSpeed(this._spd, -1))}>−</button><input type="range" class="spsl" data-control="timeline-speed-slider" min="0" max=${String(STEPS)} step="1" style=${`--p:${spdPct}%`} .value=${String(speedToSlider(this._spd))} aria-label="回放倍速滑块" @pointerdown=${stopProp} @touchstart=${stopProp} @input=${this._onSpdInp} @wheel=${this._onSpdWheel} /><button type="button" class="spn" data-action="timeline-speed-up" aria-label="提高回放倍速" ?disabled=${this._spd >= MAX_SPEED - 1e-4} @click=${() => this._setSpeed(stepSpeed(this._spd, 1))}>+</button>${this._se
                ? html`<input type="number" class="spi" data-control="timeline-speed-input" min="0.1" max="16" step="0.05" .value=${formatSpeed(this._spd)} aria-label="输入回放倍速" @pointerdown=${stopProp} @touchstart=${stopProp} @keydown=${this._onSpdKey} @blur=${this._commitSpdInput} />`
                : html`<button type="button" class=${Math.abs(this._spd - 1) > 1e-3 ? "spv on" : "spv"} data-action="timeline-speed" title="点击输入自定义倍速（0.1×–16×）" aria-label="自定义回放倍速" @click=${() => {
                    this._se = true;
                  }}>${formatSpeed(this._spd)}×</button>`}</div><div class="spt" role="group" aria-label="常用倍速刻度">${SPEED_TICKS.map((s) => {
                const active = Math.abs(this._spd - s) < 0.025;
                return html`<button type="button" class=${active ? "spk on" : "spk"} data-speed=${String(s)} aria-pressed=${String(active)} @click=${() => {
                  this._se = false;
                  this._setSpeed(s);
                }}>${s}×</button>`;
              })}</div></div>`}${!this.isZone && this.roadSnapAvailable && this.trackConfidence
          ? this.trackConfidence.fallbackReason
            ? html`<div class="cf" data-timeline-confidence="fallback"><div class="cfh"><span class="cftt">${this.trackConfidence.fallbackReason}</span><span class="cfn">当前回退为平滑曲线</span></div>${this.points.length >= 2 ? baseLeg() : nothing}</div>`
            : html`<div class="cf" data-timeline-confidence=${this.trackConfidence.simulatedPct > 0 ? "simulated" : "verified"}><div class="cfh"><span class="cfhl"><span class="cftt">高德导航拟合</span>${this.trackConfidence.historyAssisted
                  ? html`<span class="ct">历史走廊校准</span>`
                  : nothing}</span><span class="cfp">置信度 ${this.trackConfidence.overallPct}%</span></div><div class="cfb" aria-hidden="true">${this.trackConfidence.verifiedPct > 0
                  ? html`<span class="cfb-v" style=${`width:${this.trackConfidence.verifiedPct}%`}></span>`
                  : nothing}${this.trackConfidence.simulatedPct > 0
                  ? html`<span class="cfb-s" style=${`width:${this.trackConfidence.simulatedPct}%`}></span>`
                  : nothing}</div>${baseLeg(html`${sw("s", `实测 ${this.trackConfidence.verifiedPct}%`)}${this.trackConfidence.simulatedPct > 0 ? sw("r", `导航模拟 ${this.trackConfidence.simulatedPct}%`) : nothing}`)}${this.trackConfidence.simulatedPct > 0
                  ? html`<span class="cfn">柔光双层带为路网推演 · 模拟段非真实轨迹</span>`
                  : nothing}</div>`
          : !this.isZone && this.points.length >= 2
            ? html`<div class="cf" data-timeline-legend="raw">${baseLeg()}</div>`
            : nothing}${this.zoneActivity.length > 0
          ? html`<div class="al" role="list">${this.zoneActivity.map(
                  (it) => html`<button type="button" role="listitem" class=${this.focusedActivityKey === it.key ? "act-row on" : "act-row"} data-activity-key=${it.key} @click=${() => this._act(it)}><span class="ap"><span class="dt" style="background:${it.zoneColor}"></span><span class="an">${it.label}</span></span><span class="am">${formatTimeHm(it.startMs)}-${it.isCurrent ? "现在" : formatTimeHm(it.endMs)} · ${formatDurationZh(it.durationMs)}</span></button>`,
                )}</div>`
          : nothing}</div>`;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("amap-timeline")) {
  customElements.define("amap-timeline", AmapTimeline);
}

declare global {
  interface HTMLElementTagNameMap {
    "amap-timeline": AmapTimeline;
  }
}
