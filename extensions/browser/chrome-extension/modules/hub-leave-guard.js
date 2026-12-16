// A page with a beforeunload handler makes Chrome ask "Leave site?" before a
// close, reload or navigation. Until someone answers, chrome.tabs.remove and
// Page.navigate do not settle. For the agent's own close and navigation
// commands only, the tab's debugger session accepts that one prompt. Every other
// dialog (alert/confirm/prompt, or a leave prompt outside such a command, or on
// another tab) is left alone and reaches the agent as an ordinary cdpEvent.
//
// Chrome's dialog event names no frame or navigation, so a leave prompt the user
// starts on the same tab while the agent's own leave is pending (or lingering)
// cannot be told apart from the agent's; that window is kept short and bounded.
const NAVIGATIONS = new Set(["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry"]);
// Page.navigate answers only after the prompt; Page.reload and history
// navigation answer at once, so their prompt can follow the reply. Their guard
// lingers until the tab starts loading, a prompt is accepted, or this bound.
const LINGER_MS = 5_000;
// No guard outlives this, even if Chrome never settles the command it wraps.
const GUARD_MS = 15_000;
// A close whose prompt was refused (or never answered) keeps the tab open.
const CLOSE_MS = 10_000;

export function createHubLeaveGuard({ chromeApi = globalThis.chrome, lingerMs = LINGER_MS, guardMs = GUARD_MS,
  closeTimeoutMs = CLOSE_MS } = {}) {
  // Tab id -> live guards. A guard exists only while an authorized command of
  // the current session leaves that tab.
  const guards = new Map();
  // Tab id -> accepted prompts whose javascriptDialogClosed is ours too. Kept
  // apart from the guards: the close can follow the guard's release.
  const accepted = new Map();
  // Tab id -> { timer, prompted } for an explicit Page.close in flight: its
  // prompt is the caller's, so no guard on that tab answers one until that
  // prompt closes, the agent's own close supersedes it, or the bound passes.
  const closing = new Map();
  const endClosing = (tabId) => {
    clearTimeout(closing.get(tabId)?.timer);
    closing.delete(tabId);
  };

  function release(guard) {
    const set = guards.get(guard.tabId);
    if (!set?.delete(guard)) return;
    clearTimeout(guard.timer);
    clearTimeout(guard.cap);
    if (set.size === 0) guards.delete(guard.tabId);
  }
  // The tab left (or was asked to): dispatched guards are done once answered.
  const releaseLingering = (tabId) => {
    for (const guard of [...(guards.get(tabId) ?? [])]) {
      if (!guard.armed) continue;
      guard.left = true;
      if (guard.lingering) release(guard);
    }
  };
  // Loading starts only once any prompt has been answered.
  chromeApi.tabs.onUpdated.addListener((tabId, change) => {
    if (change?.status === "loading") releaseLingering(tabId);
  });
  chromeApi.tabs.onRemoved.addListener((tabId) => {
    for (const guard of [...(guards.get(tabId) ?? [])]) release(guard);
    accepted.delete(tabId);
    endClosing(tabId);
  });

  /**
   * Called for every native debugger event of a tab whose access is current.
   * True means the event was this guard's own leave prompt (or its close) and
   * must not be forwarded: the agent asked to leave, so reporting a dialog would
   * only abort its own command. forward() delivers the opening event after all
   * if Chrome refuses the answer, so the agent can still see and answer it.
   */
  function intercept(source, method, params, forward) {
    const tabId = source?.tabId;
    // Only the tab's own session: the top document's prompt, the one an own
    // close or top-level navigation raises.
    if (typeof tabId !== "number" || source.sessionId) return false;
    if (method === "Page.javascriptDialogOpening") {
      if (params?.type === "beforeunload" && closing.has(tabId)) {
        closing.get(tabId).prompted = true;
        return false;
      }
      // Only a dispatched guard whose session is still current (not stopped or replaced) answers.
      if (params?.type !== "beforeunload" ||
          ![...(guards.get(tabId) ?? [])].some((guard) => guard.armed && guard.isCurrent())) {
        return false;
      }
      accepted.set(tabId, (accepted.get(tabId) ?? 0) + 1);
      void Promise.resolve()
        .then(() => chromeApi.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", { accept: true }))
        .catch(() => {
          // Not answered: the prompt is the agent's (or user's) to see again.
          const left = (accepted.get(tabId) ?? 1) - 1;
          if (left) accepted.set(tabId, left);
          else accepted.delete(tabId);
          forward?.();
        });
      releaseLingering(tabId);
      return true;
    }
    // The explicit close's prompt was answered (e.g. Stay): later own leaves are guarded again.
    if (method === "Page.javascriptDialogClosed" && !accepted.get(tabId) && closing.get(tabId)?.prompted) {
      endClosing(tabId);
      return false;
    }
    if (method === "Page.javascriptDialogClosed" && accepted.get(tabId)) {
      const left = accepted.get(tabId) - 1;
      if (left) accepted.set(tabId, left);
      else accepted.delete(tabId);
      return true;
    }
    return false;
  }

  /**
   * Runs one own leave of the tab with its prompt accepted. leave(arm) calls
   * arm() in the same synchronous step as its native dispatch, after its last
   * authority check: a prompt before that is not ours. timeout bounds the whole
   * operation, preparation included; once it fires, expired() is true and the
   * leave must not start. prepare() runs before the first native effect.
   */
  async function run(tabId, isCurrent, leave, { linger = false, timeout, prepare } = {}) {
    const guard = { tabId, isCurrent, armed: false, lingering: false, left: false, timer: undefined,
      cap: undefined };
    let set = guards.get(tabId);
    if (!set) guards.set(tabId, (set = new Set()));
    set.add(guard);
    guard.cap = setTimeout(() => release(guard), guardMs);
    // An expired (released) guard is not re-armed: the leave then runs unguarded.
    const arm = () => { if (guards.get(tabId)?.has(guard)) guard.armed = true; };
    let answered = false;
    let expired = false;
    try {
      const leaving = (async () => {
        prepare?.();
        // Chrome reports dialogs only to a session with Page enabled; an agent
        // that already enabled it is unaffected by enabling it again. Not
        // awaited (its reply can wait behind a modal dialog): Chrome handles a
        // session's commands in order, so it is enabled before the leave, and
        // the caller's authority checks stay in the same step as its dispatch.
        void chromeApi.debugger.sendCommand({ tabId }, "Page.enable", {}).catch(() => {});
        return leave(arm, () => expired);
      })();
      const result = timeout ? await bounded(leaving, timeout, () => { expired = true; }) : await leaving;
      answered = true;
      return result;
    } finally {
      if (answered && linger && !guard.left && guards.get(tabId)?.has(guard)) {
        guard.lingering = true;
        guard.timer = setTimeout(() => release(guard), lingerMs);
      } else {
        release(guard);
      }
    }
  }
  function bounded(pending, { ms, message }, onExpire) {
    Promise.resolve(pending).catch(() => {});
    let timer;
    return Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => { onExpire?.(); reject(new Error(message)); }, ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  const closeBound = (tabId) => ({ ms: closeTimeoutMs,
    message: `tab ${tabId} did not close within ${Math.round(closeTimeoutMs / 1000)} s; ` +
      "the page may be asking to confirm leaving" });

  return {
    intercept,
    /**
     * Wraps one agent cdp dispatch; undefined for methods that do not leave the
     * document. dispatch(arm) rechecks authority, then calls arm() and dispatches.
     */
    navigation(target, method, dispatch, isCurrent) {
      // A child session's navigation is left as it was.
      if (target.sessionId) return undefined;
      // Page.close asks for the page's beforeunload: that prompt is the caller's.
      if (method === "Page.close") {
        for (const guard of [...(guards.get(target.tabId) ?? [])]) release(guard);
        endClosing(target.tabId);
        closing.set(target.tabId, { prompted: false, timer: setTimeout(() => closing.delete(target.tabId), guardMs) });
        return undefined;
      }
      if (!NAVIGATIONS.has(method)) return undefined;
      return run(target.tabId, isCurrent, dispatch, { linger: method !== "Page.navigate" });
    },
    /**
     * Closes a tab the agent may control. attach() acquires (or reuses) this
     * session's debugger so the prompt can be answered; it resolves the
     * acquisition's currency (session and that exact attachment) and a release()
     * that lets go of a debugger this close acquired itself. requireTab()
     * rechecks access right before Chrome is asked to close. A tab that cannot be
     * attached is closed as before, without prompt handling. A prompt after Stop,
     * session replacement or detach is left to the user. Both paths fail bounded
     * when the tab stays open, and a close that timed out never starts. admit()
     * takes the command's admission before the first native effect.
     */
    async close(tabId, { attach, requireTab, admit }) {
      let acquired;
      try {
        acquired = await attach();
      } catch {
        let expired = false;
        return bounded((async () => {
          await requireTab();
          if (expired) throw new Error(closeBound(tabId).message);
          admit();
          return chromeApi.tabs.remove(tabId);
        })(), closeBound(tabId), () => { expired = true; });
      }
      try {
        return await run(tabId, acquired.isCurrent, async (arm, expired) => {
          await requireTab();
          if (expired()) throw new Error(closeBound(tabId).message);
          admit();
          // The agent's own close supersedes an earlier Page.close of this tab,
          // unless Chrome refuses it (e.g. the tab strip is being dragged).
          const superseded = closing.get(tabId);
          endClosing(tabId);
          arm();
          try {
            return await chromeApi.tabs.remove(tabId);
          } catch (error) {
            if (superseded && !closing.has(tabId)) {
              closing.set(tabId, { prompted: superseded.prompted,
                timer: setTimeout(() => closing.delete(tabId), guardMs) });
            }
            throw error;
          }
        }, { timeout: closeBound(tabId), prepare: admit });
      } catch (error) {
        await Promise.resolve().then(acquired.release).catch(() => {});
        throw error;
      }
    },
    /** Test and diagnostics view: tabs with a live guard. */
    guardedTabs: () => [...guards.keys()],
  };
}
