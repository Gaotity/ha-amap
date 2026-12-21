import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServiceHost } from "../../src/amap/sdk-loader";
import {
  fetchIntegrationConfig,
  mergeIntegrationWithCardConfig,
  resetIntegrationConfigCache,
  type HaAmapIntegrationConfig,
} from "../../src/data/integration-config";
import type { HomeAssistant } from "../../src/types/config";

describe("normalizeServiceHost", () => {
  it("converts relative serviceHost paths to absolute URLs using window.location.origin", () => {
    const expected = `${window.location.origin.replace(/\/+$/, "")}/_AMapService`;
    expect(normalizeServiceHost("/_AMapService")).toBe(expected);
    expect(normalizeServiceHost("  /_AMapService/  ")).toBe(expected);
  });

  it("keeps absolute URLs and empty values", () => {
    expect(normalizeServiceHost("https://ha.example.com/_AMapService/")).toBe(
      "https://ha.example.com/_AMapService",
    );
    expect(normalizeServiceHost("")).toBe("");
    expect(normalizeServiceHost(undefined)).toBe("");
  });
});

describe("integration-config", () => {
  afterEach(() => {
    resetIntegrationConfigCache();
  });

  it("caches successful WebSocket responses and falls back to null on errors", async () => {
    const callWS = vi.fn().mockResolvedValue({
      configured: true,
      amap_key: "synthetic-key",
      service_host: "/_AMapService",
    } satisfies HaAmapIntegrationConfig);
    const hass = { states: {}, callWS } as unknown as HomeAssistant;

    const first = await fetchIntegrationConfig(hass);
    const second = await fetchIntegrationConfig(hass);
    expect(first?.amap_key).toBe("synthetic-key");
    expect(second?.service_host).toBe("/_AMapService");
    expect(callWS).toHaveBeenCalledTimes(1);

    const failingHass = {
      states: {},
      callWS: vi.fn().mockRejectedValue(new Error("unknown_command")),
    } as unknown as HomeAssistant;
    expect(await fetchIntegrationConfig(failingHass, true)).toBeNull();
  });

  it("inherits integration credentials when card amap_key is omitted and allows overrides", () => {
    const integration: HaAmapIntegrationConfig = {
      configured: true,
      amap_key: "int-key",
      security_js_code: "",
      service_host: "/_AMapService",
      use_proxy: true,
      theme_mode: "dark",
      hours_to_show: 12,
      enable_geocoder: false,
      enable_zone_edit: true,
      geocoder_daily_cap: 80,
    };

    const inherited = mergeIntegrationWithCardConfig(integration, {
      type: "custom:ha-amap-card",
      hours_to_show: 48,
    });
    expect(inherited.amap_key).toBe("int-key");
    expect(inherited.service_host).toBe("/_AMapService");
    expect(inherited.security_js_code).toBe("");
    expect(inherited.theme_mode).toBe("dark");
    expect(inherited.hours_to_show).toBe(48);
    expect(inherited.enable_zone_edit).toBe(true);

    const overridden = mergeIntegrationWithCardConfig(integration, {
      type: "custom:ha-amap-card",
      amap_key: "card-key",
      security_js_code: "card-scode",
      enable_zone_edit: false,
    });
    expect(overridden.amap_key).toBe("card-key");
    expect(overridden.security_js_code).toBe("card-scode");
    expect(overridden.service_host).toBeUndefined();
    expect(overridden.hours_to_show).toBe(12);
    expect(overridden.enable_zone_edit).toBe(false);
  });

  it("leaves card config unchanged when integration is not configured", () => {
    const raw = { type: "custom:ha-amap-card", show_all: false };
    expect(mergeIntegrationWithCardConfig({ configured: false }, raw)).toEqual(raw);
    expect(mergeIntegrationWithCardConfig(null, raw)).toEqual(raw);
  });
});
