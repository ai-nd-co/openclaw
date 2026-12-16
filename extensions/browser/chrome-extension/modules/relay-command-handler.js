/** Build the authenticated application-command dispatcher for the relay socket. */
export function createRelayCommandHandler({
  send,
  isCurrent,
  attachDebugger,
  detachDebugger,
  createTab,
  focusWindowForTab,
  scheduleTabsSync,
  captureDebugger,
  captureAccess,
  requireAccessibleTab,
  requireNavigatedTab,
  navigateTab,
  captureCommandAuthority,
  captureCommandAdmission,
  beforeNativeCommand,
  guardNavigation,
  closeTab,
}) {
  const inputDispatches = new Map();
  return async (message) => {
    const { seq } = message;
    const commandHasAuthority = captureCommandAuthority?.(message) ?? (() => true);
    const commandCanStart = captureCommandAdmission?.(message) ?? (() => true);
    let admitted = false;
    let releaseInput;
    const assertCurrent = () => {
      if (!isCurrent() || !commandHasAuthority()) {
        throw new Error("relay connection was replaced or closed");
      }
    };
    const reply = (frame) => {
      assertCurrent();
      send(frame);
    };
    const admitNative = () => {
      assertCurrent();
      if (!admitted && !commandCanStart()) throw new Error("relay command admission expired");
      admitted = true;
    };
    const requireTab = async (tabId, epoch, check = requireAccessibleTab) => {
      assertCurrent();
      const tab = await check(tabId, epoch);
      assertCurrent();
      return tab;
    };
    try {
      assertCurrent();
      switch (message.type) {
        case "ping":
          reply({ type: "pong" });
          return;
        case "attach": {
          const attached = await attachDebugger(message.tabId, assertCurrent, undefined, admitNative);
          attached.assertCurrent();
          reply({ type: "result", seq, result: { targetId: attached.targetId } });
          return;
        }
        case "detach":
          admitNative();
          await detachDebugger(message.tabId);
          reply({ type: "result", seq, result: {} });
          return;
        case "cdp": {
          const assertAttachment = captureDebugger(message.tabId);
          const epoch = captureAccess(message.tabId, message.method);
          if (typeof message.method === "string" && message.method.startsWith("Input.")) {
            // Clients pipeline press/release. Keep each tab's native dispatch order
            // across policy awaits without serializing unrelated commands or replies.
            const previous = inputDispatches.get(message.tabId);
            const dispatched = new Promise((resolve) => {
              releaseInput = () => {
                resolve();
                if (inputDispatches.get(message.tabId) === dispatched) {
                  inputDispatches.delete(message.tabId);
                }
              };
            });
            inputDispatches.set(message.tabId, dispatched);
            await previous;
          }
          await requireTab(message.tabId, epoch);
          assertAttachment();
          const target = message.sessionId
            ? { tabId: message.tabId, sessionId: message.sessionId }
            : { tabId: message.tabId };
          // Provenance preflight and navigation share the command's original
          // native generation, including policy awaits before either dispatch.
          const sendCommand = async (method, params) => {
            admitNative();
            const assertDocument = beforeNativeCommand
              ? await beforeNativeCommand(target, method, params, assertCurrent)
              : undefined;
            assertCurrent();
            assertAttachment();
            assertDocument?.();
            const assertNativeCurrent = () => { assertCurrent(); assertAttachment(); assertDocument?.(); };
            // A leave guard may outlive this reply; it ends with this attachment.
            const attachmentIsCurrent = () => { try { assertAttachment(); return true; } catch { return false; } };
            const dispatch = () =>
              chrome.debugger.sendCommand(target, assertDocument?.method ?? method, assertDocument?.params ?? params);
            // An own navigation may first prepare for its leave prompt, so it
            // re-checks authority after that await.
            const pending = assertDocument?.execute
              ? assertDocument.execute(assertNativeCurrent)
              : guardNavigation?.(target, assertDocument?.method ?? method, (arm) => {
                // Same synchronous step as the checks above: no await before dispatch.
                assertNativeCurrent();
                arm();
                return dispatch();
              }, () => isCurrent() && attachmentIsCurrent()) ??
                dispatch();
            releaseInput?.();
            releaseInput = undefined;
            const result = await pending;
            assertAttachment();
            await assertDocument?.after?.(result);
            return result;
          };
          // The controlled blank document outlives this command: once answered,
          // it belongs to the connection, like a handed-off created tab below.
          let answered = false;
          const controlledBlank =
            !message.sessionId &&
            message.method === "Page.navigate" &&
            message.params?.url === "about:blank";
          const result = controlledBlank
            ? await navigateTab(message.tabId, epoch, message.params,
                () => isCurrent() && (answered || commandHasAuthority()), sendCommand)
            : await sendCommand(message.method, message.params ?? {});
          assertAttachment();
          await requireTab(
            message.tabId,
            epoch,
            controlledBlank ? requireNavigatedTab : requireAccessibleTab,
          );
          assertAttachment();
          reply({ type: "result", seq, result: result ?? {} });
          answered = true;
          return;
        }
        case "createTab": {
          // Creation runs under this command's deadline. Its reply retires the
          // command, not the handed-off tab: that belongs to the connection, as an
          // initial about:blank tab keeps its creator record until it navigates.
          let handedOff = false;
          await createTab(message, {
            admitNative,
            isCurrent: () => isCurrent() && (handedOff || commandHasAuthority()),
            attachDebugger,
            handoff: (result) => {
              reply({ type: "result", seq, result });
              handedOff = true;
            },
          });
          scheduleTabsSync();
          return;
        }
        case "closeTab": {
          const epoch = captureAccess(message.tabId);
          await requireTab(message.tabId, epoch);
          // Chrome closes the debugger with the tab. Detaching first would retire
          // the controlled document's authority before its explicit close can run.
          if (closeTab) {
            await closeTab(message.tabId, {
              // Admission is taken by the first native effect: a fresh attach,
              // or (reusing an attachment) the close itself.
              attach: async () => {
                let held = true;
                try { captureDebugger(message.tabId); } catch { held = false; }
                const attached = await attachDebugger(message.tabId, assertCurrent, undefined, admitNative,
                  { recover: false });
                attached.assertCurrent();
                const current = () => { try { attached.assertCurrent(); return true; } catch { return false; } };
                return {
                  isCurrent: () => isCurrent() && current(),
                  // Only a debugger this close acquired, and only that acquisition.
                  release: async () => { if (!held && current()) await detachDebugger(message.tabId); },
                };
              },
              requireTab: () => requireTab(message.tabId, epoch),
              admit: admitNative,
            });
          } else {
            admitNative();
            await chrome.tabs.remove(message.tabId);
          }
          reply({ type: "result", seq, result: {} });
          return;
        }
        case "activateTab": {
          const epoch = captureAccess(message.tabId);
          const tab = await requireTab(message.tabId, epoch);
          admitNative();
          await chrome.tabs.update(message.tabId, { active: true });
          await requireTab(message.tabId, epoch);
          await focusWindowForTab(tab);
          await requireTab(message.tabId, epoch);
          reply({ type: "result", seq, result: {} });
          return;
        }
        default:
          if (typeof seq === "number") {
            reply({ type: "error", seq, message: `unknown relay command: ${message.type}` });
          }
      }
    } catch (error) {
      if (typeof seq === "number" && isCurrent()) {
        send({
          type: "error",
          seq,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      releaseInput?.();
    }
  };
}
