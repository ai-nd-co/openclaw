import test from "node:test";
import assert from "node:assert/strict";
import { createRelayCommandHandler } from "./relay-command-handler.js";

test("compiled native permission operations run through current authority instead of a fake debugger result", async () => {
  let active = true; let checks = 0; let changed = 0; const replies = [];
  const guard = () => { checks++; };
  guard.execute = async (assertCurrent) => { assertCurrent(); changed++; return { actual: true }; };
  const dispatch = createRelayCommandHandler({ isCurrent: () => active, send: (r) => replies.push(r),
    captureAccess: () => ({}), captureDebugger: () => () => {}, requireAccessibleTab: async () => ({ id: 7 }),
    beforeNativeCommand: async () => guard });
  await dispatch({ type: "cdp", seq: 1, tabId: 7, method: "Browser.setPermission", params: {} });
  assert.equal(changed, 1); assert.ok(checks >= 2); assert.deepEqual(replies[0].result, { actual: true });
  guard.execute = async (assertCurrent) => { active = false; assertCurrent(); changed++; };
  await dispatch({ type: "cdp", seq: 2, tabId: 7, method: "Browser.setPermission", params: {} });
  assert.equal(changed, 1);
});
