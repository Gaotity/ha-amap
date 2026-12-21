import { describe, expect, it, vi } from "vitest";
import {
  computeDraftWgs84,
  deleteStorageZone,
  resolveDraftZoneColor,
  resolveStorageZoneId,
  saveZoneDraft,
  type ZoneEditorDraft,
} from "../../src/data/zones";
import { wgs84ToGcj02 } from "../../src/geo/coord-transform";
import type { HomeAssistant } from "../../src/types/config";

function createAdminHass(
  callWS: HomeAssistant["callWS"],
  isAdmin = true,
): HomeAssistant {
  return {
    states: {},
    user: { id: "u1", name: "Admin", is_admin: isAdmin },
    callWS,
  };
}

describe("zones data module", () => {
  it("converts GCJ-02 coordinates back to WGS-84 with sub-meter precision and keeps overseas coords unchanged", () => {
    const origWgsLng = 116.391275;
    const origWgsLat = 39.906217;
    const [gcjLng, gcjLat] = wgs84ToGcj02(origWgsLng, origWgsLat);
    const back = computeDraftWgs84(gcjLng, gcjLat);

    expect(Math.abs(back.wgsLng - origWgsLng)).toBeLessThan(0.00002);
    expect(Math.abs(back.wgsLat - origWgsLat)).toBeLessThan(0.00002);

    const overseas = computeDraftWgs84(-122.4194, 37.7749);
    expect(overseas).toEqual({ wgsLng: -122.4194, wgsLat: 37.7749 });
  });

  it("maps draft accent colors from home status and icon", () => {
    expect(resolveDraftZoneColor(true, "mdi:map-marker")).toBe("#03a9f4");
    expect(resolveDraftZoneColor(false, "mdi:home")).toBe("#03a9f4");
    expect(resolveDraftZoneColor(false, "mdi:briefcase")).toBe("#ffb300");
    expect(resolveDraftZoneColor(false, "mdi:school", "#26a69a")).toBe("#26a69a");
  });

  it("resolves storage zone_id from entity registry first, then zone/list fallback, and rejects YAML zones", async () => {
    const regCallWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "config/entity_registry/get") {
        return { platform: "zone", unique_id: "abc123storage" };
      }
      throw new Error("unexpected");
    });
    const resolvedFromRegistry = await resolveStorageZoneId(
      createAdminHass(regCallWS as HomeAssistant["callWS"]),
      "zone.office",
    );
    expect(resolvedFromRegistry).toBe("abc123storage");
    expect(regCallWS).toHaveBeenCalledWith({
      type: "config/entity_registry/get",
      entity_id: "zone.office",
    });

    const fallbackCallWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "config/entity_registry/get") {
        throw new Error("not_found");
      }
      if (msg.type === "zone/list") {
        return [{ id: "park_storage", name: "Sample Park" }];
      }
      return [];
    });
    const resolvedFromList = await resolveStorageZoneId(
      createAdminHass(fallbackCallWS as HomeAssistant["callWS"]),
      "zone.sample_park",
      "Sample Park",
    );
    expect(resolvedFromList).toBe("park_storage");

    const yamlCallWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "config/entity_registry/get") {
        return { platform: "zone", unique_id: "" };
      }
      return [];
    });
    await expect(
      resolveStorageZoneId(
        createAdminHass(yamlCallWS as HomeAssistant["callWS"]),
        "zone.yaml_only",
        "YAML Only",
      ),
    ).rejects.toThrow("YAML");
  });

  it("saves create, storage edit, and zone.home edits with WGS-84 coordinates and integer radius", async () => {
    const [gcjLng, gcjLat] = wgs84ToGcj02(116.405, 39.925);
    const callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "zone/create") {
        return { id: "coffee_shop" };
      }
      if (msg.type === "config/entity_registry/get") {
        return { platform: "zone", unique_id: "work_id_01" };
      }
      return {};
    });
    const hass = createAdminHass(callWS as HomeAssistant["callWS"]);

    const createDraft: ZoneEditorDraft = {
      mode: "create",
      entityId: null,
      isHome: false,
      name: "  Coffee Shop ",
      icon: "mdi:cart",
      gcjLng,
      gcjLat,
      radius: 149.7,
      passive: true,
      zoneColor: "#26a69a",
    };
    const createRes = await saveZoneDraft(hass, createDraft);
    expect(createRes).toEqual({ entityId: "zone.coffee_shop" });
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "zone/create",
        name: "Coffee Shop",
        radius: 150,
        icon: "mdi:cart",
        passive: true,
      }),
    );
    const createPayload = callWS.mock.calls[0]?.[0] as unknown as Record<string, number>;
    expect(Math.abs((createPayload.longitude ?? 0) - 116.405)).toBeLessThan(0.00002);
    expect(Math.abs((createPayload.latitude ?? 0) - 39.925)).toBeLessThan(0.00002);

    const editStorageDraft: ZoneEditorDraft = {
      ...createDraft,
      mode: "edit",
      entityId: "zone.work",
      name: "Office",
      radius: 4,
      passive: false,
    };
    await saveZoneDraft(hass, editStorageDraft, "Work");
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "zone/update",
        zone_id: "work_id_01",
        name: "Office",
        radius: 10,
        passive: false,
      }),
    );

    const homeDraft: ZoneEditorDraft = {
      mode: "edit",
      entityId: "zone.home",
      isHome: true,
      name: "Home",
      icon: "mdi:home",
      gcjLng,
      gcjLat,
      radius: 149.7,
      passive: false,
      zoneColor: "#03a9f4",
    };
    await saveZoneDraft(hass, homeDraft, "Old Home");
    expect(callWS).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "config/core/update",
        location_name: "Home",
        radius: 150,
      }),
    );
  });

  it("blocks non-admins and protects zone.home from deletion", async () => {
    const callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "config/entity_registry/get") {
        return { platform: "zone", unique_id: "park_id" };
      }
      return {};
    });

    const nonAdmin = createAdminHass(callWS as HomeAssistant["callWS"], false);
    await expect(
      saveZoneDraft(nonAdmin, {
        mode: "create",
        entityId: null,
        isHome: false,
        name: "Blocked",
        icon: "mdi:map-marker",
        gcjLng: 116.4,
        gcjLat: 39.9,
        radius: 100,
        passive: false,
        zoneColor: "#26a69a",
      }),
    ).rejects.toThrow("管理员");
    await expect(deleteStorageZone(nonAdmin, "zone.park")).rejects.toThrow("管理员");
    expect(callWS).not.toHaveBeenCalled();

    const admin = createAdminHass(callWS as HomeAssistant["callWS"], true);
    await expect(deleteStorageZone(admin, "zone.home")).rejects.toThrow("不可删除");
    expect(callWS).not.toHaveBeenCalled();

    await deleteStorageZone(admin, "zone.park", "Park");
    expect(callWS).toHaveBeenLastCalledWith({
      type: "zone/delete",
      zone_id: "park_id",
    });
  });
});
