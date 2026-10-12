// Contract for the debugger-backed target of one assigned tab (spec §6.4).
// Implemented by lib/cdp/driver.ts; consumed by snapshot, actions, script runner, and WebMCP bridge.

export type CdpListener = (method: string, params: any, sessionId?: string) => void;

export interface CdpTarget {
  readonly tabId: number;
  readonly attached: boolean;
  /** Increments on every main-frame document change; invalidates refs and contexts (spec §8.1). */
  readonly documentEpoch: number;
  readonly mainFrameId: string | null;
  /** Last known main-frame URL. */
  readonly url: string;
  /**
   * Send a CDP command to this tab only (or to a flattened child session for OOPIFs).
   * Rejects when detached. Never targets another tab.
   */
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Subscribe to CDP events from this tab (and its child sessions). Returns unsubscribe. */
  on(listener: CdpListener): () => void;
}

/** High-level signals the driver raises to the session controller. */
export type TargetSignal =
  | {
      type: 'navigated';
      url: string;
      epoch: number;
      sameDocument: boolean;
      /** True when no agent action or page script requested it (omnibox, user back button). */
      userInitiated: boolean;
    }
  | {
      type: 'dialog';
      dialogType: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
      message: string;
      defaultPrompt?: string;
      url: string;
      /** alert dialogs are accepted by the driver and only reported (spec §2). */
      autoHandled: boolean;
    }
  | { type: 'detached'; reason: string };

export interface ConsoleEntry {
  level: 'error' | 'warning';
  text: string;
  url?: string;
  at: number;
}

export interface TabTarget extends CdpTarget {
  /** Idempotent. Releases all listeners. */
  detach(): Promise<void>;
  /** Respond to the currently open confirm/prompt/beforeunload dialog. */
  handleDialog(accept: boolean, promptText?: string): Promise<void>;
  /** Tell the driver the next main-frame navigation is agent-caused (navigate tool, clicks). */
  expectNavigation(windowMs?: number): void;
  /** Recent errors/warnings, oldest first, bounded. */
  consoleEntries(): ConsoleEntry[];
}
