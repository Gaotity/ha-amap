import { describe, expect, it } from "vitest";
import {
  FLICK_VELOCITY_PX_S,
  PROJECTION_DECAY_S,
  RUBBER_BAND_FACTOR,
  SheetGestureMachine,
  TOUCH_SLOP_PX,
  VELOCITY_WINDOW_MS,
  applySheetBounds,
  computeVelocity,
  evaluateLockDecision,
  projectSnap,
  rubberBandOffset,
  type DetentOffsets,
} from "../../src/gesture/sheet-gesture";

const DETENTS: DetentOffsets = {
  full: 12,
  half: 400,
  collapsed: 720,
};

describe("sheet-gesture constants", () => {
  it("exports specification physics constants", () => {
    expect(TOUCH_SLOP_PX).toBe(4);
    expect(VELOCITY_WINDOW_MS).toBe(100);
    expect(FLICK_VELOCITY_PX_S).toBe(500);
    expect(PROJECTION_DECAY_S).toBe(0.35);
    expect(RUBBER_BAND_FACTOR).toBe(0.55);
  });
});

describe("computeVelocity", () => {
  it("computes px/s over only the last 100ms window", () => {
    const samples = [
      { y: 700, t: 0 },
      { y: 690, t: 850 },
      { y: 500, t: 920 },
      { y: 420, t: 960 },
      { y: 380, t: 1000 },
    ];
    // Window [900, 1000] uses (500 at 920) and (380 at 1000) to yield -1500 px/s.
    expect(computeVelocity(samples, 1000)).toBeCloseTo(-1500, 3);
  });

  it("returns 0 when fewer than 2 samples fall inside the 100ms window", () => {
    const samples = [
      { y: 100, t: 100 },
      { y: 300, t: 200 },
    ];
    expect(computeVelocity(samples, 350)).toBe(0);
    expect(computeVelocity([], 100)).toBe(0);
    expect(computeVelocity([{ y: 100, t: 100 }], 100)).toBe(0);
  });

  it("returns 0 when timestamps in window have zero delta", () => {
    const samples = [
      { y: 100, t: 500 },
      { y: 200, t: 500 },
    ];
    expect(computeVelocity(samples, 510)).toBe(0);
  });
});

describe("rubberBandOffset and applySheetBounds", () => {
  it("matches Apple asymptotic formula and stays bounded below dimension", () => {
    expect(rubberBandOffset(0, 800)).toBe(0);
    expect(rubberBandOffset(50, 0)).toBe(0);

    const small = rubberBandOffset(40, 800);
    const large = rubberBandOffset(5000, 800);
    expect(small).toBeCloseTo((1 - 1 / ((40 * 0.55) / 800 + 1)) * 800, 5);
    expect(large).toBeGreaterThan(small);
    expect(large).toBeLessThan(800);

    const negative = rubberBandOffset(-100, 800);
    expect(negative).toBeLessThan(0);
    expect(negative).toBeCloseTo(-rubberBandOffset(100, 800), 5);
  });

  it("applies rubber-band only outside minOffset and maxOffset", () => {
    expect(applySheetBounds(300, 12, 720, 800)).toBe(300);
    expect(applySheetBounds(-88, 12, 720, 800)).toBeCloseTo(
      12 + rubberBandOffset(-100, 800),
      5,
    );
    expect(applySheetBounds(820, 12, 720, 800)).toBeCloseTo(
      720 + rubberBandOffset(100, 800),
      5,
    );
  });
});

describe("projectSnap", () => {
  it("steps directly to the next detent when flick velocity exceeds 500 px/s", () => {
    // Flick upward from near collapsed steps to half.
    expect(projectSnap(700, -550, DETENTS)).toBe("half");
    // Flick upward from near half steps to full.
    expect(projectSnap(380, -600, DETENTS)).toBe("full");
    // Flick downward from near half steps to collapsed.
    expect(projectSnap(420, 650, DETENTS)).toBe("collapsed");
    // Flick downward from near full steps to half.
    expect(projectSnap(40, 520, DETENTS)).toBe("half");
  });

  it("clamps flicks beyond terminal detents", () => {
    expect(projectSnap(10, -900, DETENTS)).toBe("full");
    expect(projectSnap(730, 900, DETENTS)).toBe("collapsed");
  });

  it("uses projected position for slow drags below or equal to 500 px/s", () => {
    // Midpoint between full (12) and half (400) is 206.
    expect(projectSnap(220, 0, DETENTS)).toBe("half");
    expect(projectSnap(190, 0, DETENTS)).toBe("full");
    // Slow upward velocity (220 - 200 * 0.35 = 150) crosses the midpoint to full.
    expect(projectSnap(220, -200, DETENTS)).toBe("full");
    // Velocity equal to 500 px/s uses projection instead of flick override.
    // Projected position 505 is closer to half (400) than collapsed (720).
    expect(projectSnap(680, -500, DETENTS)).toBe("half");
  });
});

describe("evaluateLockDecision", () => {
  it("stays PENDING until movement exceeds TOUCH_SLOP_PX", () => {
    expect(
      evaluateLockDecision({
        dx: 4,
        dy: -4,
        fromHandle: true,
        detent: "half",
        scrollTop: 0,
      }),
    ).toBe("PENDING");
  });

  it("always locks to DRAGGING_SHEET from handle after slop", () => {
    expect(
      evaluateLockDecision({
        dx: 0,
        dy: 5,
        fromHandle: true,
        detent: "full",
        scrollTop: 120,
      }),
    ).toBe("DRAGGING_SHEET");
    expect(
      evaluateLockDecision({
        dx: 6,
        dy: 1,
        fromHandle: true,
        detent: "half",
        scrollTop: 0,
      }),
    ).toBe("DRAGGING_SHEET");
  });

  it("yields horizontal swipes outside the handle", () => {
    expect(
      evaluateLockDecision({
        dx: 8,
        dy: 2,
        fromHandle: false,
        detent: "half",
        scrollTop: 0,
      }),
    ).toBe("YIELDED");
  });

  it("drags sheet when pushing up in content below full detent", () => {
    expect(
      evaluateLockDecision({
        dx: 0,
        dy: -5,
        fromHandle: false,
        detent: "half",
        scrollTop: 40,
      }),
    ).toBe("DRAGGING_SHEET");
  });

  it("drags sheet when pulling down at scrollTop <= 0", () => {
    expect(
      evaluateLockDecision({
        dx: 0,
        dy: 5,
        fromHandle: false,
        detent: "full",
        scrollTop: 0,
      }),
    ).toBe("DRAGGING_SHEET");
  });

  it("locks to SCROLLING_CONTENT when list can scroll", () => {
    expect(
      evaluateLockDecision({
        dx: 0,
        dy: -6,
        fromHandle: false,
        detent: "full",
        scrollTop: 0,
      }),
    ).toBe("SCROLLING_CONTENT");
    expect(
      evaluateLockDecision({
        dx: 0,
        dy: 6,
        fromHandle: false,
        detent: "full",
        scrollTop: 32,
      }),
    ).toBe("SCROLLING_CONTENT");
  });
});

describe("SheetGestureMachine", () => {
  it("completes IDLE -> PENDING -> IDLE as tap within 4px slop", () => {
    const machine = new SheetGestureMachine();
    machine.setDetentLayout(DETENTS, 800);
    machine.syncDetent("half");

    expect(
      machine.start({
        clientX: 100,
        clientY: 420,
        timeStamp: 100,
        fromHandle: false,
        scrollTop: 0,
        detent: "half",
        startOffset: DETENTS.half,
      }),
    ).toBe("PENDING");

    const move = machine.move({ clientX: 102, clientY: 423, timeStamp: 120 });
    expect(move.state).toBe("PENDING");
    expect(move.justLockedToDrag).toBe(false);

    const end = machine.end({ timeStamp: 150 });
    expect(end.state).toBe("IDLE");
    expect(end.wasTap).toBe(true);
    expect(end.snapDetent).toBeNull();
  });

  it("never steals mid-scroll when scrollTop reaches 0", () => {
    const machine = new SheetGestureMachine();
    machine.setDetentLayout(DETENTS, 800);
    machine.syncDetent("full");

    machine.start({
      clientX: 120,
      clientY: 200,
      timeStamp: 100,
      fromHandle: false,
      scrollTop: 48,
      detent: "full",
      startOffset: DETENTS.full,
    });

    // Pull downward while scrollTop > 0 locks the gesture to SCROLLING_CONTENT.
    const firstMove = machine.move({
      clientX: 120,
      clientY: 210,
      timeStamp: 116,
      scrollTop: 38,
    });
    expect(firstMove.state).toBe("SCROLLING_CONTENT");

    // Pull downward past scrollTop = 0 keeps SCROLLING_CONTENT locked.
    const midScrollMove = machine.move({
      clientX: 120,
      clientY: 320,
      timeStamp: 160,
      scrollTop: 0,
    });
    expect(midScrollMove.state).toBe("SCROLLING_CONTENT");
    expect(midScrollMove.justLockedToDrag).toBe(false);
    expect(midScrollMove.offset).toBeNull();

    const end = machine.end({ timeStamp: 180 });
    expect(end.state).toBe("IDLE");
    expect(end.snapDetent).toBeNull();
    expect(machine.detent).toBe("full");
  });

  it("drags from handle, emits justLockedToDrag once, settles to projected detent, and returns to IDLE", () => {
    const machine = new SheetGestureMachine();
    machine.setDetentLayout(DETENTS, 800);
    machine.syncDetent("half");

    machine.start({
      clientX: 180,
      clientY: 410,
      timeStamp: 1000,
      fromHandle: true,
      scrollTop: 0,
      detent: "half",
      startOffset: DETENTS.half,
    });

    const m1 = machine.move({ clientX: 180, clientY: 400, timeStamp: 1016 });
    expect(m1.state).toBe("DRAGGING_SHEET");
    expect(m1.justLockedToDrag).toBe(true);
    expect(m1.offset).toBe(390);

    const m2 = machine.move({ clientX: 180, clientY: 340, timeStamp: 1032 });
    expect(m2.state).toBe("DRAGGING_SHEET");
    expect(m2.justLockedToDrag).toBe(false);
    expect(m2.offset).toBe(330);

    const end = machine.end({ timeStamp: 1048 });
    expect(end.state).toBe("SETTLING");
    expect(end.snapDetent).toBe("full");
    expect(end.wasTap).toBe(false);
    expect(end.velocity).toBeLessThan(-FLICK_VELOCITY_PX_S);

    expect(machine.finishSettle()).toBe("IDLE");
    expect(machine.detent).toBe("full");
    expect(machine.currentOffset).toBe(DETENTS.full);
  });

  it("locks horizontal gestures as YIELDED until release", () => {
    const machine = new SheetGestureMachine();
    machine.setDetentLayout(DETENTS, 800);
    machine.syncDetent("half");

    machine.start({
      clientX: 40,
      clientY: 500,
      timeStamp: 100,
      fromHandle: false,
      scrollTop: 0,
      detent: "half",
      startOffset: DETENTS.half,
    });

    const m1 = machine.move({ clientX: 52, clientY: 501, timeStamp: 116 });
    expect(m1.state).toBe("YIELDED");

    const m2 = machine.move({ clientX: 54, clientY: 600, timeStamp: 132 });
    expect(m2.state).toBe("YIELDED");

    const end = machine.end({ timeStamp: 150 });
    expect(end.state).toBe("IDLE");
    expect(end.snapDetent).toBeNull();
  });
});
