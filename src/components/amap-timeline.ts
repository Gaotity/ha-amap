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
const SPEEDS = [0.25, 0.5, 1, 2, 4] as const;
const basePlaybackMs = (totalDistM: number) => Math.min(36_000, Math.max(12_000, 12_000 + Math.max(0, totalDistM - 2_000) * 0.6));
const MAX_DT = 100;
const STEPS = 1000;

export interface HistoryHoursChangeDetail {
  hours: number;
}

export interface TimelineSampleDetail {
  sample: PlaybackSample | null;
  lookAhead?: [number, number] | null;
  frameDtMs?: number;
  targetZoom?: number;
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
    roadSnapActive: { type: Boolean },
    roadSnapLoading: { type: Boolean },
    trackConfidence: { type: Object },
    focusedActivityKey: { type: String },
    followActive: { type: Boolean },
    followPaused: { type: Boolean },
    seekRequest: { type: Object },
    reportedPointCount: { type: Number },
    legCount: { type: Number },
    _pl: { state: true },
    _si: { state: true },
    _pr: { state: true },
    _so: { state: true },
  };

  static styles = css`:host{display:flex;flex-direction:column;min-height:0;font-family:inherit;color-scheme:dark;--f:var(--primary-text-color,#e1e1e1);--s:var(--secondary-text-color,#9ca3af);--b:var(--divider-color,rgba(255,255,255,.1));--g:var(--secondary-background-color,rgba(255,255,255,.04));--n:rgba(127,127,127,.14);--a:var(--primary-color,#03a9f4);--tr:rgba(0,0,0,.26);--af:#38bdf8;--pm:var(--card-background-color,#232631)}:host([data-theme=light]){color-scheme:light;--f:var(--primary-text-color,#212121);--s:var(--secondary-text-color,#6b7280);--b:var(--divider-color,rgba(0,0,0,.1));--g:var(--secondary-background-color,#f3f4f6);--tr:rgba(0,0,0,.06);--af:#0284c7;--pm:#fff}.card{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:12px;background:var(--g);color:var(--f)}.h,.c{display:flex;align-items:center;gap:6px}.h,.c,.sb,.cf{flex:0 0 auto}.h{justify-content:space-between}.t{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;white-space:nowrap;flex-shrink:0}.seg{display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:3px;border-radius:9px;background:var(--tr)}.hb{height:22px;min-width:34px;padding:0 7px;border:0;border-radius:6px;background:transparent;color:var(--s);font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background-color .14s ease,color .14s ease}.hb.on{background:var(--a);color:#fff;box-shadow:0 1px 3px #0004}.ab{border:0;border-radius:8px;background:var(--n);color:inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;width:28px;height:28px;flex:0 0 auto;font-size:11px;font-weight:700}.ab.w{width:auto;padding:0 7px 0 8px;gap:3px;white-space:nowrap}.ab.on{background:#03a9f42e;color:var(--a)}.ab:disabled{opacity:.4;cursor:default}.spw{position:relative;display:inline-flex;flex:0 0 auto}.spc{opacity:.72;transition:transform .14s ease}.spc.up{transform:rotate(180deg)}.spm{position:absolute;top:calc(100% + 6px);inset-inline-end:-34px;z-index:30;display:inline-flex;align-items:center;gap:3px;padding:4px;border-radius:10px;border:1px solid var(--b);background:var(--pm);box-shadow:0 8px 22px rgba(0,0,0,.36)}.spo{height:26px;min-width:38px;padding:0 7px;border:0;border-radius:7px;background:transparent;color:var(--s);font:inherit;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;transition:background-color .12s ease,color .12s ease}.spo:hover{background:var(--n);color:var(--f)}.spo.on{background:var(--a);color:#fff;box-shadow:0 1px 3px #0004}.sl{flex:1 1 auto;min-width:0;margin:0;accent-color:var(--a);touch-action:none;cursor:pointer}.sb{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px;min-height:24px}.st{flex:1 1 120px;min-width:0;font-size:11.5px;color:var(--s);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.st.er{color:#ef4444}.tgs{display:inline-flex;align-items:center;gap:6px;margin-inline-start:auto;flex:0 0 auto}.tg{height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--b);background:transparent;color:var(--s);font-size:11px;font-weight:600;display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease}.tg:hover{background:var(--n)}.tg.on{border-color:#38bdf873;background:#03a9f426;color:var(--af)}.td{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.38;flex:0 0 6px}.tg.on .td{opacity:1;box-shadow:0 0 6px currentColor}.al{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior-y:contain;padding-inline-end:2px;display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--b);padding-top:6px;scrollbar-width:thin;scrollbar-color:rgba(148,163,184,.26) transparent}.al::-webkit-scrollbar{width:4px;height:4px}.al::-webkit-scrollbar-track{background:transparent}.al::-webkit-scrollbar-thumb{background:rgba(148,163,184,.24);border-radius:999px}.al:hover::-webkit-scrollbar-thumb{background:rgba(148,163,184,.42)}.act-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;width:100%;padding:5px 6px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:12px;text-align:start;cursor:pointer}.act-row:hover{background:var(--n)}.act-row.on{background:#03a9f429}.ap{display:inline-flex;align-items:flex-start;gap:6px;min-width:0;flex:1 1 auto}.dt{width:8px;height:8px;border-radius:50%;flex:0 0 8px;margin-top:4px}.an{font-weight:600;white-space:normal;word-break:break-word;line-height:1.3}.am{font-size:11px;color:var(--s);white-space:nowrap;flex:0 0 auto;line-height:1.3;padding-top:1px}.cf{display:flex;flex-direction:column;gap:5px;padding:7px 10px;border-radius:9px;border:1px solid var(--b);background:var(--tr);font-size:11px;line-height:1.35;color:var(--s)}.cfh{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:2px 8px}.cfhl{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}.cftt{color:var(--f);font-weight:600}.cfp{color:var(--af);font-weight:600;white-space:nowrap;flex-shrink:0}.cfn{font-size:10.5px;color:var(--s);opacity:.82}.cfl{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px}.cft{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}.sw{display:inline-block;flex:0 0 auto}.sw.g{width:16px;height:4px;border-radius:999px;background:linear-gradient(90deg,#38bdf8,#2563eb,#818cf8)}:host([data-theme=light]) .sw.g{background:linear-gradient(90deg,#0ea5e9,#0284c7,#4f46e5)}.sw.s{width:14px;height:3.5px;border-radius:999px;background:var(--af);box-shadow:0 0 0 1px rgba(11,17,32,.85)}:host([data-theme=light]) .sw.s{box-shadow:0 0 0 1px rgba(255,255,255,.95)}.sw.r{width:15px;height:3px;border-radius:999px;background:rgba(56,189,248,.64);box-shadow:0 0 0 3px rgba(56,189,248,.22)}:host([data-theme=light]) .sw.r{background:rgba(2,132,199,.64);box-shadow:0 0 0 3px rgba(2,132,199,.18)}.sw.m{width:14px;height:3px;border-radius:999px;background:#475569;opacity:.85}:host([data-theme=light]) .sw.m{background:#94a3b8}.sw.p{width:8px;height:8px;border-radius:50%;background:#fff;border:2px solid var(--af);box-sizing:border-box}.ct{padding:1px 5px;border-radius:999px;border:1px solid #38bdf866;background:#03a9f41f;color:var(--af);font-size:10px;font-weight:600;white-space:nowrap}`;

  entityId: string | null = null;
  hoursToShow = 24;
  loading = false;
  error: string | null = null;
  points: HistoryTrackPoint[] = [];
  zoneActivity: ZoneActivityItem[] = [];
  isZone = false;
  darkMode = true;
  roadSnapAvailable = false;
  roadSnapActive = true;
  roadSnapLoading = false;
  trackConfidence: TrackConfidenceSummary | null = null;
  focusedActivityKey: string | null = null;
  followActive = true;
  followPaused = false;
  seekRequest: { seq: number; timestampMs: number } | null = null;
  reportedPointCount = 0;
  legCount = 1;

  private _pl = false;
  private _si = 2;
  private _pr = 0;
  private _so = false;
  private _spBound = false;
  private _sch: PlaybackSchedule | null = null;
  private _zp: PlaybackZoomProfile | null = null;
  private _rf: number | null = null;
  private _lt: number | null = null;
  private _lastSeekSeq: number | null = null;
  private _pendingSeek: { sample: PlaybackSample; lookAhead: [number, number] | null } | null = null;

  private _onOut = (e: Event): void => {
    if (!e.composedPath().some((n) => n instanceof HTMLElement && n.classList.contains("spw"))) {
      this._so = false;
    }
  };

  private _onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      this._so = false;
    }
  };

  private _bindSp(open: boolean): void {
    if (open === this._spBound || typeof window === "undefined") {
      return;
    }
    this._spBound = open;
    if (open) {
      window.addEventListener("pointerdown", this._onOut);
      window.addEventListener("keydown", this._onKey);
    } else {
      window.removeEventListener("pointerdown", this._onOut);
      window.removeEventListener("keydown", this._onKey);
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._so = false;
    this._bindSp(false);
    this._stop();
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("points")) {
      this._sch = buildPlaybackSchedule(this.points);
      this._zp = buildPlaybackZoomProfile(this.points, this._sch);
    }
    if (changed.has("entityId") || changed.has("points") || (changed.has("hoursToShow") && this.hoursToShow <= 0)) {
      this._stop();
      this._pr = 0;
      this._so = false;
    }
    if (changed.has("seekRequest")) {
      if (!this.seekRequest) {
        this._lastSeekSeq = null;
      } else if (this.seekRequest.seq !== this._lastSeekSeq && this.points.length > 0) {
        this._lastSeekSeq = this.seekRequest.seq;
        this._pendingSeek = this._applySeek(this.seekRequest.timestampMs);
      }
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("darkMode")) {
      this.setAttribute("data-theme", this.darkMode ? "dark" : "light");
    }
    if (changed.has("_so")) {
      this._bindSp(this._so);
    }
    if (this._pendingSeek) {
      const pending = this._pendingSeek;
      this._pendingSeek = null;
      this._emitS(pending.sample, pending.lookAhead);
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
  ): void {
    const targetZoom = samplePlaybackTargetZoom(this._getZp(), progress, SPEEDS[this._si] ?? 1);
    const detail: TimelineSampleDetail = frameDtMs === undefined
      ? { sample, lookAhead, targetZoom }
      : { sample, lookAhead, frameDtMs, targetZoom };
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
    const next = Math.min(1, this._pr + (dt * (SPEEDS[this._si] ?? 1)) / basePlaybackMs(this._getSch().totalDistanceMeters));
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
    const targetZoom = samplePlaybackTargetZoom(this._getZp(), this._pr, SPEEDS[this._si] ?? 1);
    this._em("timeline-play-state", { playing: true, sample, targetZoom } satisfies TimelinePlayStateDetail);
    this._emitS(sample, this._la(this._pr, sample));
    if (typeof requestAnimationFrame === "function") {
      this._rf = requestAnimationFrame(this._onFrame);
    }
  }

  private _rst(): void {
    this._stop();
    this._pr = 0;
    this._so = false;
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
        return html`<div class="st" data-timeline-status="ready">${tsLabel} · ${sampleLabel(s)}${inf}</div>`;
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
    const spd = SPEEDS[this._si] ?? 1;
    const followOn = this.followActive && !this.followPaused;
    const sw = (cls: string, txt: string) => html`<span class="cft"><span class="sw ${cls}" aria-hidden="true"></span><span>${txt}</span></span>`;
    const baseLeg = (mid?: unknown) => html`<div class="cfl">${sw("g", "时间 早→晚")}${mid ?? nothing}${this.reportedPointCount > 0 ? sw("p", `上报点 ${this.reportedPointCount}`) : nothing}${this.legCount > 1 ? sw("m", "较早行程") : nothing}</div>`;
    return html`<div class="card"><div class="h"><span class="t">${renderCardIcon("history", 15)}<span>${this.isZone ? "驻留记录" : "历史轨迹"}</span></span><div class="seg" role="radiogroup" aria-label="历史时段">${HOURS.map(
              (h) => html`<button type="button" role="radio" aria-checked=${String(this.hoursToShow === h)} class=${this.hoursToShow === h ? "hb on" : "hb"} data-hours=${h} @click=${() => this._em("history-hours-change", { hours: h } satisfies HistoryHoursChangeDetail)}>${h}h</button>`,
            )}</div></div>${this.isZone
          ? nothing
          : html`<div class="c"><button type="button" class="ab" data-action="timeline-play" aria-label=${this._pl ? "暂停回放" : "播放轨迹"} ?disabled=${this.points.length < 2 || this.loading} @click=${this._play}>${renderCardIcon(this._pl ? "pause" : "play", 16)}</button><input type="range" class="sl" data-control="timeline-slider" min="0" max=${String(STEPS)} step="0.1" .value=${String(Math.round(this._pr * STEPS * 10) / 10)} ?disabled=${this.points.length < 2} aria-label="轨迹时间轴" @pointerdown=${(e: Event) => e.stopPropagation()} @touchstart=${(e: Event) => e.stopPropagation()} @input=${this._inp} /><div class="spw"><button type="button" class=${this._so ? "ab w on" : "ab w"} data-action="timeline-speed" aria-label="选择回放倍速" aria-haspopup="listbox" aria-expanded=${String(this._so)} @click=${() => {
                    this._so = !this._so;
                  }}><span>${spd}×</span><svg class=${this._so ? "spc up" : "spc"} viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>${this._so
                    ? html`<div class="spm" role="listbox" aria-label="回放倍速" data-speed-menu @pointerdown=${(e: Event) => e.stopPropagation()} @touchstart=${(e: Event) => e.stopPropagation()}>${SPEEDS.map(
                          (s, idx) => html`<button type="button" role="option" aria-selected=${String(this._si === idx)} class=${this._si === idx ? "spo on" : "spo"} data-speed=${String(s)} @click=${() => {
                            this._si = idx;
                            this._so = false;
                          }}>${s}×</button>`,
                        )}</div>`
                    : nothing}</div><button type="button" class="ab" data-action="timeline-reset" aria-label="重置轨迹" ?disabled=${this.points.length === 0} @click=${this._rst}>${renderCardIcon("refresh", 16)}</button></div>`}<div class="sb">${this._status()}${this.isZone
          ? nothing
          : html`<div class="tgs" role="group" aria-label="轨迹开关">${this.roadSnapAvailable
                ? html`<button type="button" class=${this.roadSnapActive ? "tg on" : "tg"} data-action="timeline-road-snap" aria-pressed=${String(this.roadSnapActive)} title=${this.roadSnapActive ? "已开启高德导航贴路，点击切换为纯样条曲线" : "已关闭高德导航贴路，点击开启贴路"} @click=${() => this._em("timeline-road-snap-toggle", {})}><span class="td"></span><span>${this.roadSnapLoading ? "贴路…" : "贴路"}</span></button>`
                : nothing}<button type="button" class=${followOn ? "tg on" : "tg"} data-action="timeline-follow" aria-pressed=${String(followOn)} title=${this.followPaused ? "已手动暂停跟随，点击恢复自动跟随" : this.followActive ? "自动跟随中，点击关闭跟随" : "开启回放自动跟随"} @click=${() => this._em("timeline-follow-toggle", {})}><span class="td"></span><span>跟随</span></button></div>`}</div>${!this.isZone && this.roadSnapAvailable && this.roadSnapActive && this.trackConfidence
          ? this.trackConfidence.fallbackReason
            ? html`<div class="cf" data-timeline-confidence="fallback"><div class="cfh"><span class="cftt">${this.trackConfidence.fallbackReason}</span><span class="cfn">当前回退为平滑曲线</span></div>${this.points.length >= 2 ? baseLeg() : nothing}</div>`
            : html`<div class="cf" data-timeline-confidence=${this.trackConfidence.simulatedPct > 0 ? "simulated" : "verified"}><div class="cfh"><span class="cfhl"><span class="cftt">高德导航拟合</span>${this.trackConfidence.historyAssisted
                  ? html`<span class="ct">历史走廊校准</span>`
                  : nothing}</span><span class="cfp">置信度 ${this.trackConfidence.overallPct}%</span></div>${baseLeg(html`${sw("s", `实测 ${this.trackConfidence.verifiedPct}%`)}${this.trackConfidence.simulatedPct > 0 ? sw("r", `导航模拟 ${this.trackConfidence.simulatedPct}%`) : nothing}`)}${this.trackConfidence.simulatedPct > 0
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
