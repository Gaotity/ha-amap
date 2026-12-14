import { describe, expect, it } from "vitest";
import { formatRelativeTimeZh, parseEntities } from "../../src/data/entities";
import { bd09ToGcj02, gcj02ToBd09, wgs84ToGcj02 } from "../../src/geo/coord-transform";
import type { HassEntity, HomeAssistant } from "../../src/types/config";

function makeEntity(
  entityId: string,
  state: string,
  attributes: Record<string, unknown>,
  lastChangedIso: string
): HassEntity {
  return {
    entity_id: entityId,
    state,
    attributes,
    last_changed: lastChangedIso,
    last_updated: lastChangedIso
  };
}

describe("entities", () => {
  const nowMs = Date.parse("2026-12-14T12:00:00Z");

  it("formats Chinese relative time buckets accurately", () => {
    expect(formatRelativeTimeZh(nowMs - 2_000, nowMs)).toBe("刚刚");
    expect(formatRelativeTimeZh(nowMs - 21_000, nowMs)).toBe("21秒前");
    expect(formatRelativeTimeZh(nowMs - 5 * 60_000, nowMs)).toBe("5分钟前");
    expect(formatRelativeTimeZh(nowMs - 2 * 3_600_000, nowMs)).toBe("2小时前");
    expect(formatRelativeTimeZh(nowMs - 3 * 86_400_000, nowMs)).toBe("3天前");
  });

  it("hides devices tab when all device_tracker entities are linked to persons", () => {
    const hass: HomeAssistant = {
      user: { id: "user-alice", name: "Alice", is_admin: true },
      states: {
        "zone.home": makeEntity(
          "zone.home",
          "zoning",
          { friendly_name: "家", latitude: 39.906217, longitude: 116.391275, radius: 150, icon: "mdi:home" },
          "2026-12-14T11:00:00Z"
        ),
        "zone.work": makeEntity(
          "zone.work",
          "zoning",
          { friendly_name: "公司", latitude: 39.95, longitude: 116.45, radius: 200, icon: "mdi:briefcase" },
          "2026-12-14T11:00:00Z"
        ),
        "zone.alpha": makeEntity(
          "zone.alpha",
          "zoning",
          { friendly_name: "Alpha Park", latitude: 39.92, longitude: 116.41, radius: 100 },
          "2026-12-14T11:00:00Z"
        ),
        "person.bob": makeEntity(
          "person.bob",
          "not_home",
          {
            friendly_name: "Bob",
            user_id: "user-bob",
            source: "device_tracker.bob_phone",
            latitude: 39.90625,
            longitude: 116.3913
          },
          "2026-12-14T11:59:39Z"
        ),
        "person.alice": makeEntity(
          "person.alice",
          "not_home",
          {
            friendly_name: "Alice",
            user_id: "user-alice",
            source: "device_tracker.alice_phone",
            device_trackers: ["device_tracker.alice_phone", "device_tracker.alice_watch"],
            latitude: 39.98,
            longitude: 116.48
          },
          "2026-12-14T11:55:00Z"
        ),
        "device_tracker.alice_phone": makeEntity(
          "device_tracker.alice_phone",
          "not_home",
          { friendly_name: "Alice Phone", latitude: 39.98, longitude: 116.48 },
          "2026-12-14T11:55:00Z"
        ),
        "device_tracker.alice_watch": makeEntity(
          "device_tracker.alice_watch",
          "not_home",
          { friendly_name: "Alice Watch", latitude: 39.98, longitude: 116.48 },
          "2026-12-14T11:55:00Z"
        ),
        "device_tracker.bob_phone": makeEntity(
          "device_tracker.bob_phone",
          "home",
          { friendly_name: "Bob Phone", latitude: 39.90625, longitude: 116.3913 },
          "2026-12-14T11:59:39Z"
        ),
        "light.living_room": makeEntity("light.living_room", "on", {}, "2026-12-14T11:00:00Z")
      }
    };

    const snapshot = parseEntities(hass, { show_all: true, entities: [] }, nowMs);
    expect(snapshot.hasStandaloneDevices).toBe(false);
    expect(snapshot.availableTabs).toEqual(["people", "zones"]);
    expect(snapshot.devices).toHaveLength(0);

    // Current user pinned first as "我"
    expect(snapshot.people.map((p) => p.entityId)).toEqual(["person.alice", "person.bob"]);
    expect(snapshot.people[0]?.displayName).toBe("我");
    expect(snapshot.people[0]?.isCurrentUser).toBe(true);
    expect(snapshot.people[0]?.subtitle).toBe("离家 · 5分钟前");

    // Bob is geometrically inside zone.home despite raw state "not_home"
    expect(snapshot.people[1]?.currentZoneId).toBe("zone.home");
    expect(snapshot.people[1]?.subtitle).toBe("家 · 21秒前");

    // zone.home pinned first, remaining zones A-Z
    expect(snapshot.zones.map((z) => z.entityId)).toEqual([
      "zone.home",
      "zone.alpha",
      "zone.work"
    ]);
    expect(snapshot.zones[0]?.occupants.map((p) => p.entityId)).toEqual(["person.bob"]);
    expect(snapshot.zones[0]?.occupantCountText).toBe("1 人");
    expect(snapshot.zones[1]?.occupantCountText).toBe("此地无人");
  });

  it("shows devices tab for unlinked trackers and honors per-entity coord_type overrides", () => {
    const carGcjLng = 121.48;
    const carGcjLat = 31.23;
    const [bdLng, bdLat] = gcj02ToBd09(121.49, 31.24);

    const hass: HomeAssistant = {
      states: {
        "person.driver": makeEntity(
          "person.driver",
          "not_home",
          { friendly_name: "Driver" }, // unlocated person
          "2026-12-14T11:50:00Z"
        ),
        "device_tracker.car_gcj": makeEntity(
          "device_tracker.car_gcj",
          "not_home",
          { friendly_name: "Car GCJ", latitude: carGcjLat, longitude: carGcjLng, gps_accuracy: 12 },
          "2026-12-14T11:59:58Z"
        ),
        "device_tracker.car_bd": makeEntity(
          "device_tracker.car_bd",
          "not_home",
          { friendly_name: "Car BD", latitude: bdLat, longitude: bdLng },
          "2026-12-14T10:00:00Z"
        )
      }
    };

    const snapshot = parseEntities(
      hass,
      {
        show_all: true,
        entities: [
          { entity: "device_tracker.car_gcj", coord_type: "gcj02", focus_zoom: 16, label_mode: "name" },
          { entity: "device_tracker.car_bd", coord_type: "bd09" }
        ]
      },
      nowMs
    );

    expect(snapshot.hasStandaloneDevices).toBe(true);
    expect(snapshot.availableTabs).toEqual(["people", "devices", "zones"]);

    const driver = snapshot.allById.get("person.driver");
    expect(driver?.hasLocation).toBe(false);
    expect(snapshot.people).toHaveLength(1);

    const gcjCar = snapshot.allById.get("device_tracker.car_gcj");
    expect(gcjCar?.gcjLng).toBeCloseTo(carGcjLng, 6);
    expect(gcjCar?.gcjLat).toBeCloseTo(carGcjLat, 6);
    expect(gcjCar?.focusZoom).toBe(16);
    expect(gcjCar?.labelMode).toBe("name");
    expect(gcjCar?.relativeTime).toBe("刚刚");

    const bdCar = snapshot.allById.get("device_tracker.car_bd");
    const [expectedGcjLng, expectedGcjLat] = bd09ToGcj02(bdLng, bdLat);
    expect(bdCar?.gcjLng).toBeCloseTo(expectedGcjLng, 6);
    expect(bdCar?.gcjLat).toBeCloseTo(expectedGcjLat, 6);
  });

  it("filters strictly to configured entities when show_all is false", () => {
    const hass: HomeAssistant = {
      states: {
        "person.a": makeEntity(
          "person.a",
          "home",
          { friendly_name: "A", latitude: 39.9, longitude: 116.4 },
          "2026-12-14T11:00:00Z"
        ),
        "person.b": makeEntity(
          "person.b",
          "home",
          { friendly_name: "B", latitude: 39.91, longitude: 116.41 },
          "2026-12-14T11:00:00Z"
        ),
        "zone.home": makeEntity(
          "zone.home",
          "zoning",
          { friendly_name: "家", latitude: 39.9, longitude: 116.4, radius: 100 },
          "2026-12-14T11:00:00Z"
        )
      }
    };

    const snapshot = parseEntities(
      hass,
      { show_all: false, entities: ["person.a"] },
      nowMs
    );
    expect(snapshot.people.map((p) => p.entityId)).toEqual(["person.a"]);
    expect(snapshot.zones).toHaveLength(0);
    const [expectedLng, expectedLat] = wgs84ToGcj02(116.4, 39.9);
    expect(snapshot.people[0]?.gcjLng).toBeCloseTo(expectedLng, 6);
    expect(snapshot.people[0]?.gcjLat).toBeCloseTo(expectedLat, 6);
  });
});
