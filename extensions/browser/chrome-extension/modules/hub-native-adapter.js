import { createHubCookiePolicy } from "./hub-cookie-policy.js";
import { createHubPermissionPolicy } from "./hub-permission-policy.js";

// Only translate APIs unavailable through chrome.debugger. Ordinary CDP and
// native events use the original OpenClaw path without Hub website filtering.
export function createHubNativeAdapter({ chromeApi = globalThis.chrome } = {}) {
  const cookies = createHubCookiePolicy();
  const permissions = createHubPermissionPolicy({ contentSettings: chromeApi.contentSettings });
  return {
    async cleanup() {
      // Upgrade migration: old versions installed these extension-owned session
      // rules. Remove them after physical detach; never install replacements.
      const dnr = chromeApi.declarativeNetRequest;
      if (dnr?.getSessionRules) {
        const rules = await dnr.getSessionRules();
        const ids = rules.filter((rule) => rule.id >= 1_700_000 && rule.id <= 1_799_999).map((rule) => rule.id);
        if (ids.length) await dnr.updateSessionRules({ removeRuleIds: ids });
      }
      await permissions.clearOwnedPermissions();
    },
    prepare(target, method, params, assertCurrent) {
      const operation = permissions.prepare(method, params) ?? cookies.prepare(method, params);
      if (!operation) return undefined;
      const checked = () => assertCurrent();
      if (operation.execute) checked.execute = operation.execute;
      else {
        checked.method = operation.method;
        checked.params = operation.params;
        checked.after = async (result) => {
          assertCurrent();
          await operation.after?.(result, async (nativeMethod, nativeParams) => {
            assertCurrent();
            const value = await chromeApi.debugger.sendCommand(target, nativeMethod, nativeParams);
            assertCurrent();
            return value;
          }, assertCurrent);
          assertCurrent();
        };
      }
      return checked;
    },
  };
}
