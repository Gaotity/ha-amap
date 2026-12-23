import { afterEach, describe, expect, it, vi } from "vitest";
import { mapInitCircuitBreaker } from "../../src/amap/circuit-breaker";
import { AmapMapRenderer } from "../../src/amap/map-renderer";
import {
  resetIntegrationConfigCache,
  type HaAmapIntegrationConfig,
} from "../../src/data/integration-config";
import { registerHaAmapCard, type HaAmapCard } from "../../src/ha-amap-card";
import { registerHaAmapPanel, type HaAmapPanel } from "../../src/ha-amap-panel";
import type { HomeAssistant } from "../../src/types/config";

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeHass(overrides: Partial<HomeAssistant> = {}): HomeAssistant {
  return {
    states: {},
    themes: { darkMode: true },
    user: { id: "u1", is_admin: true },
    config: { state: "RUNNING" },
    connected: true,
    ...overrides,
  };
}

const VALID_INTEGRATION_CFG: HaAmapIntegrationConfig = {
  configured: true,
  amap_key: "synthetic-key",
  security_js_code: "",
  service_host: "/_AMapService",
  use_proxy: true,
  sidebar_title: "测试地图",
  enable_road_snap: false,
  enable_zone_edit: true,
};

describe("HaAmapPanel reconnect and startup guards", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    resetIntegrationConfigCache();
    mapInitCircuitBreaker.manualReset();
    vi.restoreAllMocks();
  });

  it("defers ha_amap/config while disconnected and recovers on reconnect", async () => {
    registerHaAmapCard();
    registerHaAmapPanel();
    vi.spyOn(AmapMapRenderer.prototype, "init").mockResolvedValue(false);
    const callWS = vi.fn().mockResolvedValue(VALID_INTEGRATION_CFG);
    const panel = document.createElement("ha-amap-panel") as HaAmapPanel;
    document.body.appendChild(panel);

    panel.panel = { title: "测试地图", config: { entry_id: "e1", version: "0.7.9" } };
    panel.hass = makeHass({ connected: false, callWS });
    await panel.updateComplete;
    await flushAsync();

    expect(callWS).not.toHaveBeenCalled();
    expect(panel.shadowRoot?.querySelector('[data-panel-state="loading"]')).not.toBeNull();

    panel.hass = makeHass({ connected: true, callWS });
    await flushAsync();
    await panel.updateComplete;

    expect(callWS).toHaveBeenCalledTimes(1);
    expect(callWS).toHaveBeenCalledWith({ type: "ha_amap/config" });
    expect(panel.shadowRoot?.querySelector("ha-amap-card")).not.toBeNull();
  });

  it("coalesces hass-before-panel into one ha_amap/config request", async () => {
    registerHaAmapCard();
    registerHaAmapPanel();
    vi.spyOn(AmapMapRenderer.prototype, "init").mockResolvedValue(false);
    const callWS = vi.fn().mockResolvedValue(VALID_INTEGRATION_CFG);
    const panel = document.createElement("ha-amap-panel") as HaAmapPanel;
    document.body.appendChild(panel);

    panel.hass = makeHass({ connected: true, callWS });
    panel.panel = { title: "测试地图", config: { entry_id: "e1", version: "0.7.9" } };
    await flushAsync();
    await panel.updateComplete;

    expect(callWS).toHaveBeenCalledTimes(1);
    expect(callWS).toHaveBeenCalledWith({ type: "ha_amap/config" });
  });

  it("recovers from an error on reconnect, on RUNNING transition, and via retry button", async () => {
    registerHaAmapCard();
    registerHaAmapPanel();
    vi.spyOn(AmapMapRenderer.prototype, "init").mockResolvedValue(false);
    const callWS = vi
      .fn()
      .mockResolvedValueOnce({ configured: false } satisfies HaAmapIntegrationConfig)
      .mockResolvedValueOnce(VALID_INTEGRATION_CFG);
    const panel = document.createElement("ha-amap-panel") as HaAmapPanel;
    document.body.appendChild(panel);

    panel.panel = { title: "测试地图", config: { entry_id: "e1", version: "0.7.9" } };
    panel.hass = makeHass({ connected: true, config: { state: "STARTING" }, callWS });
    await flushAsync();
    await panel.updateComplete;

    expect(callWS).toHaveBeenCalledTimes(1);
    expect(panel.shadowRoot?.querySelector('[data-panel-state="error"]')).not.toBeNull();
    expect(panel.shadowRoot?.querySelector('[data-action="retry-load"]')).not.toBeNull();

    panel.hass = makeHass({ connected: true, config: { state: "RUNNING" }, callWS });
    await flushAsync();
    await panel.updateComplete;

    expect(callWS).toHaveBeenCalledTimes(2);
    expect(panel.shadowRoot?.querySelector("ha-amap-card")).not.toBeNull();

    const retryWS = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(VALID_INTEGRATION_CFG);
    const panel2 = document.createElement("ha-amap-panel") as HaAmapPanel;
    document.body.appendChild(panel2);
    panel2.panel = { title: "测试地图", config: { entry_id: "e2", version: "0.7.9" } };
    panel2.hass = makeHass({ connected: true, callWS: retryWS });
    await flushAsync();
    await panel2.updateComplete;

    expect(retryWS).toHaveBeenCalledTimes(1);
    const retryBtn = panel2.shadowRoot?.querySelector('[data-action="retry-load"]') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    retryBtn?.click();
    await flushAsync();
    await panel2.updateComplete;
    expect(retryWS).toHaveBeenCalledTimes(2);

    panel2.hass = makeHass({ connected: false, callWS: retryWS });
    await flushAsync();
    panel2.hass = makeHass({ connected: true, callWS: retryWS });
    await flushAsync();
    await panel2.updateComplete;
    expect(retryWS).toHaveBeenCalledTimes(3);
    expect(panel2.shadowRoot?.querySelector("ha-amap-card")).not.toBeNull();
  });
});

describe("HaAmapCard reconnect and hydration guards", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    document.body.innerHTML = "";
    resetIntegrationConfigCache();
    mapInitCircuitBreaker.manualReset();
    vi.restoreAllMocks();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    } else {
      delete (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    }
  });

  it("suppresses missing-key overlay while disconnected and hydrates on reconnect", async () => {
    registerHaAmapCard();
    const initSpy = vi.spyOn(AmapMapRenderer.prototype, "init").mockResolvedValue(false);
    const callWS = vi.fn().mockResolvedValue(VALID_INTEGRATION_CFG);

    const card = document.createElement("ha-amap-card") as HaAmapCard;
    card.setConfig({ type: "custom:ha-amap-card" });
    document.body.appendChild(card);

    card.hass = makeHass({ connected: false, callWS });
    await card.updateComplete;
    await flushAsync();

    expect(callWS).not.toHaveBeenCalled();
    expect(initSpy).not.toHaveBeenCalled();
    expect(card.shadowRoot?.querySelector('[data-onboarding="missing-key"]')).toBeNull();

    card.hass = makeHass({ connected: true, callWS });
    await flushAsync();
    await card.updateComplete;

    expect(callWS).toHaveBeenCalledTimes(1);
    expect(card.shadowRoot?.querySelector('[data-onboarding="missing-key"]')).toBeNull();

    // Unconfigured hydration must re-render so the missing-key overlay appears.
    const uncfgWS = vi.fn().mockResolvedValue({ configured: false } satisfies HaAmapIntegrationConfig);
    const card2 = document.createElement("ha-amap-card") as HaAmapCard;
    card2.setConfig({ type: "custom:ha-amap-card" });
    document.body.appendChild(card2);
    card2.hass = makeHass({ connected: true, callWS: uncfgWS });
    await flushAsync();
    await card2.updateComplete;
    expect(uncfgWS).toHaveBeenCalledTimes(1);
    expect(card2.shadowRoot?.querySelector('[data-onboarding="missing-key"]')).not.toBeNull();
  });

  it("defers map initialization until hass.connected is no longer false", async () => {
    registerHaAmapCard();
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      } as unknown as typeof ResizeObserver;
    }
    const initSpy = vi.spyOn(AmapMapRenderer.prototype, "init").mockResolvedValue(false);

    const card = document.createElement("ha-amap-card") as HaAmapCard;
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      toJSON: () => ({}),
    });
    card.setConfig({ type: "custom:ha-amap-card", amap_key: "synthetic-key" });
    card.hass = makeHass({ connected: false });
    document.body.appendChild(card);
    await card.updateComplete;
    await flushAsync();

    expect(initSpy).not.toHaveBeenCalled();

    card.hass = makeHass({ connected: true });
    await flushAsync();

    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(initSpy.mock.calls[0]?.[0]?.trigger).toBe("online");
  });
});
