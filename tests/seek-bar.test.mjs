import test from "node:test";
import assert from "node:assert/strict";
import { SEEK_HOLD_MS, seekFraction, seekHeld, seekTarget } from "../.test-build/seek-bar.mjs";

test("the bar fills 0..1 and stays empty while the length isn't known", () => {
  assert.equal(seekFraction(30, 120), 0.25);
  assert.equal(seekFraction(130, 120), 1);
  assert.equal(seekFraction(-5, 120), 0);
  assert.equal(seekFraction(NaN, 120), 0);
  for (const duration of [0, -1, NaN, Infinity, undefined]) assert.equal(seekFraction(30, duration), 0);
});

test("a finger maps to a second inside the song, however far it slides", () => {
  assert.equal(seekTarget(124, 24, 200, 300), 150);
  assert.equal(seekTarget(-50, 24, 200, 300), 0);
  assert.equal(seekTarget(900, 24, 200, 300), 300);
});

test("there is nothing to seek in without a length or a width", () => {
  for (const duration of [0, -1, NaN, Infinity]) assert.equal(seekTarget(100, 0, 200, duration), null);
  assert.equal(seekTarget(100, 0, 0, 300), null);
  assert.equal(seekTarget(NaN, 0, 200, 300), null);
});

test("after a seek the bar holds until the player arrives or the wait is over", () => {
  const hold = { target: 200, until: 5000 + SEEK_HOLD_MS };
  assert.equal(seekHeld(null, 10, 5000), false);
  assert.equal(seekHeld(hold, 10, 5100), true, "a report from the old spot doesn't pull it back");
  assert.equal(seekHeld(hold, NaN, 5100), true);
  assert.equal(seekHeld(hold, 200.4, 5100), false, "the player is there: follow it");
  assert.equal(seekHeld(hold, 10, 5000 + SEEK_HOLD_MS), false, "never stuck: the wait ends");
});
