import { test } from "node:test";
import assert from "node:assert/strict";
import { hubCommandId, parseHubCommandCounter, HUB_COMMAND_COUNTER_MAX } from "./hub-command-id.js";
const session = "11111111-1111-4111-8111-111111111111";
test("canonical session-prefix counter UUIDs allow gaps and the full twelve-hex-digit counter", () => {
  assert.equal(hubCommandId(session, 1), "11111111-1111-4111-8111-000000000001");
  for (const counter of [1, 17, 4097, 5000, HUB_COMMAND_COUNTER_MAX]) assert.equal(parseHubCommandCounter(session, hubCommandId(session, counter)), counter);
});
test("rejects wrong session prefix, zero, noncanonical UUID, and exhausted formatter", () => {
  for (const value of ["22222222-1111-4111-8111-000000000001", "11111111-1111-4111-8111-000000000000", "11111111-1111-4111-8111-00000000000A", "11111111-1111-5111-8111-000000000001", null]) {
    assert.throws(() => parseHubCommandCounter(session, value));
  }
  for (const value of [0, -1, 1.5, HUB_COMMAND_COUNTER_MAX + 1]) assert.throws(() => hubCommandId(session, value));
});
