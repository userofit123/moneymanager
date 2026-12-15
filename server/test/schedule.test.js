import test from "node:test";
import assert from "node:assert/strict";
import "./helpers.js";
const { slotsAround } = await import("../src/sync.js");

// MM-39: the automatic sync ran each slot twice (a second bank login 5 minutes later) because the slot carried the tick's milliseconds
test("a schedule slot is on the minute, so the next 5-minute tick does not run the same slot again", () => {
  const ran = new Date("2026-12-15T04:00:00.533Z"); // when the 06:00 (Jerusalem) slot ran
  const later = slotsAround("06:00", 24, "Asia/Jerusalem", new Date("2026-12-15T04:05:00.900Z"));
  assert.equal(later.prev.toISOString(), "2026-12-15T04:00:00.000Z");
  assert.ok(ran >= later.prev); // already done: no second run
  assert.equal(later.next.toISOString(), "2026-12-16T04:00:00.000Z");
});
