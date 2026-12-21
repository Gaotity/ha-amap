// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import {
  buildZoneMarkerContent,
  buildZoneOccupantsStackContent,
} from "../../src/amap/map-renderer";
import type { ParsedMapEntity } from "../../src/data/entities";

function makeEntity(overrides: Partial<ParsedMapEntity>): ParsedMapEntity {
  const entityId = overrides.entityId ?? "person.alice";
  return {
    entityId,
    domain: "person",
    displayName: "Alice",
    rawName: "Alice",
    state: "home",
    locationLabel: "家",
    subtitle: "家",
    relativeTime: "刚刚",
    lastChanged: "2026-12-20T00:00:00Z",
    lastUpdated: "2026-12-20T00:00:00Z",
    hasLocation: true,
    wgsLng: 116.4,
    wgsLat: 39.9,
    gcjLng: 116.406,
    gcjLat: 39.901,
    isOutsideChina: false,
    coordType: "auto",
    focusZoom: 16,
    labelMode: "avatar",
    gpsAccuracy: 15,
    entityPicture: null,
    icon: null,
    batteryLevel: null,
    sourceEntityId: null,
    isCurrentUser: false,
    currentZoneId: "zone.home",
    radius: 100,
    passive: false,
    editable: false,
    zoneColor: "#03a9f4",
    occupants: [],
    occupantCountText: "",
    rawEntity: {
      entity_id: entityId,
      state: "home",
      attributes: {},
      last_changed: "2026-12-20T00:00:00Z",
      last_updated: "2026-12-20T00:00:00Z",
    },
    ...overrides,
  };
}

describe("marker content builders", () => {
  it("renders a single zone occupant as one avatar without nested wrapper borders", () => {
    const alice = makeEntity({ entityId: "person.alice", displayName: "我" });
    const onSelect = vi.fn();

    const el = buildZoneOccupantsStackContent([alice], null, true, onSelect);

    expect(el.classList.contains("ha-amap-marker-person")).toBe(true);
    expect(el.classList.contains("ha-amap-zone-occupants")).toBe(true);
    expect(el.querySelectorAll(".ha-amap-marker-person")).toHaveLength(0);
    expect(el.style.width).toBe("30px");
    expect(el.style.height).toBe("30px");

    el.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("person.alice");
  });

  it("renders multiple zone occupants in a transparent stack with +N badge past three", () => {
    const two = [
      makeEntity({ entityId: "person.a", displayName: "A" }),
      makeEntity({ entityId: "person.b", displayName: "B" }),
    ];
    const stackTwo = buildZoneOccupantsStackContent(two, null, true);

    expect(stackTwo.classList.contains("ha-amap-zone-occupants")).toBe(true);
    expect(stackTwo.style.border).toBe("");
    expect(stackTwo.style.background).toBe("");
    expect(stackTwo.style.boxShadow).toBe("");
    expect(stackTwo.querySelectorAll(".ha-amap-marker-person")).toHaveLength(2);

    const four = [
      ...two,
      makeEntity({ entityId: "person.c", displayName: "C" }),
      makeEntity({ entityId: "person.d", displayName: "D" }),
    ];
    const stackFour = buildZoneOccupantsStackContent(four, null, false);

    expect(stackFour.querySelectorAll(".ha-amap-marker-person")).toHaveLength(3);
    expect(stackFour.textContent).toContain("+1");
  });

  it("uses theme-aware borders for unselected and selected zone markers", () => {
    const home = makeEntity({
      entityId: "zone.home",
      domain: "zone",
      displayName: "家",
      icon: "mdi:home",
      zoneColor: "#03a9f4",
    });

    const unselected = buildZoneMarkerContent(home, false);
    const selected = buildZoneMarkerContent(home, true);

    expect(unselected.style.border).toBe("1.5px solid rgba(255, 255, 255, 0.24)");
    expect(selected.style.border).toBe("1.5px solid rgba(255, 255, 255, 0.94)");
  });
});
