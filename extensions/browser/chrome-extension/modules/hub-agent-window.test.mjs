import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHubAgentWindow, HUB_AGENT_WINDOW_ID_KEY } from "./hub-agent-window.js";
import { createTabAccessPolicy } from "./tab-access.js";

function createEvent() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    removeListener: (listener) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    emit: (...args) => {
      for (const listener of [...listeners]) listener(...args);
    },
    listenerCount: () => listeners.length,
  };
}

function createFakeChrome({ withSessionStorage = true, initialSession = {}, initialWindows = [] } = {}) {
  const windows = new Map();
  const tabs = new Map();
  const tabGroups = new Map();
  const sessionData = new Map(Object.entries(initialSession));
  const onRemovedWindow = createEvent();
  const calls = {
    windowsCreate: [],
    windowsGet: [],
    windowsUpdate: [],
    windowsRemove: [],
    tabsCreate: [],
    tabsRemove: [],
    tabsGroup: [],
    sessionSet: [],
    sessionRemove: [],
  };
  let nextWindowId = 100;
  let nextTabId = 500;
  let nextGroupId = 7;

  for (const win of initialWindows) {
    windows.set(win.id, { type: "normal", incognito: false, focused: false, ...win });
  }

  const getCurrentFocusedWindowId = () => {
    for (const win of windows.values()) {
      if (win.focused) return win.id;
    }
    return windows.keys().next().value ?? 1;
  };

  const removeWindow = (windowId) => {
    if (!windows.delete(windowId)) return;
    for (const [tabId, tab] of [...tabs.entries()]) {
      if (tab.windowId === windowId) tabs.delete(tabId);
    }
    for (const [groupId, group] of [...tabGroups.entries()]) {
      if (group.windowId === windowId) tabGroups.delete(groupId);
    }
    onRemovedWindow.emit(windowId);
  };

  const chromeApi = {
    windows: {
      onRemoved: onRemovedWindow,
      get: async (windowId, getInfo) => {
        calls.windowsGet.push(windowId);
        const win = windows.get(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}.`);
        if (getInfo?.populate) {
          const winTabs = [...tabs.values()]
            .filter((tab) => tab.windowId === windowId)
            .map((tab) => ({ ...tab }));
          return { ...win, tabs: winTabs };
        }
        return { ...win };
      },
      create: async (options) => {
        calls.windowsCreate.push({ ...options });
        const windowId = nextWindowId++;
        const tabId = nextTabId++;
        const tab = {
          id: tabId,
          windowId,
          groupId: -1,
          url: options.url,
          active: true,
          status: "complete",
          incognito: false,
        };
        const win = {
          id: windowId,
          type: options.type ?? "normal",
          focused: options.focused === true,
          incognito: false,
          state: "normal",
          tabs: [tab],
        };
        windows.set(windowId, {
          id: windowId,
          type: win.type,
          focused: win.focused,
          incognito: win.incognito,
          state: win.state,
        });
        tabs.set(tabId, tab);
        return { ...win, tabs: [{ ...tab }] };
      },
      update: async (windowId, updateInfo) => {
        calls.windowsUpdate.push({ windowId, ...updateInfo });
        const win = windows.get(windowId);
        if (!win) throw new Error(`No window with id: ${windowId}.`);
        Object.assign(win, updateInfo);
        return { ...win };
      },
      remove: async (windowId) => {
        calls.windowsRemove.push(windowId);
        if (!windows.has(windowId)) throw new Error(`No window with id: ${windowId}.`);
        removeWindow(windowId);
      },
    },
    tabs: {
      get: async (tabId) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}.`);
        return { ...tab };
      },
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      create: async (options) => {
        calls.tabsCreate.push({ ...options });
        const windowId = options.windowId ?? getCurrentFocusedWindowId();
        if (options.windowId !== undefined && !windows.has(options.windowId)) {
          throw new Error(`No window with id: ${options.windowId}.`);
        }
        const tabId = nextTabId++;
        const tab = {
          id: tabId,
          windowId,
          groupId: -1,
          url: options.url,
          active: options.active !== false,
          status: "complete",
          incognito: false,
        };
        tabs.set(tabId, tab);
        return { ...tab };
      },
      remove: async (tabId) => {
        calls.tabsRemove.push(tabId);
        const tab = tabs.get(tabId);
        if (!tab) return;
        tabs.delete(tabId);
        const remainingInWindow = [...tabs.values()].some((candidate) => candidate.windowId === tab.windowId);
        if (!remainingInWindow && windows.has(tab.windowId) && tab.windowId !== 1) {
          removeWindow(tab.windowId);
        }
      },
      // Enforces Chrome's real TabsGroupFunction destination rule:
      // without groupId or createProperties.windowId, Chrome creates the new group in
      // the current focused window and moves the tab there (closing an emptied window).
      group: async (options) => {
        calls.tabsGroup.push(structuredClone(options));
        const ids = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
        let groupId = options.groupId;
        let destinationWindowId;
        if (groupId !== undefined) {
          const existing = tabGroups.get(groupId);
          if (!existing) throw new Error(`No group with id: ${groupId}.`);
          destinationWindowId = existing.windowId;
        } else {
          destinationWindowId = options.createProperties?.windowId ?? getCurrentFocusedWindowId();
          groupId = nextGroupId++;
          tabGroups.set(groupId, { id: groupId, windowId: destinationWindowId, title: "", color: "grey" });
        }
        for (const id of ids) {
          const tab = tabs.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}.`);
          const previousWindowId = tab.windowId;
          tab.windowId = destinationWindowId;
          tab.groupId = groupId;
          if (previousWindowId !== destinationWindowId && previousWindowId !== 1) {
            const remaining = [...tabs.values()].some((candidate) => candidate.windowId === previousWindowId);
            if (!remaining) removeWindow(previousWindowId);
          }
        }
        return groupId;
      },
      ungroup: async () => {},
    },
    tabGroups: {
      query: async (query = {}) =>
        [...tabGroups.values()]
          .filter((group) => query.title === undefined || group.title === query.title)
          .map((group) => ({ ...group })),
      update: async (groupId, props) => {
        const group = tabGroups.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}.`);
        Object.assign(group, props);
        return { ...group };
      },
      get: async (groupId) => {
        const group = tabGroups.get(groupId);
        if (!group) throw new Error(`No group with id: ${groupId}.`);
        return { ...group };
      },
    },
    storage: withSessionStorage
      ? {
          session: {
            get: async (keys) => {
              const list = Array.isArray(keys) ? keys : [keys];
              const result = {};
              for (const key of list) {
                if (sessionData.has(key)) result[key] = sessionData.get(key);
              }
              return result;
            },
            set: async (entries) => {
              calls.sessionSet.push({ ...entries });
              for (const [key, value] of Object.entries(entries)) {
                sessionData.set(key, value);
              }
            },
            remove: async (keys) => {
              const list = Array.isArray(keys) ? keys : [keys];
              calls.sessionRemove.push([...list]);
              for (const key of list) sessionData.delete(key);
            },
          },
        }
      : {},
    extension: {
      isAllowedFileSchemeAccess: async () => false,
      isAllowedIncognitoAccess: async () => false,
    },
  };

  return { chromeApi, windows, tabs, tabGroups, sessionData, calls, removeWindow, onRemovedWindow };
}

test("first non-focused open creates one unfocused normal window and persists its ID", async () => {
  const fake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const tab = await agentWindow.openTab({ url: "https://example.com/a", background: true });
    await agentWindow.flushPersistence();
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.deepEqual(fake.calls.windowsCreate[0], {
      url: "https://example.com/a",
      focused: false,
      type: "normal",
    });
    assert.equal(fake.calls.tabsCreate.length, 0);
    assert.equal(tab.windowId, 100);
    assert.equal(agentWindow.getWindowId(), 100);
    assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), 100);
    assert.equal(fake.windows.get(1).focused, true);
  } finally {
    agentWindow.dispose();
  }
});

test("second non-focused open reuses tracked unfocused window with active: true", async () => {
  const fake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    const second = await agentWindow.openTab({ url: "https://example.com/2", background: true });
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.equal(fake.calls.tabsCreate.length, 1);
    assert.deepEqual(fake.calls.tabsCreate[0], {
      windowId: first.windowId,
      url: "https://example.com/2",
      active: true,
    });
    assert.equal(second.windowId, first.windowId);
  } finally {
    agentWindow.dispose();
  }
});

test("when owner focuses the agent window, background: true opens inactive tab while background: false activates", async () => {
  const fake = createFakeChrome();
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    fake.windows.get(first.windowId).focused = true;

    await agentWindow.openTab({ url: "https://example.com/bg", background: true });
    await agentWindow.openTab({ url: "https://example.com/fg", background: false });

    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.deepEqual(fake.calls.tabsCreate, [
      { windowId: first.windowId, url: "https://example.com/bg", active: false },
      { windowId: first.windowId, url: "https://example.com/fg", active: true },
    ]);
  } finally {
    agentWindow.dispose();
  }
});

test("concurrent openTab calls serialize and create only one dedicated window", async () => {
  const fake = createFakeChrome();
  const originalCreate = fake.chromeApi.windows.create;
  let createStarted;
  const startedPromise = new Promise((resolve) => {
    createStarted = resolve;
  });
  let releaseWindowCreate;
  const gate = new Promise((resolve) => {
    releaseWindowCreate = resolve;
  });
  fake.chromeApi.windows.create = async (options) => {
    createStarted();
    await gate;
    return originalCreate(options);
  };

  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const firstPromise = agentWindow.openTab({ url: "https://example.com/one", background: true });
    const secondPromise = agentWindow.openTab({ url: "https://example.com/two", background: true });
    const thirdPromise = agentWindow.openTab({ url: "https://example.com/three", background: true });

    await startedPromise;
    releaseWindowCreate();

    const [first, second, third] = await Promise.all([firstPromise, secondPromise, thirdPromise]);
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.equal(fake.calls.tabsCreate.length, 2);
    assert.equal(first.windowId, 100);
    assert.equal(second.windowId, 100);
    assert.equal(third.windowId, 100);
  } finally {
    agentWindow.dispose();
  }
});

test("windows.onRemoved clears tracked window ID and next openTab creates a fresh unfocused window", async () => {
  const fake = createFakeChrome();
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    await agentWindow.flushPersistence();
    assert.equal(agentWindow.getWindowId(), first.windowId);

    fake.onRemovedWindow.emit(999);
    assert.equal(agentWindow.getWindowId(), first.windowId);

    fake.removeWindow(first.windowId);
    await agentWindow.flushPersistence();
    assert.equal(agentWindow.getWindowId(), null);
    assert.equal(fake.sessionData.has(HUB_AGENT_WINDOW_ID_KEY), false);

    const second = await agentWindow.openTab({ url: "https://example.com/2", background: true });
    await agentWindow.flushPersistence();
    assert.notEqual(second.windowId, first.windowId);
    assert.equal(fake.calls.windowsCreate.length, 2);
    assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), second.windowId);
  } finally {
    agentWindow.dispose();
  }
});

test("stale, missing, incognito, or non-normal windows recover cleanly with a fresh unfocused window", async () => {
  for (const badWindow of [
    null,
    { id: 42, type: "popup", incognito: false, focused: false },
    { id: 42, type: "normal", incognito: true, focused: false },
  ]) {
    const fake = createFakeChrome({
      initialSession: { [HUB_AGENT_WINDOW_ID_KEY]: 42 },
      initialWindows: badWindow ? [badWindow] : [],
    });
    const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
    try {
      const tab = await agentWindow.openTab({ url: "https://example.com/recover", background: true });
      await agentWindow.flushPersistence();
      assert.equal(fake.calls.windowsCreate.length, 1);
      assert.equal(fake.calls.tabsCreate.length, 0);
      assert.equal(tab.windowId, 100);
      assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), 100);
    } finally {
      agentWindow.dispose();
    }
  }
});

test("tabs.create race when window closes between windows.get and tabs.create falls through once to windows.create", async () => {
  const fake = createFakeChrome();
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    const originalTabsCreate = fake.chromeApi.tabs.create;
    let injectedRace = false;
    fake.chromeApi.tabs.create = async (options) => {
      if (!injectedRace) {
        injectedRace = true;
        fake.windows.delete(first.windowId);
        throw new Error(`No window with id: ${first.windowId}.`);
      }
      return originalTabsCreate(options);
    };

    const second = await agentWindow.openTab({ url: "https://example.com/2", background: true });
    assert.equal(fake.calls.windowsCreate.length, 2);
    assert.notEqual(second.windowId, first.windowId);
    assert.equal(agentWindow.getWindowId(), second.windowId);
  } finally {
    agentWindow.dispose();
  }
});

test("tabs.create error on a still-live agent window rethrows without spawning a duplicate window", async () => {
  const fake = createFakeChrome();
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    fake.chromeApi.tabs.create = async () => {
      throw new Error("Invalid URL");
    };

    await assert.rejects(
      agentWindow.openTab({ url: "not-a-valid-url", background: true }),
      /Invalid URL/u,
    );
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.equal(agentWindow.getWindowId(), first.windowId);
  } finally {
    agentWindow.dispose();
  }
});

test("persisted hubAgentWindowIdV1 is restored across fresh createHubAgentWindow instances (MV3 worker restart)", async () => {
  const fake = createFakeChrome();
  const firstInstance = createHubAgentWindow({ chromeApi: fake.chromeApi });
  let originalWindowId;
  try {
    const tab1 = await firstInstance.openTab({ url: "https://example.com/before-restart", background: true });
    await firstInstance.flushPersistence();
    originalWindowId = tab1.windowId;
    assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), originalWindowId);
  } finally {
    firstInstance.dispose();
  }

  const secondInstance = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    assert.equal(secondInstance.getWindowId(), null);
    const tab2 = await secondInstance.openTab({ url: "https://example.com/after-restart", background: true });
    assert.equal(tab2.windowId, originalWindowId);
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.equal(fake.calls.tabsCreate.length, 1);
    assert.equal(secondInstance.getWindowId(), originalWindowId);
  } finally {
    secondInstance.dispose();
  }
});

test("missing chrome.storage.session or chrome.windows degrades gracefully; windows.create failure never falls back", async () => {
  // Matches hub-background.test.ts minimal chrome mock where chrome.windows is undefined.
  const noWindows = createHubAgentWindow({ chromeApi: {} });
  assert.equal(noWindows.getWindowId(), null);
  await assert.rejects(
    noWindows.openTab({ url: "https://example.com/no-windows", background: true }),
    /Chrome windows API is unavailable/u,
  );
  noWindows.dispose();

  const fake = createFakeChrome({ withSessionStorage: false });
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    const second = await agentWindow.openTab({ url: "https://example.com/2", background: true });
    assert.equal(first.windowId, second.windowId);
    assert.equal(fake.calls.windowsCreate.length, 1);
    assert.equal(fake.calls.tabsCreate.length, 1);

    await agentWindow.clear();
    fake.chromeApi.windows.create = async () => {
      throw new Error("Window creation blocked");
    };
    const tabsCreateCountBefore = fake.calls.tabsCreate.length;
    await assert.rejects(
      agentWindow.openTab({ url: "https://example.com/fail", background: true }),
      /Window creation blocked/u,
    );
    assert.equal(fake.calls.tabsCreate.length, tabsCreateCountBefore);
  } finally {
    agentWindow.dispose();
  }
});

test("stalled session write does not block openTab or subsequent opens, and cannot overwrite a later onRemoved clear", async () => {
  const fake = createFakeChrome();
  const originalSet = fake.chromeApi.storage.session.set;
  let releaseFirstSet;
  const firstSetGate = new Promise((resolve) => {
    releaseFirstSet = resolve;
  });
  let setCount = 0;
  fake.chromeApi.storage.session.set = async (entries) => {
    setCount += 1;
    if (setCount === 1) await firstSetGate;
    return originalSet(entries);
  };

  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    // Both opens resolve immediately even though storage.session.set #1 is stalled.
    const first = await agentWindow.openTab({ url: "https://example.com/1", background: true });
    const second = await agentWindow.openTab({ url: "https://example.com/2", background: true });
    assert.equal(first.windowId, 100);
    assert.equal(second.windowId, 100);

    // Window closes while storage.session.set #1 is STILL stalled.
    fake.removeWindow(first.windowId);
    assert.equal(agentWindow.getWindowId(), null);

    // Release the stalled write; queued remove runs after it so session storage stays clear.
    releaseFirstSet();
    await agentWindow.flushPersistence();
    assert.equal(fake.sessionData.has(HUB_AGENT_WINDOW_ID_KEY), false);
  } finally {
    agentWindow.dispose();
  }
});

test("partial windows.create result cleans up verified empty window, but never closes an unrelated user tab", async () => {
  // Case A: verified empty window -> safely removed.
  const emptyFake = createFakeChrome();
  emptyFake.chromeApi.windows.create = async (options) => {
    emptyFake.calls.windowsCreate.push({ ...options });
    emptyFake.windows.set(100, { id: 100, type: "normal", focused: false, incognito: false });
    return { id: 100, type: "normal", focused: false, incognito: false, tabs: [] };
  };

  const emptyWindow = createHubAgentWindow({ chromeApi: emptyFake.chromeApi });
  try {
    await assert.rejects(
      emptyWindow.openTab({ url: "https://example.com/partial", background: true }),
      /Failed to create dedicated unfocused agent window/u,
    );
    assert.deepEqual(emptyFake.calls.windowsRemove, [100]);
    assert.equal(emptyFake.windows.has(100), false);
    assert.equal(emptyWindow.getWindowId(), null);
    assert.equal(emptyFake.calls.tabsCreate.length, 0);
  } finally {
    emptyWindow.dispose();
  }

  // Case B: unrelated user tab moved into the window before cleanup -> must NOT remove window or user's tab.
  const userTabFake = createFakeChrome();
  userTabFake.chromeApi.windows.create = async (options) => {
    userTabFake.calls.windowsCreate.push({ ...options });
    userTabFake.windows.set(100, { id: 100, type: "normal", focused: false, incognito: false });
    userTabFake.tabs.set(777, {
      id: 777,
      windowId: 100,
      groupId: -1,
      url: "https://bank.example/user-tab",
      active: true,
      status: "complete",
      incognito: false,
    });
    return { id: 100, type: "normal", focused: false, incognito: false, tabs: [] };
  };

  const guardedWindow = createHubAgentWindow({ chromeApi: userTabFake.chromeApi });
  try {
    await assert.rejects(
      guardedWindow.openTab({ url: "https://example.com/partial-with-user-tab", background: true }),
      /Failed to create dedicated unfocused agent window/u,
    );
    assert.deepEqual(userTabFake.calls.windowsRemove, []);
    assert.deepEqual(userTabFake.calls.tabsRemove, []);
    assert.equal(userTabFake.tabs.has(777), true);
    assert.equal(guardedWindow.getWindowId(), null);
  } finally {
    guardedWindow.dispose();
  }

  // Case C: invalid incognito window whose returned tab moved to another window -> fallback must NOT remove moved tab.
  const movedTabFake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  movedTabFake.chromeApi.windows.create = async (options) => {
    movedTabFake.calls.windowsCreate.push({ ...options });
    movedTabFake.windows.set(100, { id: 100, type: "normal", focused: false, incognito: true });
    // Tab 501 moved to window 1 before cleanup inspects it.
    movedTabFake.tabs.set(501, {
      id: 501,
      windowId: 1,
      groupId: -1,
      url: options.url,
      active: true,
      status: "complete",
      incognito: true,
    });
    return {
      id: 100,
      type: "normal",
      focused: false,
      incognito: true,
      tabs: [{ id: 501, windowId: 100, url: options.url, incognito: true }],
    };
  };
  movedTabFake.chromeApi.windows.remove = async () => {
    throw new Error("cannot remove window");
  };

  const movedTabWindow = createHubAgentWindow({ chromeApi: movedTabFake.chromeApi });
  try {
    await assert.rejects(
      movedTabWindow.openTab({ url: "https://example.com/incognito-moved", background: true }),
      /Failed to create dedicated unfocused agent window/u,
    );
    assert.deepEqual(movedTabFake.calls.tabsRemove, []);
    assert.equal(movedTabFake.tabs.has(501), true);
  } finally {
    movedTabWindow.dispose();
  }

  // Case D: invalid window whose returned about:blank tab acquired a new user pendingUrl -> must NOT remove window or tab.
  const navTabFake = createFakeChrome();
  navTabFake.chromeApi.windows.create = async (options) => {
    navTabFake.calls.windowsCreate.push({ ...options });
    navTabFake.windows.set(100, { id: 100, type: "normal", focused: false, incognito: true });
    // Committed url is still "about:blank", but user started navigating to a new pendingUrl.
    navTabFake.tabs.set(502, {
      id: 502,
      windowId: 100,
      groupId: -1,
      url: "about:blank",
      pendingUrl: "https://bank.example/user-nav",
      active: true,
      status: "loading",
      incognito: true,
    });
    return {
      id: 100,
      type: "normal",
      focused: false,
      incognito: true,
      tabs: [{ id: 502, windowId: 100, url: "about:blank", incognito: true }],
    };
  };

  const navTabWindow = createHubAgentWindow({ chromeApi: navTabFake.chromeApi });
  try {
    await assert.rejects(
      navTabWindow.openTab({ url: "about:blank", background: true }),
      /Failed to create dedicated unfocused agent window/u,
    );
    assert.deepEqual(navTabFake.calls.windowsRemove, []);
    assert.deepEqual(navTabFake.calls.tabsRemove, []);
    assert.equal(navTabFake.tabs.has(502), true);
  } finally {
    navTabWindow.dispose();
  }

  // Case E: invalid window whose returned ungrouped tab was placed into a group by the user -> must NOT remove window or tab.
  const groupedTabFake = createFakeChrome();
  groupedTabFake.chromeApi.windows.create = async (options) => {
    groupedTabFake.calls.windowsCreate.push({ ...options });
    groupedTabFake.windows.set(100, { id: 100, type: "normal", focused: false, incognito: true });
    groupedTabFake.tabs.set(503, {
      id: 503,
      windowId: 100,
      groupId: 99,
      url: options.url,
      active: true,
      status: "complete",
      incognito: true,
    });
    return {
      id: 100,
      type: "normal",
      focused: false,
      incognito: true,
      tabs: [{ id: 503, windowId: 100, groupId: -1, url: options.url, incognito: true }],
    };
  };

  const groupedTabWindow = createHubAgentWindow({ chromeApi: groupedTabFake.chromeApi });
  try {
    await assert.rejects(
      groupedTabWindow.openTab({ url: "https://example.com/incognito-grouped", background: true }),
      /Failed to create dedicated unfocused agent window/u,
    );
    assert.deepEqual(groupedTabFake.calls.windowsRemove, []);
    assert.deepEqual(groupedTabFake.calls.tabsRemove, []);
    assert.equal(groupedTabFake.tabs.has(503), true);
  } finally {
    groupedTabWindow.dispose();
  }
});

test("clear() called while windows.create is in flight clears both memory and storage after creation settles", async () => {
  const fake = createFakeChrome();
  const originalCreate = fake.chromeApi.windows.create;
  let createStarted;
  const startedPromise = new Promise((resolve) => {
    createStarted = resolve;
  });
  let releaseCreate;
  const gate = new Promise((resolve) => {
    releaseCreate = resolve;
  });
  fake.chromeApi.windows.create = async (options) => {
    createStarted();
    await gate;
    return originalCreate(options);
  };

  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const opening = agentWindow.openTab({ url: "https://example.com/in-flight", background: true });
    await startedPromise;
    const clearing = agentWindow.clear();
    releaseCreate();
    await opening;
    await clearing;

    assert.equal(agentWindow.getWindowId(), null);
    assert.equal(fake.sessionData.has(HUB_AGENT_WINDOW_ID_KEY), false);
  } finally {
    agentWindow.dispose();
  }
});

test("onRemoved observed during windows.create or tabs.create rejects at manager boundary and next open tracks replacement", async () => {
  const fake = createFakeChrome();
  const originalWinCreate = fake.chromeApi.windows.create;
  let failOnceOnCreate = true;
  fake.chromeApi.windows.create = async (options) => {
    const win = await originalWinCreate(options);
    if (failOnceOnCreate) {
      failOnceOnCreate = false;
      fake.removeWindow(win.id);
    }
    return win;
  };

  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    // 1. Window closes while windows.create is resolving.
    await assert.rejects(
      agentWindow.openTab({ url: "https://example.com/closed-during-create", background: true }),
      /Dedicated agent window closed before tab creation completed/u,
    );
    assert.equal(agentWindow.getWindowId(), null);

    // Next open creates and tracks a fresh replacement window.
    const live = await agentWindow.openTab({ url: "https://example.com/replacement", background: true });
    await agentWindow.flushPersistence();
    assert.equal(agentWindow.getWindowId(), live.windowId);
    assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), live.windowId);

    // 2. Window closes while tabs.create reuse is resolving.
    const originalTabsCreate = fake.chromeApi.tabs.create;
    fake.chromeApi.tabs.create = async (options) => {
      const tab = await originalTabsCreate(options);
      fake.removeWindow(options.windowId);
      return tab;
    };
    await assert.rejects(
      agentWindow.openTab({ url: "https://example.com/closed-during-reuse", background: true }),
      /Dedicated agent window closed before tab creation completed/u,
    );
    assert.equal(agentWindow.getWindowId(), null);

    // Next open recovers cleanly with a new window.
    fake.chromeApi.tabs.create = originalTabsCreate;
    const recovered = await agentWindow.openTab({ url: "https://example.com/recovered", background: true });
    await agentWindow.flushPersistence();
    assert.notEqual(recovered.windowId, live.windowId);
    assert.equal(agentWindow.getWindowId(), recovered.windowId);
    assert.equal(fake.sessionData.get(HUB_AGENT_WINDOW_ID_KEY), recovered.windowId);
  } finally {
    agentWindow.dispose();
  }
});

test("integration with createTabAccessPolicy: grouping keeps tabs in dedicated unfocused window in both all and selected modes", async () => {
  // Verify hub-background.js wires agentWindow.createTabSurface directly into createTabAccessPolicy.
  const hubBgSource = await readFile(new URL("../hub-background.js", import.meta.url), "utf8");
  assert.match(hubBgSource, /createTabSurface:\s*agentWindow\.createTabSurface/u);

  for (const mode of ["all", "selected"]) {
    const fake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
    const previousChrome = globalThis.chrome;
    globalThis.chrome = fake.chromeApi;
    const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
    try {
      const policy = createTabAccessPolicy({
        groupTitle: "Agent Hub",
        allowIncognito: true,
        getGroupColor: async () => "blue",
        createTabSurface: agentWindow.createTabSurface,
      });
      await policy.initialize(mode, true);

      const handedOff = [];
      await policy.createTab(
        { type: "createTab", url: "https://example.com/first", background: true },
        {
          isCurrent: () => true,
          attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
          handoff: (result) => handedOff.push(result),
        },
      );
      await policy.createTab(
        { type: "createTab", url: "https://example.com/second", background: true },
        {
          isCurrent: () => true,
          attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
          handoff: (result) => handedOff.push(result),
        },
      );

      // Both tabs MUST remain in the dedicated unfocused agent window (100), NOT moved to owner's window (1)!
      assert.equal(fake.calls.windowsCreate.length, 1);
      assert.equal(fake.calls.windowsUpdate.length, 0);
      assert.equal(fake.tabs.get(handedOff[0].tabId).windowId, 100);
      assert.equal(fake.tabs.get(handedOff[1].tabId).windowId, 100);
      assert.equal(fake.windows.has(100), true);
      assert.equal(fake.windows.get(1).focused, true);
      // First group creation explicitly targeted window 100; second tab reused that groupId.
      assert.deepEqual(fake.calls.tabsGroup[0].createProperties, { windowId: 100 });
      assert.equal(fake.calls.tabsGroup[1].groupId, fake.tabs.get(handedOff[0].tabId).groupId);

      // focus: true (even with background: true) bypasses dedicated window and focuses foreground.
      await policy.createTab(
        { type: "createTab", url: "https://example.com/focused", background: true, focus: true },
        {
          isCurrent: () => true,
          attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
          handoff: (result) => handedOff.push(result),
        },
      );
      assert.equal(fake.tabs.get(handedOff[2].tabId).windowId, 1);
      assert.deepEqual(fake.calls.tabsCreate.at(-1), { url: "https://example.com/focused", active: true });
      assert.deepEqual(fake.calls.windowsUpdate, [{ windowId: 1, focused: true }]);
    } finally {
      agentWindow.dispose();
      globalThis.chrome = previousChrome;
    }
  }
});

test("integration with createTabAccessPolicy: rollback, about:blank update before callback, policy revision change, and expired admission", async () => {
  const fake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  const previousChrome = globalThis.chrome;
  globalThis.chrome = fake.chromeApi;
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const policy = createTabAccessPolicy({
      groupTitle: "Agent Hub",
      allowIncognito: true,
      getGroupColor: async () => "blue",
      createTabSurface: agentWindow.createTabSurface,
    });
    await policy.initialize("all", true);

    // 1. Rollback on failed attachDebugger removes created tab from the new dedicated window and closes it cleanly.
    await assert.rejects(
      policy.createTab(
        { type: "createTab", url: "https://example.com/rollback", background: true },
        {
          isCurrent: () => true,
          attachDebugger: async () => {
            throw new Error("attach failed");
          },
          handoff: () => {
            throw new Error("handoff must not run on attach failure");
          },
        },
      ),
      /attach failed/u,
    );
    assert.equal(fake.calls.tabsRemove.length, 1);
    assert.equal(fake.tabs.size, 0);
    assert.equal(agentWindow.getWindowId(), null);

    // 2. about:blank update arriving BEFORE windows.create callback resolves preserves initialBlank authority.
    const originalWinCreate = fake.chromeApi.windows.create;
    fake.chromeApi.windows.create = async (options) => {
      const win = await originalWinCreate(options);
      const tab = win.tabs[0];
      policy.observeTabUpdate(tab.id, { url: "about:blank", status: "complete" }, tab);
      policy.renewTabAccess(tab.id, undefined, tab, { url: "about:blank", status: "complete" });
      return win;
    };
    const blankHandedOff = [];
    await policy.createTab(
      { type: "createTab", url: "about:blank", background: true },
      {
        isCurrent: () => true,
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: (result) => blankHandedOff.push(result),
      },
    );
    fake.chromeApi.windows.create = originalWinCreate;
    assert.equal(blankHandedOff.length, 1);
    const blankTab = await policy.requireTab(blankHandedOff[0].tabId);
    assert.equal(blankTab.url, "about:blank");
    assert.equal(blankTab.windowId, agentWindow.getWindowId());

    // 3. Policy revision change (setMode) deterministically triggered AFTER windows.get starts aborts BEFORE tabs.create.
    let getStarted;
    let getStartedPromise = new Promise((resolve) => {
      getStarted = resolve;
    });
    let releaseGet;
    let getGate = new Promise((resolve) => {
      releaseGet = resolve;
    });
    const originalWindowsGet = fake.chromeApi.windows.get;
    fake.chromeApi.windows.get = async (id) => {
      getStarted();
      await getGate;
      return originalWindowsGet(id);
    };

    const tabsCreateBeforeRevChange = fake.calls.tabsCreate.length;
    const revChangeCall = policy.createTab(
      { type: "createTab", url: "https://example.com/rev-change", background: true },
      {
        isCurrent: () => true,
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: () => {},
      },
    );
    await getStartedPromise;
    policy.setMode("selected"); // bumps policy revision while windows.get is in flight
    releaseGet();
    await assert.rejects(revChangeCall, /tab creation access was revoked/u);
    assert.equal(fake.calls.tabsCreate.length, tabsCreateBeforeRevChange);

    // 4. Expired native admission (admitNative throws) triggered AFTER windows.get starts aborts BEFORE tabs.create.
    getStartedPromise = new Promise((resolve) => {
      getStarted = resolve;
    });
    getGate = new Promise((resolve) => {
      releaseGet = resolve;
    });
    let admissionExpired = false;
    const expiredCall = policy.createTab(
      { type: "createTab", url: "https://example.com/expired", background: true },
      {
        isCurrent: () => true,
        admitNative: () => {
          if (admissionExpired) throw new Error("relay command admission expired");
        },
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: () => {},
      },
    );
    await getStartedPromise;
    admissionExpired = true;
    releaseGet();
    await assert.rejects(expiredCall, /relay command admission expired/u);
    assert.equal(fake.calls.tabsCreate.length, tabsCreateBeforeRevChange);
  } finally {
    agentWindow.dispose();
    globalThis.chrome = previousChrome;
  }
});

test("grouping aborts without pulling back a tab moved by the user during tabGroups.query, and default policy stays unchanged", async () => {
  // Part A: user moves the new tab out of the agent window while tabGroups.query is in flight.
  const fake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  const previousChrome = globalThis.chrome;
  globalThis.chrome = fake.chromeApi;
  const agentWindow = createHubAgentWindow({ chromeApi: fake.chromeApi });
  try {
    const policy = createTabAccessPolicy({
      groupTitle: "Agent Hub",
      allowIncognito: true,
      getGroupColor: async () => "blue",
      createTabSurface: agentWindow.createTabSurface,
    });
    await policy.initialize("all", true);

    // Pre-create an open agent window (100) with one tab so moving the second tab keeps window 100 alive.
    await agentWindow.openTab({ url: "https://example.com/keep-open", background: true });

    let queryStarted;
    const queryStartedPromise = new Promise((resolve) => {
      queryStarted = resolve;
    });
    let releaseQuery;
    const queryGate = new Promise((resolve) => {
      releaseQuery = resolve;
    });
    const originalQuery = fake.chromeApi.tabGroups.query;
    fake.chromeApi.tabGroups.query = async (q) => {
      queryStarted();
      await queryGate;
      return originalQuery(q);
    };

    const creating = policy.createTab(
      { type: "createTab", url: "https://example.com/moved-by-user", background: true },
      {
        isCurrent: () => true,
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: () => {
          throw new Error("handoff must not run after user moved tab");
        },
      },
    );

    await queryStartedPromise;
    const createdTab = [...fake.tabs.values()].find((t) => t.url === "https://example.com/moved-by-user");
    assert.ok(createdTab, "new tab should exist before tabGroups.query finishes");
    assert.equal(createdTab.windowId, 100);
    // User drags the ungrouped tab into their focused window 1.
    createdTab.windowId = 1;
    releaseQuery();

    await assert.rejects(creating, /changed during creation/u);
    assert.equal(fake.calls.tabsGroup.length, 0);
    assert.equal(fake.calls.tabsRemove.length, 0);
    assert.equal(fake.tabs.get(createdTab.id).windowId, 1);
  } finally {
    agentWindow.dispose();
    globalThis.chrome = previousChrome;
  }

  // Part B: user puts the new tab into another group during the pre-group tabs.get lookup -> observeTabUpdate revokes, tabs.group never runs.
  const groupRaceFake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }] });
  globalThis.chrome = groupRaceFake.chromeApi;
  const groupRaceWindow = createHubAgentWindow({ chromeApi: groupRaceFake.chromeApi });
  try {
    const policy = createTabAccessPolicy({
      groupTitle: "Agent Hub",
      allowIncognito: true,
      getGroupColor: async () => "blue",
      createTabSurface: groupRaceWindow.createTabSurface,
    });
    await policy.initialize("all", true);

    let secondGetStarted;
    const secondGetStartedPromise = new Promise((resolve) => {
      secondGetStarted = resolve;
    });
    let releaseSecondGet;
    const secondGetGate = new Promise((resolve) => {
      releaseSecondGet = resolve;
    });
    const originalTabsGet = groupRaceFake.chromeApi.tabs.get;
    let tabsGetCalls = 0;
    groupRaceFake.chromeApi.tabs.get = async (id) => {
      tabsGetCalls += 1;
      // Call #1 is relay-tab-groups.js initial tabs.get; Call #2 is our pre-group placement lookup.
      if (tabsGetCalls === 2) {
        secondGetStarted();
        await secondGetGate;
      }
      return originalTabsGet(id);
    };

    const creating = policy.createTab(
      { type: "createTab", url: "https://example.com/user-grouped", background: true },
      {
        isCurrent: () => true,
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: () => {
          throw new Error("handoff must not run after user grouped tab");
        },
      },
    );

    await secondGetStartedPromise;
    const createdTab = [...groupRaceFake.tabs.values()].find((t) => t.url === "https://example.com/user-grouped");
    assert.ok(createdTab, "new tab should exist during pre-group lookup");
    createdTab.groupId = 99;
    policy.observeTabUpdate(createdTab.id, { groupId: 99 }, { ...createdTab });
    releaseSecondGet();

    await assert.rejects(creating, /access was revoked/u);
    assert.equal(groupRaceFake.calls.tabsGroup.length, 0);
    assert.equal(groupRaceFake.calls.tabsRemove.length, 0);
    assert.equal(groupRaceFake.tabs.get(createdTab.id).groupId, 99);
  } finally {
    groupRaceWindow.dispose();
    globalThis.chrome = previousChrome;
  }

  // Part C: default createTabAccessPolicy (no createTabSurface) preserves upstream tabs.group behavior for both createTab and direct addTabToGroup.
  const defaultFake = createFakeChrome({ initialWindows: [{ id: 1, focused: true }, { id: 2, focused: false }] });
  defaultFake.tabs.set(800, {
    id: 800,
    windowId: 2,
    groupId: -1,
    url: "https://example.com/default-policy",
    active: true,
    status: "complete",
    incognito: false,
  });
  globalThis.chrome = defaultFake.chromeApi;
  try {
    const defaultPolicy = createTabAccessPolicy({
      groupTitle: "Agent Hub",
      getGroupColor: async () => "blue",
    });
    await defaultPolicy.initialize("all", true);
    await defaultPolicy.addTabToGroup(800);
    assert.equal(defaultFake.calls.tabsGroup.length, 1);
    assert.deepEqual(defaultFake.calls.tabsGroup[0], { tabIds: [800] });

    // Remove the group from window 1 so default createTab creates a fresh group too.
    defaultFake.tabGroups.clear();
    await defaultPolicy.createTab(
      { type: "createTab", url: "https://example.com/default-create", background: true },
      {
        isCurrent: () => true,
        attachDebugger: async (tabId) => ({ targetId: `target-${tabId}`, assertCurrent: () => {} }),
        handoff: () => {},
      },
    );
    assert.equal(defaultFake.calls.tabsGroup.length, 2);
    assert.equal(defaultFake.calls.tabsGroup[1].createProperties, undefined);
  } finally {
    globalThis.chrome = previousChrome;
  }
});
