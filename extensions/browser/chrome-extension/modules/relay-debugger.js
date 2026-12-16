// Chrome refuses chrome.debugger.attach while the tab holds another extension's
// frame (password managers inject them into login fields). A reload usually
// clears it until that extension injects again.
const FOREIGN_EXTENSION_FRAME = /^Cannot access a chrome-extension:\/\/ URL of different extension\.?$/u;
const RELOAD_RECOVERY = { completeTimeoutMs: 15_000, retryDelayMs: 1_000, pollMs: 100 };

const isForeignFrameError = (error) => FOREIGN_EXTENSION_FRAME.test(String(error?.message ?? ""));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Physical debugger attachments and cleanup debt belong to exact native acquisitions. */
export function createRelayDebugger({ policy, requireAutomationAllowed, beforeAttach, afterDetach,
  reloadRecovery = RELOAD_RECOVERY }) {
  const recovery = { ...RELOAD_RECOVERY, ...reloadRecovery };
  // Tab id -> the issued reload's bounded load wait. It outlives the acquisition
  // that issued it, so a successor waits for that load instead of reloading again.
  const reloads = new Map();

  function reloadTab(tabId) {
    const inFlight = reloads.get(tabId);
    if (inFlight) {
      return inFlight;
    }
    // Resolves true once the reload was seen to finish loading; false means it
    // did not within the bound (e.g. the page's "Reload site?" prompt is still
    // waiting: the tab can already read "loading" while it does).
    const loaded = (async () => {
      let loading = false;
      let complete = false;
      const observe = (updatedId, change) => {
        if (updatedId !== tabId) return;
        if (change.status === "loading") loading = true;
        if (change.status === "complete" && loading) complete = true;
      };
      chrome.tabs.onUpdated.addListener(observe);
      try {
        // Monotonic: a wall-clock adjustment must not stretch the bounded wait.
        // Without an observed "loading" the deadline is the fallback.
        const deadline = performance.now() + recovery.completeTimeoutMs;
        const reloading = chrome.tabs.reload(tabId);
        reloading.catch(() => {});
        await Promise.race([reloading, sleep(recovery.completeTimeoutMs)]);
        while (!complete && performance.now() < deadline) {
          await sleep(Math.min(recovery.pollMs, Math.max(0, deadline - performance.now())));
          const remaining = deadline - performance.now();
          if (complete || remaining <= 0) break;
          // Snapshots back the events: either can be the first to show a state.
          const lookup = chrome.tabs.get(tabId);
          lookup.catch(() => {});
          const tab = await Promise.race([lookup, sleep(remaining)]);
          if (tab?.status === "loading") loading = true;
          if (tab?.status === "complete" && loading) complete = true;
        }
      } finally {
        chrome.tabs.onUpdated.removeListener(observe);
      }
      return complete;
    })();
    reloads.set(tabId, loaded);
    void loaded
      .finally(() => {
        if (reloads.get(tabId) === loaded) reloads.delete(tabId);
      })
      .catch(() => {});
    return loaded;
  }
  function throwCleanupErrors(errors) {
    if (errors.length) {
      throw new AggregateError(
        errors,
        `Debugger cleanup incomplete: ${errors.map(String).join("; ")}`,
      );
    }
  }
  const attachments = new Map();
  const owners = new Set();
  let admission = 0;

  function invalidate(record) {
    if (!record.retired) {
      policy.retireTabDocument(record.tabId);
      record.retired = true;
      record.epoch = undefined;
    }
  }

  function forget(record) {
    if (attachments.get(record.tabId) === record) {
      if (record.previous && !record.previous.closed) {
        attachments.set(record.tabId, record.previous);
      } else {
        attachments.delete(record.tabId);
      }
    }
    record.owned?.delete(record);
    record.released?.();
  }

  function cleanup(record) {
    invalidate(record);
    if (record.cleaning) {
      return record.cleaning;
    }
    const cleaning = Promise.resolve().then(async () => {
      // Access closes immediately; dispatched acquisition/detach still drains
      // before a successor can use this tab. No evaluation/body read is awaited.
      await Promise.allSettled([record.pending]);
      await record.previousCleanup;
      if (record.native && !record.closed) {
        const target = record.targetId ? { targetId: record.targetId } : { tabId: record.tabId };
        try {
          await chrome.debugger.detach(target);
        } catch (error) {
          // GetForId + FindClientHost prove absence of this exact host/client.
          // NoTab fails before either lookup and never settles native debt.
          if (
            !record.closed &&
            !(
              record.targetId &&
              (error?.message === `No target with given id ${record.targetId}.` ||
                error?.message ===
                  `Debugger is not attached to the target with id: ${record.targetId}.`)
            )
          ) {
            throw error;
          }
        }
      }
      record.closed = true;
      await afterDetach?.(record.tabId);
      forget(record);
    });
    record.cleaning = cleaning;
    void cleaning
      .finally(() => {
        record.cleaning = undefined;
      })
      .catch(() => {});
    return cleaning;
  }

  function detach(tabId) {
    const record = attachments.get(tabId);
    return record ? cleanup(record) : Promise.resolve();
  }

  function nativeDetached(tabId) {
    let record = attachments.get(tabId);
    // A new acquisition may be waiting on an older native client's cleanup.
    while (record?.previous && !record.previous.closed) {
      record = record.previous;
    }
    if (!record) {
      return;
    }
    invalidate(record);
    record.closed = true;
    void cleanup(record).catch((error) => console.warn("Debugger cleanup failed", error));
  }

  function createOwner(connectionIsCurrent) {
    const owned = new Set();
    let active = true;
    const isCurrent = () => active && connectionIsCurrent();
    const assertCurrent = () => {
      if (!isCurrent()) {
        throw new Error("Relay transport retired");
      }
    };
    function capture(tabId) {
      assertCurrent();
      const record = attachments.get(tabId);
      if (!record?.epoch || record.retired || record.owner !== isCurrent) {
        throw new Error("Debugger is not attached");
      }
      return () => {
        assertCurrent();
        if (record.retired || attachments.get(tabId) !== record) {
          throw new Error("Debugger attachment retired");
        }
      };
    }
    // One recovery per acquisition: reload (or join a reload already in flight
    // for this tab), wait for the load, retry twice at most. Only this tab's
    // current, live-revalidated acquisition reloads; it never loops.
    async function attachNative(tabId, record, assertCallerCurrent, assertAcquisition, currentEpoch, setEpoch,
      recover) {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
        return;
      } catch (error) {
        if (!recover || !isForeignFrameError(error)) {
          throw error;
        }
      }
      const attempted = currentEpoch();
      // Revalidate the live tab first: a revocation the native callback overtook
      // must stop the reload, not just the retry.
      await policy.requireTab(tabId, attempted);
      assertAcquisition();
      // The reload retires the document revision this epoch was captured
      // under; access itself (including its proven group) must stay unchanged.
      const renew = () => {
        assertCurrent();
        assertCallerCurrent();
        if (record.retired || attachments.get(tabId) !== record) {
          throw new Error("Debugger attachment retired");
        }
        const next = policy.renewDocumentEpoch(tabId, attempted);
        if (!next) {
          throw new Error(`tab ${tabId} access was revoked`);
        }
        return next;
      };
      const loaded = reloadTab(tabId);
      for (;;) {
        const settled = await Promise.race([
          loaded.then(() => true, () => true),
          sleep(recovery.pollMs).then(() => false),
        ]);
        renew();
        if (settled) break;
      }
      const reloaded = await loaded;
      // One document epoch for the reloaded page: a navigation after it, even
      // during the retry delay, revokes this acquisition instead of following it.
      setEpoch(renew());
      await policy.requireTab(tabId, currentEpoch());
      let lastError;
      for (let retry = 0; retry < 2; retry++) {
        if (retry > 0) await sleep(recovery.retryDelayMs);
        renew();
        assertAcquisition();
        try {
          await chrome.debugger.attach({ tabId }, "1.3");
          return;
        } catch (error) {
          if (!isForeignFrameError(error)) {
            throw error;
          }
          lastError = error;
        }
      }
      // Without a debugger the page's leave prompt cannot be answered here.
      throw new Error(
        reloaded
          ? "Tab blocked by another extension's frame (e.g. a password manager); reload did not clear it"
          : "Tab blocked by another extension's frame (e.g. a password manager); its reload did not finish, " +
            "the page may be asking to confirm leaving",
        { cause: lastError },
      );
    }
    // recover: false skips the reload recovery (a close does not reload first).
    async function attach(tabId, assertCallerCurrent, creationEpoch, admitNative = () => {}, { recover = true } = {}) {
      let epoch = creationEpoch ?? policy.capture(tabId);
      const assertAccess = () => {
        assertCurrent();
        assertCallerCurrent();
        if (!policy.epochIsCurrent(tabId, epoch)) {
          throw new Error(`tab ${tabId} access was revoked`);
        }
      };
      assertAccess();
      const previous = attachments.get(tabId);
      if (previous && !previous.retired && previous.owner === isCurrent) {
        const result = previous.pending
          ? await previous.pending
          : { targetId: previous.targetId, assertCurrent: capture(tabId) };
        await policy.requireTab(tabId, epoch);
        assertAccess();
        result.assertCurrent();
        return result;
      }
      const record = {
        tabId,
        owner: isCurrent,
        owned,
        previous,
        retired: false,
        epoch: undefined,
        released: () => {
          if (!active && owned.size === 0) {
            owners.delete(owner);
          }
        },
      };
      admission++;
      attachments.set(tabId, record);
      owned.add(record);
      const assertAcquisition = () => {
        assertAccess();
        if (record.retired || attachments.get(tabId) !== record) {
          throw new Error("Debugger attachment retired");
        }
      };
      const pending = Promise.resolve().then(async () => {
        if (previous) {
          record.previousCleanup = cleanup(previous);
          await record.previousCleanup;
          record.previous = undefined;
        }
        assertAcquisition();
        await requireAutomationAllowed();
        assertAcquisition();
        await policy.requireTab(tabId, epoch);
        assertAcquisition();
        await beforeAttach?.(tabId);
        record.prepared = true;
        assertAcquisition();
        admitNative();
        await attachNative(tabId, record, assertCallerCurrent, assertAcquisition, () => epoch, (next) => {
          epoch = next;
        }, recover);
        // Mint only on native success. Identity discovery is cleanup authority
        // even when access/socket closure overtakes the native callback.
        record.native = {};
        if (!record.closed) {
          const result = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
          const targetId = result?.targetInfo?.targetId;
          if (typeof targetId !== "string" || !targetId) {
            throw new Error("Debugger target identity unavailable");
          }
          record.targetId = targetId;
        }
        await policy.requireTab(tabId, epoch);
        assertAcquisition();
        record.epoch = epoch;
        return { targetId: record.targetId, assertCurrent: capture(tabId) };
      });
      record.pending = pending;
      try {
        return await pending;
      } catch (error) {
        invalidate(record);
        if (record.native) {
          const [cleanupResult] = await Promise.allSettled([cleanup(record)]);
          if (cleanupResult.status === "rejected") {
            throw new Error(
              `Debugger acquisition failed: ${String(error)}; cleanup incomplete: ${String(cleanupResult.reason)}`,
              { cause: error },
            );
          }
        } else {
          if (record.prepared) await afterDetach?.(tabId);
          forget(record);
        }
        throw error;
      } finally {
        record.pending = undefined;
      }
    }
    const owner = {
      isCurrent,
      attach,
      capture,
      requireTab: async (tabId, epoch, afterNavigation = false) => {
        assertCurrent();
        const tab = await policy.requireTab(tabId, epoch, afterNavigation);
        assertCurrent();
        return tab;
      },
      detach: (tabId) => {
        assertCurrent();
        return detach(tabId);
      },
      retire: async () => {
        active = false;
        const results = await Promise.allSettled([...owned].map(cleanup));
        if (owned.size === 0) {
          owners.delete(owner);
        }
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        throwCleanupErrors(errors);
      },
    };
    owners.add(owner);
    return owner;
  }
  return {
    attachments,
    nativeDetached,
    detach,
    createOwner,
    detachAll: async (inherited = false) => {
      const capturedAdmission = admission;
      const results = await Promise.allSettled([...owners].map((owner) => owner.retire()));
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (inherited) {
        try {
          const targets = await chrome.debugger.getTargets();
          if (admission !== capturedAdmission) {
            throw new Error("Debugger cleanup superseded by new attachment");
          }
          const cleanups = targets
            .filter((target) => target.attached && typeof target.tabId === "number")
            .map(async (target) => {
              if (attachments.has(target.tabId)) {
                return detach(target.tabId);
              }
              if (typeof target.id !== "string" || !target.id) {
                throw new Error("Inherited debugger identity unavailable");
              }
              const record = {
                tabId: target.tabId,
                targetId: target.id,
                native: {},
                retired: true,
              };
              attachments.set(target.tabId, record);
              return cleanup(record);
            });
          for (const result of await Promise.allSettled(cleanups)) {
            if (result.status === "rejected") {
              errors.push(result.reason);
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }
      throwCleanupErrors(errors);
    },
  };
}
