import test from "node:test";
import assert from "node:assert/strict";
import { createHubBackoff } from "./hub-reconnect.js";

test("backoff grows exponentially under full jitter and caps at 60 s", () => {
  let time = 0;
  const top = createHubBackoff({ random: () => 0.999999, now: () => time });
  const delays = Array.from({ length: 10 }, () => top.fail());
  assert.deepEqual(delays.slice(0, 7), [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
  assert.ok(delays.every((delay) => delay <= 60_000));
  const bottom = createHubBackoff({ random: () => 0, now: () => time });
  assert.equal(bottom.fail(), 250);
});

test("wait counts down to the scheduled attempt and reset clears it", () => {
  let time = 10_000;
  const backoff = createHubBackoff({ random: () => 0.5, now: () => time });
  assert.equal(backoff.wait(), 0);
  assert.equal(backoff.fail(), 500);
  assert.equal(backoff.wait(), 500);
  time += 400;
  assert.equal(backoff.wait(), 100);
  time += 200;
  assert.equal(backoff.wait(), 0);
  backoff.fail();
  backoff.reset();
  assert.equal(backoff.wait(), 0);
  assert.equal(backoff.failures, 0);
  assert.equal(backoff.fail(), 500);
});
