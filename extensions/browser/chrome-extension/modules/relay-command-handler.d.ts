import type { CreatedTabOperation, TabAccessEpoch, TabAccessPolicy } from "./tab-access.js";
import type { BrowserTabSnapshot } from "./tab-eligibility.js";

type RequireRelayTab = (
  tabId: number,
  epoch: TabAccessEpoch,
) => ReturnType<TabAccessPolicy["requireTab"]>;

export function createRelayCommandHandler(params: {
  isCurrent: () => boolean;
  captureCommandAuthority?: (message: Record<string, unknown>) => () => boolean;
  captureCommandAdmission?: (message: Record<string, unknown>) => () => boolean;
  beforeNativeCommand?: (
    target: { tabId: number; sessionId?: string },
    method: string,
    params: Record<string, unknown>,
    assertCurrent: () => void,
  ) => Promise<(() => void) & { method?: string; params?: Record<string, unknown>; execute?(assertCurrent: () => void): unknown | Promise<unknown>; after?(result: unknown): void | Promise<void> }>;
  send: (message: Record<string, unknown>) => void;
  attachDebugger: CreatedTabOperation["attachDebugger"];
  detachDebugger: (tabId: number) => Promise<void>;
  createTab: (message: Record<string, unknown>, operation: CreatedTabOperation) => Promise<void>;
  focusWindowForTab: (tab: BrowserTabSnapshot) => Promise<void>;
  scheduleTabsSync: () => void;
  captureDebugger: (tabId: number) => () => void;
  captureAccess: (tabId: number, method?: string) => TabAccessEpoch;
  navigateTab: (
    tabId: number,
    epoch: TabAccessEpoch,
    params: Record<string, unknown>,
    isCurrent: () => boolean,
    sendCommand: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  ) => Promise<unknown>;
  /** Wraps an own navigation dispatch; undefined leaves the dispatch unchanged. */
  guardNavigation?: (
    target: { tabId: number; sessionId?: string },
    method: string,
    /** Synchronously rechecks authority, then calls arm() and dispatches. */
    dispatch: (arm: () => void) => Promise<unknown>,
    isCurrent: () => boolean,
  ) => Promise<unknown> | undefined;
  closeTab?: (
    tabId: number,
    operation: {
      /** Acquires (or reuses) the debugger; release() lets go only of one this close acquired. */
      attach: () => Promise<{ isCurrent: () => boolean; release: () => Promise<void> }>;
      /** Rechecks access right before Chrome is asked to close. */
      requireTab: () => Promise<unknown>;
      /** Takes the command's admission; called before the first native effect. */
      admit: () => void;
    },
  ) => Promise<unknown>;
  requireNavigatedTab: RequireRelayTab;
  requireAccessibleTab: RequireRelayTab;
}): (message: Record<string, unknown>) => Promise<void>;
