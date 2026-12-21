import { LitElement, css, html, nothing } from "lit";
import {
  DEFAULT_CARD_TYPE,
  DEFAULT_DAILY_GEOCODER_CAP,
  DEFAULT_DAILY_ROAD_SNAP_CAP,
  DEFAULT_DARK_MAP_STYLE,
  DEFAULT_GEOCODER_GRID_METERS,
  DEFAULT_HOURS_TO_SHOW,
  DEFAULT_LIGHT_MAP_STYLE,
  MAX_DAILY_GEOCODER_CAP,
  MAX_DAILY_ROAD_SNAP_CAP,
  getHaAmapCardConfigForm,
} from "../config/schema";
import {
  fetchIntegrationConfig,
  mergeIntegrationWithCardConfig,
  type HaAmapIntegrationConfig,
} from "../data/integration-config";
import { renderCardIcon } from "../icons";
import type {
  AmapEntityConfig,
  CoordType,
  HaAmapCardConfig,
  HaConfigForm,
  HaFormSchema,
  HomeAssistant,
  ThemeMode,
  ViewMode,
} from "../types/config";
import {
  classifyAmapDiagnosticError,
  runAmapConnectivityDiagnostic,
  type AmapDiagnosticResult,
} from "./amap-diagnostics";

type StrKey = "amap_key" | "security_js_code" | "dark_map_style" | "light_map_style" | "service_host";
type NumKey = "hours_to_show" | "geocoder_grid_meters" | "geocoder_daily_cap" | "road_snap_daily_cap";
type BoolKey = "show_all" | "auto_fit" | "cluster_markers" | "enable_geocoder" | "enable_road_snap" | "enable_zone_edit";

const COORDS: ReadonlyArray<readonly [CoordType, string]> = [
  ["auto", "auto (自动)"],
  ["wgs84", "wgs84 (GPS)"],
  ["gcj02", "gcj02 (高德)"],
  ["bd09", "bd09 (百度)"],
];

const TEXT_FIELDS: ReadonlyArray<readonly [StrKey, string, number, string]> = [
  ["amap_key", "AMap Key", 0, ""],
  ["security_js_code", "securityJsCode", 1, ""],
  ["dark_map_style", "dark_map_style", 0, DEFAULT_DARK_MAP_STYLE],
  ["light_map_style", "light_map_style", 0, DEFAULT_LIGHT_MAP_STYLE],
  ["service_host", "service_host", 0, "/_AMapService"],
];

const NUM_FIELDS: ReadonlyArray<readonly [NumKey, number, number, number, number]> = [
  ["hours_to_show", DEFAULT_HOURS_TO_SHOW, 0, 168, 1],
  ["geocoder_grid_meters", DEFAULT_GEOCODER_GRID_METERS, 10, 1000, 10],
  ["geocoder_daily_cap", DEFAULT_DAILY_GEOCODER_CAP, 0, MAX_DAILY_GEOCODER_CAP, 10],
  ["road_snap_daily_cap", DEFAULT_DAILY_ROAD_SNAP_CAP, 0, MAX_DAILY_ROAD_SNAP_CAP, 10],
];

const BOOL_FIELDS: ReadonlyArray<readonly [BoolKey, boolean]> = [
  ["show_all", true],
  ["auto_fit", true],
  ["cluster_markers", true],
  ["enable_geocoder", false],
  ["enable_road_snap", false],
  ["enable_zone_edit", false],
];

const SELECT_FIELDS = [
  ["theme_mode", "auto", ["auto", "dark", "light"]],
  ["view_mode", "2D", ["2D", "3D"]],
] as const;

function stripEntities(entries: HaFormSchema[]): HaFormSchema[] {
  const out: HaFormSchema[] = [];
  for (const e of entries) {
    if ("type" in e && e.type === "expandable") {
      const sub = stripEntities(e.schema);
      if (sub.length > 0) {
        out.push({ ...e, schema: sub });
      }
    } else if (e.name !== "entities") {
      out.push(e);
    }
  }
  return out;
}

function cloneEnts(list: Array<string | AmapEntityConfig>): Array<string | AmapEntityConfig> {
  return list.map((x) => (typeof x === "string" ? x : { ...x }));
}

function normEnts(list?: Array<string | AmapEntityConfig>): AmapEntityConfig[] {
  if (!Array.isArray(list)) {
    return [];
  }
  const seen = new Set<string>();
  const out: AmapEntityConfig[] = [];
  for (const x of list) {
    const id = typeof x === "string" ? x.trim() : x && typeof x === "object" && typeof x.entity === "string" ? x.entity.trim() : "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(typeof x === "string" ? { entity: id } : { ...x, entity: id });
  }
  return out;
}

/** Renders the visual configuration form for ha-amap-card. */
export class HaAmapCardEditor extends LitElement {
  static properties = {
    hass: { attribute: false },
    diagnosticRunner: { attribute: false },
    _c: { state: true },
    _hf: { state: true },
    _dr: { state: true },
    _ds: { state: true },
    _ni: { state: true },
    _nc: { state: true },
    _ic: { state: true },
  };

  static styles = css`
    *{box-sizing:border-box}
    :host{display:flex;flex-direction:column;gap:12px;color:var(--primary-text-color,#e5e7eb);font:13px/1.4 inherit;--s:var(--secondary-text-color,#9ca3af);--b:var(--divider-color,rgba(127,127,127,.28));--a:var(--primary-color,#03a9f4)}
    .sec,.dr{border:1px solid var(--b);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px}
    .sec{background:var(--card-background-color,transparent)}
    .st,.dh{font-weight:700;margin:0}
    .sh,.fl,.ei,.dd{font-size:12px;color:var(--s);margin:0}
    .gr{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px}
    .fl,.em{display:flex;flex-direction:column;gap:3px;min-width:0}
    input[type=text],input[type=password],input[type=number],select{width:100%;min-height:34px;padding:6px 8px;border-radius:8px;border:1px solid var(--b);background:var(--secondary-background-color,rgba(127,127,127,.08));color:inherit;font:inherit}
    .ck,.dh{display:flex;align-items:center;gap:6px}
    .cks{display:flex;flex-wrap:wrap;gap:8px 14px}
    .ck{cursor:pointer}
    .el{display:flex;flex-direction:column;gap:6px}
    .er,.ea{display:grid;grid-template-columns:minmax(0,1fr) minmax(110px,150px) auto;gap:8px;align-items:center}
    .ea.wp{grid-template-columns:minmax(0,1fr) minmax(0,1fr) minmax(110px,145px) auto}
    .en,.ei{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .en{font-weight:600}
    button{min-height:34px;padding:0 12px;border:0;border-radius:8px;background:var(--a);color:#fff;font:600 13px inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px}
    button:disabled{opacity:.5;cursor:not-allowed}
    button.ib{width:34px;padding:0;background:rgba(127,127,127,.16);color:inherit}
    .dr.ok{background:rgba(16,185,129,.12);border-color:rgba(16,185,129,.45)}
    .dr.error{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.45)}
    .dr.info{background:rgba(3,169,244,.12);border-color:rgba(3,169,244,.4)}
    .dc{font:11px ui-monospace,monospace;padding:1px 6px;border-radius:99px;background:rgba(127,127,127,.22)}
  `;

  hass?: HomeAssistant;
  diagnosticRunner?: typeof runAmapConnectivityDiagnostic;

  private _c: HaAmapCardConfig = { type: DEFAULT_CARD_TYPE };
  private _hf = false;
  private _dr = false;
  private _ds: AmapDiagnosticResult | null = null;
  private _ni = "";
  private _nc: CoordType = "auto";
  private _ic: HaAmapIntegrationConfig | null = null;
  private _if = false;

  private _fm: HaConfigForm = getHaAmapCardConfigForm();
  private _sc: HaFormSchema[] = stripEntities(this._fm.schema);
  private _lr?: HaAmapCardConfig;
  private _fd: HaAmapCardConfig = { type: DEFAULT_CARD_TYPE };
  private _ps = 0;
  private _pt?: number;
  private _dq = 0;

  setConfig(config: HaAmapCardConfig): void {
    const src = config && typeof config === "object" ? config : {};
    const next: HaAmapCardConfig = {
      ...src,
      type: typeof src.type === "string" && src.type.trim() ? src.type.trim() : DEFAULT_CARD_TYPE,
    };
    if (Array.isArray(src.entities)) {
      next.entities = cloneEnts(src.entities);
    }
    if (src.default_layers && typeof src.default_layers === "object") {
      next.default_layers = { ...src.default_layers };
    }
    this._c = next;
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this._pb();
    void this._pi();
  }

  protected updated(changed: Map<string, unknown>): void {
    if (changed.has("hass") && this.hass?.callWS && !this._if) {
      void this._pi();
    }
  }

  private async _pi(): Promise<void> {
    if (this._if || !this.hass?.callWS) {
      return;
    }
    this._if = true;
    const cfg = await fetchIntegrationConfig(this.hass);
    if (this.isConnected) {
      this._ic = cfg;
    }
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._ps += 1;
    this._cp();
  }

  private _cp(): void {
    if (this._pt !== undefined) {
      window.clearTimeout(this._pt);
      this._pt = undefined;
    }
  }

  private async _pb(): Promise<void> {
    if (typeof customElements === "undefined") {
      this._hf = false;
      return;
    }
    if (customElements.get("ha-form")) {
      this._hf = true;
      return;
    }
    this._hf = false;
    if (typeof window === "undefined" || typeof window.loadCardHelpers !== "function") {
      return;
    }
    const seq = ++this._ps;
    try {
      await Promise.race([
        Promise.resolve(window.loadCardHelpers()),
        new Promise<void>((resolve) => {
          this._pt = window.setTimeout(resolve, 300);
        }),
      ]);
    } catch {
      // Keep standard fallback inputs when helpers do not load.
    } finally {
      this._cp();
    }
    if (this.isConnected && seq === this._ps) {
      this._hf = Boolean(customElements.get("ha-form"));
    }
  }

  private _dt(): HaAmapCardConfig {
    if (this._lr !== this._c) {
      const { entities: _, ...rest } = this._c;
      this._lr = this._c;
      this._fd = rest;
    }
    return this._fd;
  }

  private _em(next: HaAmapCardConfig): void {
    this._c = next;
    this.dispatchEvent(new CustomEvent<{ config: HaAmapCardConfig }>("config-changed", { detail: { config: next }, bubbles: true, composed: true }));
  }

  private _of(e: Event): void {
    e.stopPropagation();
    const val = (e as CustomEvent<{ value?: HaAmapCardConfig }>).detail?.value;
    if (!val || typeof val !== "object") {
      return;
    }
    const next: HaAmapCardConfig = {
      ...val,
      type: typeof val.type === "string" && val.type.trim() ? val.type.trim() : this._c.type || DEFAULT_CARD_TYPE,
    };
    if (this._c.entities !== undefined) {
      next.entities = cloneEnts(this._c.entities);
    }
    this._em(next);
  }

  private _ss(f: StrKey, raw: string, trim: boolean): void {
    const val = trim ? raw.trim() : raw;
    if (trim && !val && (f === "service_host" || f === "dark_map_style" || f === "light_map_style")) {
      if (this._c[f] !== undefined) {
        const next = { ...this._c };
        delete next[f];
        this._em(next);
      }
      return;
    }
    if (this._c[f] !== val) {
      this._em({ ...this._c, [f]: val });
    }
  }

  private _sn(f: NumKey, raw: string, min: number, max: number): void {
    const n = Number(raw.trim());
    if (!raw.trim() || !Number.isFinite(n)) {
      return;
    }
    const val = Math.max(min, Math.min(max, Math.round(n)));
    if (this._c[f] !== val) {
      this._em({ ...this._c, [f]: val });
    }
  }

  private _sc2(id: string, coord: CoordType): void {
    this._em({ ...this._c, entities: normEnts(this._c.entities).map((x) => (x.entity === id ? { ...x, coord_type: coord } : x)) });
  }

  private _ae(): void {
    const id = this._ni.trim();
    if (!id) {
      return;
    }
    const list = normEnts(this._c.entities);
    const idx = list.findIndex((x) => x.entity === id);
    const next = idx >= 0 ? list.map((x, i) => (i === idx ? { ...x, coord_type: this._nc } : x)) : [...list, { entity: id, coord_type: this._nc }];
    this._ni = "";
    this._nc = "auto";
    this._em({ ...this._c, entities: next });
  }

  private async _rdg(): Promise<void> {
    const seq = ++this._dq;
    this._dr = true;
    const runner = this.diagnosticRunner ?? runAmapConnectivityDiagnostic;
    const eff = mergeIntegrationWithCardConfig(this._ic, this._c);
    const useLight =
      eff.theme_mode === "light" ||
      (eff.theme_mode !== "dark" && this.hass?.themes?.darkMode === false && !eff.dark_map_style);
    try {
      const res = await runner({
        amapKey: eff.amap_key ?? "",
        securityJsCode: eff.security_js_code,
        serviceHost: eff.service_host,
        mapStyle: useLight ? (eff.light_map_style ?? DEFAULT_LIGHT_MAP_STYLE) : (eff.dark_map_style ?? DEFAULT_DARK_MAP_STYLE),
      });
      if (seq === this._dq) {
        this._ds = res;
      }
    } catch (err) {
      if (seq === this._dq) {
        this._ds = classifyAmapDiagnosticError(err);
      }
    } finally {
      if (seq === this._dq) {
        this._dr = false;
      }
    }
  }

  private _rf() {
    return html`
      <div class="sec" data-editor-mode="fallback">
        <h4 class="st">高德与卡片配置</h4>
        <div class="gr">
          ${TEXT_FIELDS.map(
            ([f, lbl, pw, ph]) => html`
              <label class="fl">
                <span>${lbl}</span>
                <input
                  type=${pw ? "password" : "text"}
                  data-field=${f}
                  placeholder=${ph || nothing}
                  .value=${this._c[f] ?? ""}
                  @input=${(e: Event) => this._ss(f, (e.target as HTMLInputElement).value, false)}
                  @change=${(e: Event) => this._ss(f, (e.target as HTMLInputElement).value, true)}
                />
              </label>
            `,
          )}
          ${SELECT_FIELDS.map(([f, def, opts]) => {
            const cur = (this._c[f] as ThemeMode | ViewMode | undefined) ?? def;
            return html`
              <label class="fl">
                <span>${f}</span>
                <select
                  data-field=${f}
                  .value=${cur}
                  @change=${(e: Event) => this._em({ ...this._c, [f]: (e.target as HTMLSelectElement).value })}
                >
                  ${opts.map((v) => html`<option value=${v} ?selected=${cur === v}>${v}</option>`)}
                </select>
              </label>
            `;
          })}
          ${NUM_FIELDS.map(
            ([f, def, min, max, step]) => html`
              <label class="fl">
                <span>${f}</span>
                <input
                  type="number"
                  min=${min}
                  max=${max}
                  step=${step}
                  data-field=${f}
                  .value=${String(this._c[f] ?? def)}
                  @input=${(e: Event) => this._sn(f, (e.target as HTMLInputElement).value, min, max)}
                  @change=${(e: Event) => this._sn(f, (e.target as HTMLInputElement).value, min, max)}
                />
              </label>
            `,
          )}
        </div>
        <div class="cks">
          ${BOOL_FIELDS.map(
            ([f, def]) => html`
              <label class="ck">
                <input
                  type="checkbox"
                  data-field=${f}
                  .checked=${this._c[f] ?? def}
                  @change=${(e: Event) => {
                    const checked = (e.target as HTMLInputElement).checked;
                    if (this._c[f] !== checked) {
                      this._em({ ...this._c, [f]: checked });
                    }
                  }}
                />
                <span>${f}</span>
              </label>
            `,
          )}
        </div>
      </div>
    `;
  }

  private _re() {
    const ents = normEnts(this._c.entities);
    const states = this.hass?.states ?? {};
    const cands = Object.keys(states)
      .filter((id) => id.startsWith("person.") || id.startsWith("device_tracker.") || id.startsWith("zone."))
      .sort();

    return html`
      <div class="sec" data-section="entity-overrides">
        <h4 class="st">实体坐标系 (entities.coord_type)</h4>
        ${ents.length > 0
          ? html`
              <div class="el">
                ${ents.map((item) => {
                  const fn = states[item.entity]?.attributes?.friendly_name;
                  const title = item.name?.trim() || (typeof fn === "string" && fn.trim() ? fn.trim() : item.entity);
                  const cur: CoordType = item.coord_type ?? "auto";
                  return html`
                    <div class="er" data-entity-override=${item.entity}>
                      <div class="em"><span class="en">${title}</span><span class="ei">${item.entity}</span></div>
                      <select
                        data-entity-coord=${item.entity}
                        .value=${cur}
                        @change=${(e: Event) => this._sc2(item.entity, (e.target as HTMLSelectElement).value as CoordType)}
                      >
                        ${COORDS.map(([v, l]) => html`<option value=${v} ?selected=${cur === v}>${l}</option>`)}
                      </select>
                      <button
                        type="button"
                        class="ib"
                        data-action="remove-entity-override"
                        data-entity=${item.entity}
                        aria-label=${`移除 ${item.entity}`}
                        @click=${() => this._em({ ...this._c, entities: normEnts(this._c.entities).filter((x) => x.entity !== item.entity) })}
                      >
                        ${renderCardIcon("delete", 16)}
                      </button>
                    </div>
                  `;
                })}
              </div>
            `
          : html`<p class="sh">未配置单实体覆盖，可在下方添加。</p>`}
        <div class=${cands.length > 0 ? "ea wp" : "ea"}>
          ${cands.length > 0
            ? html`
                <select
                  data-control="entity-select"
                  .value=${this._ni}
                  @change=${(e: Event) => {
                    this._ni = (e.target as HTMLSelectElement).value;
                  }}
                >
                  <option value="">选择实体...</option>
                  ${cands.map((id) => html`<option value=${id} ?selected=${this._ni === id}>${id}</option>`)}
                </select>
              `
            : nothing}
          <input
            type="text"
            data-control="entity-input"
            placeholder="person.xxx / device_tracker.xxx"
            .value=${this._ni}
            @input=${(e: Event) => {
              this._ni = (e.target as HTMLInputElement).value;
            }}
          />
          <select
            data-control="new-coord-type"
            .value=${this._nc}
            @change=${(e: Event) => {
              this._nc = (e.target as HTMLSelectElement).value as CoordType;
            }}
          >
            ${COORDS.map(([v, l]) => html`<option value=${v} ?selected=${this._nc === v}>${l}</option>`)}
          </select>
          <button type="button" data-action="add-entity-override" ?disabled=${!this._ni.trim()} @click=${this._ae}>添加</button>
        </div>
      </div>
    `;
  }

  private _rd() {
    const r = this._ds;
    const inherited = Boolean(this._ic?.configured && !this._c.amap_key?.trim());
    return html`
      <div class="sec" data-section="diagnostics">
        <h4 class="st">高德连通性诊断</h4>
        ${inherited
          ? html`
              <div class="dr info" data-integration-inherited="true">
                <div class="dd">已自动继承 HA AMap 集成全局配置，留空即可；在下方填写将仅覆盖此卡片。</div>
              </div>
            `
          : nothing}
        <div>
          <button type="button" data-action="test-amap" ?disabled=${this._dr} @click=${this._rdg}>
            ${this._dr ? "测试中..." : "测试高德 Key 与样式连通性"}
          </button>
        </div>
        ${r
          ? html`
              <div class="dr ${r.ok ? "ok" : "error"}" data-diagnostic-status=${r.ok ? "ok" : "error"} data-diagnostic-code=${r.code}>
                <div class="dh">${renderCardIcon(r.ok ? "check" : "alert", 16)}<span class="dc">${r.code}</span><span>${r.title}</span></div>
                <div class="dd">${r.detail}</div>
              </div>
            `
          : nothing}
      </div>
    `;
  }

  protected render() {
    return html`
      ${this._hf
        ? html`
            <ha-form
              data-editor-mode="ha-form"
              .hass=${this.hass}
              .data=${this._dt()}
              .schema=${this._sc}
              .computeLabel=${this._fm.computeLabel}
              .computeHelper=${this._fm.computeHelper}
              @value-changed=${this._of}
            ></ha-form>
          `
        : this._rf()}
      ${this._re()}
      ${this._rd()}
    `;
  }
}

/** Adds the ha-amap-card-editor custom element to customElements. */
export function registerHaAmapCardEditor(): void {
  if (typeof customElements !== "undefined" && !customElements.get("ha-amap-card-editor")) {
    customElements.define("ha-amap-card-editor", HaAmapCardEditor);
  }
}

registerHaAmapCardEditor();

declare global {
  interface HTMLElementTagNameMap {
    "ha-amap-card-editor": HaAmapCardEditor;
  }
}
