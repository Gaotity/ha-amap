import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AMAP_ERROR_GUIDANCE,
  classifyAmapDiagnosticError,
  runAmapConnectivityDiagnostic,
} from "../../src/editor/amap-diagnostics";
import {
  HaAmapCardEditor,
  registerHaAmapCardEditor,
} from "../../src/editor/ha-amap-card-editor";
import type { HaAmapCardConfig, HaFormSchema, HomeAssistant } from "../../src/types/config";

function collectSchemaFieldNames(entries: HaFormSchema[]): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    if ("type" in entry && entry.type === "expandable") {
      names.push(...collectSchemaFieldNames(entry.schema));
    } else {
      names.push(entry.name);
    }
  }
  return names;
}

class MockHaForm extends HTMLElement {
  hass?: HomeAssistant;
  data?: unknown;
  schema?: HaFormSchema[];
  computeLabel?: unknown;
  computeHelper?: unknown;
}

function ensureMockHaFormDefined(): void {
  if (!customElements.get("ha-form")) {
    customElements.define("ha-form", MockHaForm);
  }
}

describe("amap-diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("provides guidance for core AMap error codes and classifies JSON, Error, and string inputs", () => {
    const codes = ["10001", "10002", "10003", "10004", "10006", "10008", "10009", "10012"] as const;
    for (const code of codes) {
      expect(AMAP_ERROR_GUIDANCE[code].code).toBe(code);
      expect(AMAP_ERROR_GUIDANCE[code].detail.length).toBeGreaterThan(5);
    }

    expect(AMAP_ERROR_GUIDANCE["10006"].detail).toContain("白名单");
    expect(AMAP_ERROR_GUIDANCE["10008"].detail).toContain("securityJsCode");
    expect(AMAP_ERROR_GUIDANCE["10009"].detail).toContain("Web端(JS API)");

    const fromJson = classifyAmapDiagnosticError({
      status: "0",
      info: "INVALID_USER_DOMAIN",
      infocode: "10006",
    });
    expect(fromJson.ok).toBe(false);
    expect(fromJson.code).toBe("10006");
    expect(fromJson.detail).toContain("白名单");

    const fromJsonString = classifyAmapDiagnosticError(
      JSON.stringify({ status: "0", info: "USERKEY_PLAT_NOMATCH", infocode: "10009" }),
    );
    expect(fromJsonString.ok).toBe(false);
    expect(fromJsonString.code).toBe("10009");

    const fromError = classifyAmapDiagnosticError(new Error("Request failed with 10008 INVALID_USER_SCODE"));
    expect(fromError.ok).toBe(false);
    expect(fromError.code).toBe("10008");

    const fromInfoOnly = classifyAmapDiagnosticError("DAILY_QUERY_OVER_LIMIT");
    expect(fromInfoOnly.ok).toBe(false);
    expect(fromInfoOnly.code).toBe("10003");

    const from10002 = classifyAmapDiagnosticError({ status: "0", info: "SERVICE_NOT_AVAILABLE", infocode: "10002" });
    expect(from10002.code).toBe("10002");

    const from10012 = classifyAmapDiagnosticError({ status: "0", info: "INSUFFICIENT_PRIVILEGES", infocode: "10012" });
    expect(from10012.code).toBe("10012");

    const fromAbort = classifyAmapDiagnosticError(new DOMException("Aborted", "AbortError"));
    expect(fromAbort.code).toBe("TIMEOUT");

    const fromNet = classifyAmapDiagnosticError(new TypeError("Failed to fetch"));
    expect(fromNet.code).toBe("NETWORK_ERROR");
  });

  it("handles HTTP errors when body is non-JSON", async () => {
    const res = await runAmapConnectivityDiagnostic({
      amapKey: "k1",
      fetchImpl: async () => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("HTTP_502");
  });

  it("fails locally without calling fetch when amapKey is empty or mapStyle is invalid", async () => {
    const fetchSpy = vi.fn<typeof fetch>();

    const emptyKeyRes = await runAmapConnectivityDiagnostic({
      amapKey: "   ",
      fetchImpl: fetchSpy,
    });
    expect(emptyKeyRes.ok).toBe(false);
    expect(emptyKeyRes.code).toBe("EMPTY_KEY");
    expect(fetchSpy).not.toHaveBeenCalled();

    const badStyleRes = await runAmapConnectivityDiagnostic({
      amapKey: "valid-key",
      mapStyle: "mapbox://styles/dark",
      fetchImpl: fetchSpy,
    });
    expect(badStyleRes.ok).toBe(false);
    expect(badStyleRes.code).toBe("INVALID_STYLE");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["10001", "INVALID_USER_KEY"],
    ["10003", "DAILY_QUERY_OVER_LIMIT"],
    ["10004", "ACCESS_TOO_FREQUENT"],
    ["10006", "INVALID_USER_DOMAIN"],
    ["10008", "INVALID_USER_SCODE"],
    ["10009", "USERKEY_PLAT_NOMATCH"],
  ])("classifies probe error response infocode %s (%s)", async (infocode, info) => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ status: "0", info, infocode }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await runAmapConnectivityDiagnostic({
      amapKey: "test-key",
      securityJsCode: "test-scode",
      serviceHost: "/__mock_amap_diag/",
      mapStyle: "amap://styles/darkblue",
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "/__mock_amap_diag/v4/map/styles?key=test-key&jscode=test-scode&styleid=darkblue",
    );
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(result.ok).toBe(false);
    expect(result.code).toBe(infocode);
    expect(result.info).toBe(info);
  });

  it("handles 200 OK with and without security config and handles network timeout", async () => {
    const okWithSecurity = await runAmapConnectivityDiagnostic({
      amapKey: "k1",
      securityJsCode: "s1",
      fetchImpl: async (url) => {
        expect(String(url)).toBe(
          "https://webapi.amap.com/v4/map/styles?key=k1&jscode=s1&styleid=dark",
        );
        return new Response("{}", { status: 200 });
      },
    });
    expect(okWithSecurity.ok).toBe(true);
    expect(okWithSecurity.code).toBe("10000");
    expect(okWithSecurity.detail).toContain("响应正常");

    const okKeyOnly = await runAmapConnectivityDiagnostic({
      amapKey: "k1",
      fetchImpl: async () => new Response("style-ok", { status: 200 }),
    });
    expect(okKeyOnly.ok).toBe(true);
    expect(okKeyOnly.code).toBe("10000");
    expect(okKeyOnly.detail).toContain("建议填写 securityJsCode");

    vi.useFakeTimers();
    const hungFetch = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const timeoutPromise = runAmapConnectivityDiagnostic({
      amapKey: "k1",
      fetchImpl: hungFetch,
      timeoutMs: 250,
    });
    await vi.advanceTimersByTimeAsync(250);
    const timeoutResult = await timeoutPromise;
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.code).toBe("TIMEOUT");
  });
});

describe("ha-amap-card-editor", () => {
  let mounted: HaAmapCardEditor[] = [];

  beforeEach(() => {
    registerHaAmapCardEditor();
  });

  afterEach(() => {
    for (const el of mounted) {
      el.remove();
    }
    mounted = [];
    delete window.loadCardHelpers;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createEditor(config?: HaAmapCardConfig, hass?: HomeAssistant): HaAmapCardEditor {
    const editor = document.createElement("ha-amap-card-editor") as HaAmapCardEditor;
    if (hass) {
      editor.hass = hass;
    }
    if (config) {
      editor.setConfig(config);
    }
    document.body.appendChild(editor);
    mounted.push(editor);
    return editor;
  }

  function mockMissingHaForm(): void {
    const origGet = customElements.get.bind(customElements);
    vi.spyOn(customElements, "get").mockImplementation((name: string) =>
      name === "ha-form" ? undefined : origGet(name),
    );
  }

  it("renders native fallback inputs when ha-form and loadCardHelpers are missing or rejecting", async () => {
    mockMissingHaForm();
    window.loadCardHelpers = vi.fn(async () => {
      throw new Error("helpers unavailable");
    });

    const editor = createEditor({
      type: "custom:ha-amap-card",
      amap_key: "initial-key",
      security_js_code: "secret-code",
      enable_geocoder: false,
    });
    await editor.updateComplete;
    await Promise.resolve();
    await editor.updateComplete;

    const root = editor.shadowRoot!;
    expect(root.querySelector('[data-editor-mode="fallback"]')).not.toBeNull();
    expect(root.querySelector('[data-editor-mode="ha-form"]')).toBeNull();

    const keyInput = root.querySelector<HTMLInputElement>('input[data-field="amap_key"]')!;
    const scodeInput = root.querySelector<HTMLInputElement>('input[data-field="security_js_code"]')!;
    const themeSelect = root.querySelector<HTMLSelectElement>('select[data-field="theme_mode"]')!;
    const darkStyleInput = root.querySelector<HTMLInputElement>('input[data-field="dark_map_style"]')!;
    const lightStyleInput = root.querySelector<HTMLInputElement>('input[data-field="light_map_style"]')!;
    const viewSelect = root.querySelector<HTMLSelectElement>('select[data-field="view_mode"]')!;
    const showAllChk = root.querySelector<HTMLInputElement>('input[data-field="show_all"]')!;
    const autoFitChk = root.querySelector<HTMLInputElement>('input[data-field="auto_fit"]')!;
    const clusterChk = root.querySelector<HTMLInputElement>('input[data-field="cluster_markers"]')!;
    const hoursInput = root.querySelector<HTMLInputElement>('input[data-field="hours_to_show"]')!;
    const geocoderChk = root.querySelector<HTMLInputElement>('input[data-field="enable_geocoder"]')!;
    const gridInput = root.querySelector<HTMLInputElement>('input[data-field="geocoder_grid_meters"]')!;
    const capInput = root.querySelector<HTMLInputElement>('input[data-field="geocoder_daily_cap"]')!;
    const hostInput = root.querySelector<HTMLInputElement>('input[data-field="service_host"]')!;

    expect(keyInput.value).toBe("initial-key");
    expect(scodeInput.type).toBe("password");
    expect(scodeInput.value).toBe("secret-code");
    expect(themeSelect.value).toBe("auto");
    expect(darkStyleInput).not.toBeNull();
    expect(lightStyleInput).not.toBeNull();
    expect(viewSelect.value).toBe("2D");
    expect(showAllChk.checked).toBe(true);
    expect(autoFitChk.checked).toBe(true);
    expect(clusterChk.checked).toBe(true);
    expect(hoursInput.value).toBe("24");
    expect(geocoderChk.checked).toBe(false);
    expect(gridInput.value).toBe("100");
    expect(capInput.value).toBe("100");
    expect(hostInput).not.toBeNull();

    const emitted: HaAmapCardConfig[] = [];
    editor.addEventListener("config-changed", (ev) => {
      emitted.push((ev as CustomEvent<{ config: HaAmapCardConfig }>).detail.config);
    });

    keyInput.value = "updated-key";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(emitted.at(-1)?.amap_key).toBe("updated-key");

    themeSelect.value = "dark";
    themeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.theme_mode).toBe("dark");

    viewSelect.value = "3D";
    viewSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.view_mode).toBe("3D");

    hoursInput.value = "12";
    hoursInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.hours_to_show).toBe(12);

    geocoderChk.checked = true;
    geocoderChk.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.enable_geocoder).toBe(true);

    gridInput.value = "250";
    gridInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.geocoder_grid_meters).toBe(250);

    capInput.value = "150";
    capInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(emitted.at(-1)?.geocoder_daily_cap).toBe(150);

    hostInput.value = "/_AMapService";
    hostInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(emitted.at(-1)?.service_host).toBe("/_AMapService");
  });

  it("keeps fallback mode when loadCardHelpers exceeds 300ms timeout", async () => {
    vi.useFakeTimers();
    mockMissingHaForm();
    window.loadCardHelpers = vi.fn(() => new Promise(() => {}));

    const editor = createEditor({ amap_key: "k" });
    await editor.updateComplete;
    await vi.advanceTimersByTimeAsync(350);
    await editor.updateComplete;

    expect(editor.shadowRoot!.querySelector('[data-editor-mode="fallback"]')).not.toBeNull();
    expect(editor.shadowRoot!.querySelector('[data-editor-mode="ha-form"]')).toBeNull();
  });

  it("renders ha-form mode excluding entities from schema and emits config-changed while preserving entities", async () => {
    ensureMockHaFormDefined();
    const initialEntities = [
      {
        entity: "person.alice",
        name: "Alice",
        coord_type: "wgs84" as const,
        focus_zoom: 16,
        label_mode: "name" as const,
      },
    ];
    const editor = createEditor({
      type: "custom:ha-amap-card",
      amap_key: "key-1",
      entities: initialEntities,
    });
    await editor.updateComplete;

    const haForm = editor.shadowRoot!.querySelector<MockHaForm>('ha-form[data-editor-mode="ha-form"]')!;
    expect(haForm).not.toBeNull();
    const schemaNames = collectSchemaFieldNames(haForm.schema ?? []);
    expect(schemaNames).not.toContain("entities");
    expect(schemaNames).toContain("amap_key");

    const emitted: HaAmapCardConfig[] = [];
    editor.addEventListener("config-changed", (ev) => {
      emitted.push((ev as CustomEvent<{ config: HaAmapCardConfig }>).detail.config);
    });

    haForm.dispatchEvent(
      new CustomEvent("value-changed", {
        detail: {
          value: {
            ...(haForm.data as Record<string, unknown>),
            amap_key: "key-2",
          },
        },
        bubbles: true,
      }),
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.amap_key).toBe("key-2");
    expect(emitted[0]?.entities).toEqual(initialEntities);
  });

  it("switches to ha-form when loadCardHelpers registers ha-form before timeout", async () => {
    ensureMockHaFormDefined();
    let haFormRegistered = false;
    const origGet = customElements.get.bind(customElements);
    vi.spyOn(customElements, "get").mockImplementation((name: string) => {
      if (name === "ha-form") {
        return haFormRegistered ? origGet("ha-form") : undefined;
      }
      return origGet(name);
    });

    window.loadCardHelpers = vi.fn(async () => {
      haFormRegistered = true;
      return {};
    });

    const editor = createEditor({ amap_key: "k" });
    await editor.updateComplete;
    await Promise.resolve();
    await Promise.resolve();
    await editor.updateComplete;

    expect(editor.shadowRoot!.querySelector('ha-form[data-editor-mode="ha-form"]')).not.toBeNull();
  });

  it("adds, updates, and removes per-entity coord_type while preserving extra entity fields", async () => {
    mockMissingHaForm();
    const hass: HomeAssistant = {
      states: {
        "person.alice": {
          entity_id: "person.alice",
          state: "home",
          attributes: { friendly_name: "Alice" },
          last_changed: "2026-12-15T00:00:00Z",
          last_updated: "2026-12-15T00:00:00Z",
        },
        "device_tracker.car": {
          entity_id: "device_tracker.car",
          state: "not_home",
          attributes: { friendly_name: "Car" },
          last_changed: "2026-12-15T00:00:00Z",
          last_updated: "2026-12-15T00:00:00Z",
        },
        "zone.home": {
          entity_id: "zone.home",
          state: "zoning",
          attributes: { friendly_name: "家" },
          last_changed: "2026-12-15T00:00:00Z",
          last_updated: "2026-12-15T00:00:00Z",
        },
        "light.kitchen": {
          entity_id: "light.kitchen",
          state: "on",
          attributes: { friendly_name: "Kitchen" },
          last_changed: "2026-12-15T00:00:00Z",
          last_updated: "2026-12-15T00:00:00Z",
        },
      },
    };

    const frozenConfig = Object.freeze({
      type: "custom:ha-amap-card",
      amap_key: "k",
      entities: Object.freeze([
        Object.freeze({
          entity: "device_tracker.car",
          name: "My Car",
          coord_type: "wgs84" as const,
          focus_zoom: 16,
          label_mode: "name" as const,
        }),
      ]),
    }) as HaAmapCardConfig;

    const editor = createEditor(frozenConfig, hass);
    await editor.updateComplete;

    const root = editor.shadowRoot!;
    const entitySelect = root.querySelector<HTMLSelectElement>('select[data-control="entity-select"]')!;
    const optionValues = Array.from(entitySelect.options).map((o) => o.value);
    expect(optionValues).toContain("person.alice");
    expect(optionValues).toContain("zone.home");
    expect(optionValues).not.toContain("light.kitchen");

    const emitted: HaAmapCardConfig[] = [];
    editor.addEventListener("config-changed", (ev) => {
      emitted.push((ev as CustomEvent<{ config: HaAmapCardConfig }>).detail.config);
    });

    // Update one item coord_type and keep name, focus_zoom, and label_mode.
    const carSelect = root.querySelector<HTMLSelectElement>('select[data-entity-coord="device_tracker.car"]')!;
    carSelect.value = "bd09";
    carSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await editor.updateComplete;

    expect(emitted.at(-1)?.entities).toEqual([
      {
        entity: "device_tracker.car",
        name: "My Car",
        coord_type: "bd09",
        focus_zoom: 16,
        label_mode: "name",
      },
    ]);

    // Add a new entity item with the entity-select and coord_type controls.
    const newCoordSelect = root.querySelector<HTMLSelectElement>('select[data-control="new-coord-type"]')!;
    const addBtn = root.querySelector<HTMLButtonElement>('button[data-action="add-entity-override"]')!;

    entitySelect.value = "person.alice";
    entitySelect.dispatchEvent(new Event("change", { bubbles: true }));
    newCoordSelect.value = "gcj02";
    newCoordSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await editor.updateComplete;

    addBtn.click();
    await editor.updateComplete;

    expect(emitted.at(-1)?.entities).toEqual([
      {
        entity: "device_tracker.car",
        name: "My Car",
        coord_type: "bd09",
        focus_zoom: 16,
        label_mode: "name",
      },
      {
        entity: "person.alice",
        coord_type: "gcj02",
      },
    ]);

    // Add another entity item with the manual entity-input control.
    const entityInput = root.querySelector<HTMLInputElement>('input[data-control="entity-input"]')!;
    entityInput.value = "device_tracker.manual";
    entityInput.dispatchEvent(new Event("input", { bubbles: true }));
    newCoordSelect.value = "wgs84";
    newCoordSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await editor.updateComplete;
    addBtn.click();
    await editor.updateComplete;

    expect(emitted.at(-1)?.entities).toEqual([
      {
        entity: "device_tracker.car",
        name: "My Car",
        coord_type: "bd09",
        focus_zoom: 16,
        label_mode: "name",
      },
      {
        entity: "person.alice",
        coord_type: "gcj02",
      },
      {
        entity: "device_tracker.manual",
        coord_type: "wgs84",
      },
    ]);

    // Remove an item from the list.
    const removeCarBtn = root.querySelector<HTMLButtonElement>(
      'button[data-action="remove-entity-override"][data-entity="device_tracker.car"]',
    )!;
    removeCarBtn.click();
    await editor.updateComplete;

    expect(emitted.at(-1)?.entities).toEqual([
      {
        entity: "person.alice",
        coord_type: "gcj02",
      },
      {
        entity: "device_tracker.manual",
        coord_type: "wgs84",
      },
    ]);
  });

  it("runs diagnostic check on button click and renders 10006, 10008, 10009, and OK states", async () => {
    mockMissingHaForm();
    const editor = createEditor({
      type: "custom:ha-amap-card",
      amap_key: "test-key",
      security_js_code: "test-scode",
    });

    const cases: Array<{ code: string; info: string; ok: boolean }> = [
      { code: "10006", info: "INVALID_USER_DOMAIN", ok: false },
      { code: "10008", info: "INVALID_USER_SCODE", ok: false },
      { code: "10009", info: "USERKEY_PLAT_NOMATCH", ok: false },
      { code: "10000", info: "OK", ok: true },
    ];

    for (const c of cases) {
      editor.diagnosticRunner = vi.fn(async () => {
        if (c.ok) {
          return {
            ok: true,
            code: "10000",
            info: "OK",
            title: "高德 Key 与样式连通正常",
            detail: "Web 端 Key 与安全配置响应正常。",
          };
        }
        return classifyAmapDiagnosticError({ status: "0", info: c.info, infocode: c.code });
      });

      await editor.updateComplete;
      const btn = editor.shadowRoot!.querySelector<HTMLButtonElement>('button[data-action="test-amap"]')!;
      btn.click();
      await Promise.resolve();
      await Promise.resolve();
      await editor.updateComplete;

      const statusBox = editor.shadowRoot!.querySelector<HTMLElement>("[data-diagnostic-status]")!;
      expect(statusBox).not.toBeNull();
      expect(statusBox.getAttribute("data-diagnostic-status")).toBe(c.ok ? "ok" : "error");
      expect(statusBox.textContent).toContain(c.code);
      if (c.code === "10006") {
        expect(statusBox.textContent).toContain("白名单");
      } else if (c.code === "10008") {
        expect(statusBox.textContent).toContain("securityJsCode");
      } else if (c.code === "10009") {
        expect(statusBox.textContent).toContain("Web端(JS API)");
      }
    }
  });
});
