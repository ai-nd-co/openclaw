import { createSerialQueue } from "./serial-queue.js";

export const HUB_AGENT_WINDOW_ID_KEY = "hubAgentWindowIdV1";

const isValidWindowId = (id) => Number.isSafeInteger(id) && id >= 0;
const isValidTabId = (id) => Number.isSafeInteger(id) && id >= 0;
const isReusableWindow = (win) => Boolean(win && win.type === "normal" && !win.incognito);

/**
 * Tracks and reuses one dedicated unfocused normal Chrome window for non-focused
 * Hub `createTab` calls so agent tabs stay out of the owner's active window.
 */
export function createHubAgentWindow({ chromeApi = globalThis.chrome } = {}) {
  const serialize = createSerialQueue();
  const serializeStorage = createSerialQueue();
  let agentWindowId = null;
  let hydrated = false;
  let stateVersion = 0;
  const removedBeforeHydrate = new Set();
  const pendingRemovedSets = new Set();

  async function readStoredWindowId() {
    const session = chromeApi?.storage?.session;
    if (typeof session?.get !== "function") return null;
    try {
      const stored = await session.get([HUB_AGENT_WINDOW_ID_KEY]);
      const id = stored?.[HUB_AGENT_WINDOW_ID_KEY];
      return isValidWindowId(id) ? id : null;
    } catch {
      return null;
    }
  }

  async function persistWindowId(id) {
    const session = chromeApi?.storage?.session;
    if (!session) return;
    try {
      if (isValidWindowId(id)) {
        if (typeof session.set === "function") {
          await session.set({ [HUB_AGENT_WINDOW_ID_KEY]: id });
        }
      } else if (typeof session.remove === "function") {
        await session.remove([HUB_AGENT_WINDOW_ID_KEY]);
      }
    } catch {
      // Session persistence is best-effort; in-memory tracking remains active.
    }
  }

  function schedulePersist(expectedVersion, id) {
    return serializeStorage(async () => {
      if (stateVersion !== expectedVersion) return;
      await persistWindowId(id);
    });
  }

  function setTrackedWindowId(id) {
    agentWindowId = isValidWindowId(id) ? id : null;
    const version = ++stateVersion;
    return schedulePersist(version, agentWindowId);
  }

  async function getReusableWindow(windowId) {
    if (!isValidWindowId(windowId) || typeof chromeApi?.windows?.get !== "function") {
      return null;
    }
    try {
      const win = await chromeApi.windows.get(windowId);
      return isReusableWindow(win) ? win : null;
    } catch {
      return null;
    }
  }

  async function cleanupInvalidCreatedWindow(win, tab) {
    const matchesCreatedTab = (candidate) =>
      Boolean(
        candidate &&
          isValidTabId(tab?.id) &&
          candidate.id === tab.id &&
          candidate.windowId === win?.id &&
          (candidate.groupId ?? -1) === (tab.groupId ?? -1) &&
          candidate.incognito === tab.incognito &&
          (candidate.url ?? "") === (tab.url ?? "") &&
          (candidate.pendingUrl ?? "") === (tab.pendingUrl ?? ""),
      );

    if (
      isValidWindowId(win?.id) &&
      typeof chromeApi?.windows?.get === "function" &&
      typeof chromeApi?.windows?.remove === "function"
    ) {
      const liveWin = await chromeApi.windows.get(win.id, { populate: true }).catch(() => null);
      if (
        liveWin &&
        Array.isArray(liveWin.tabs) &&
        (liveWin.tabs.length === 0 ||
          (liveWin.tabs.length === 1 && matchesCreatedTab(liveWin.tabs[0])))
      ) {
        try {
          await chromeApi.windows.remove(win.id);
          return;
        } catch {
          // Window may already be closed; fall through to guarded tab cleanup below.
        }
      }
    }

    if (
      isValidTabId(tab?.id) &&
      typeof chromeApi?.tabs?.get === "function" &&
      typeof chromeApi?.tabs?.remove === "function"
    ) {
      const liveTab = await chromeApi.tabs.get(tab.id).catch(() => null);
      if (matchesCreatedTab(liveTab)) {
        try {
          await chromeApi.tabs.remove(tab.id);
        } catch {
          // Best-effort orphan cleanup.
        }
      }
    }
  }

  function handleWindowRemoved(removedWindowId) {
    if (!isValidWindowId(removedWindowId)) return;
    for (const pending of pendingRemovedSets) {
      pending.add(removedWindowId);
    }
    if (!hydrated) {
      if (removedBeforeHydrate.size < 1024) {
        removedBeforeHydrate.add(removedWindowId);
      }
      return;
    }
    if (agentWindowId !== removedWindowId) return;
    void setTrackedWindowId(null);
  }

  chromeApi?.windows?.onRemoved?.addListener?.(handleWindowRemoved);

  async function ensureHydrated() {
    if (hydrated) return;
    const storedId = await readStoredWindowId();
    if (hydrated) return;
    hydrated = true;
    if (storedId !== null && removedBeforeHydrate.has(storedId)) {
      removedBeforeHydrate.clear();
      void setTrackedWindowId(null);
      return;
    }
    removedBeforeHydrate.clear();
    if (storedId !== null) {
      agentWindowId = storedId;
      stateVersion += 1;
    }
  }

  async function openTab({ url, background = false, assertCurrent, admitNative } = {}) {
    return serialize(async () => {
      assertCurrent?.();
      await ensureHydrated();
      assertCurrent?.();

      if (agentWindowId !== null) {
        const trackedWindowId = agentWindowId;
        const existing = await getReusableWindow(trackedWindowId);
        if (existing && agentWindowId === trackedWindowId) {
          assertCurrent?.();
          admitNative?.();
          const active = existing.focused === true ? background !== true : true;
          const removedDuringReuse = new Set();
          pendingRemovedSets.add(removedDuringReuse);
          let tab;
          let reused = false;
          try {
            tab = await chromeApi.tabs.create({ windowId: trackedWindowId, url, active });
            reused = true;
          } catch (error) {
            // Only fall through to creating a new window if the tracked window disappeared.
            if (
              !removedDuringReuse.has(trackedWindowId) &&
              agentWindowId === trackedWindowId &&
              (await getReusableWindow(trackedWindowId))
            ) {
              throw error;
            }
            if (agentWindowId === trackedWindowId) {
              void setTrackedWindowId(null);
            }
          } finally {
            pendingRemovedSets.delete(removedDuringReuse);
          }
          if (reused) {
            if (removedDuringReuse.has(trackedWindowId) || agentWindowId !== trackedWindowId) {
              throw new Error("Dedicated agent window closed before tab creation completed");
            }
            if (!isValidTabId(tab?.id)) {
              throw new Error("Chrome returned an invalid tab for the dedicated agent window");
            }
            return tab.windowId === undefined ? { ...tab, windowId: trackedWindowId } : tab;
          }
        } else {
          if (agentWindowId === trackedWindowId) {
            void setTrackedWindowId(null);
          }
        }
      }

      assertCurrent?.();
      admitNative?.();
      if (typeof chromeApi?.windows?.create !== "function") {
        throw new Error("Chrome windows API is unavailable for dedicated agent window creation");
      }

      const removedDuringCreate = new Set();
      pendingRemovedSets.add(removedDuringCreate);
      let win;
      try {
        win = await chromeApi.windows.create({ url, focused: false, type: "normal" });
      } finally {
        pendingRemovedSets.delete(removedDuringCreate);
      }

      const tab = win?.tabs?.[0];
      if (
        !isValidWindowId(win?.id) ||
        win.incognito === true ||
        (win.type !== undefined && win.type !== "normal") ||
        !isValidTabId(tab?.id)
      ) {
        if (!removedDuringCreate.has(win?.id)) {
          await cleanupInvalidCreatedWindow(win, tab);
        }
        throw new Error("Failed to create dedicated unfocused agent window");
      }

      if (removedDuringCreate.has(win.id)) {
        throw new Error("Dedicated agent window closed before tab creation completed");
      }

      // Persist off the hot path so a slow session write cannot block tab registration
      // in tab-access.js or stall subsequent opens; serializeStorage orders all writes.
      void setTrackedWindowId(win.id);

      return tab.windowId === undefined ? { ...tab, windowId: win.id } : tab;
    });
  }

  function createTabSurface({ url, background = false, focus = false, assertCurrent, admitNative } = {}) {
    if (focus) {
      assertCurrent?.();
      admitNative?.();
      return chromeApi.tabs.create({ url, active: true });
    }
    return openTab({ url, background, assertCurrent, admitNative });
  }

  function clear() {
    return serialize(async () => {
      hydrated = true;
      removedBeforeHydrate.clear();
      await setTrackedWindowId(null);
    });
  }

  function flushPersistence() {
    return serializeStorage(() => {});
  }

  function dispose() {
    chromeApi?.windows?.onRemoved?.removeListener?.(handleWindowRemoved);
  }

  return {
    openTab,
    createTabSurface,
    clear,
    flushPersistence,
    dispose,
    getWindowId: () => agentWindowId,
  };
}
