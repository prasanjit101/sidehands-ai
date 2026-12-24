// The glow around the page the agent works in (spec §14), for a user looking at that tab. One element, drawn from an
// isolated world: the page's scripts can see that it is there, but not its state or what draws it.

import type { CdpTarget } from './target';

export type Glow = 'working' | 'attention';
/** Also the toolbar badge's colours. */
export const GLOW_COLOR: Record<Glow, string> = { working: '#1a73e8', attention: '#d93025' };

const WORLD = 'sidehands-glow';
/** Told again this often, the page keeps its glow, and a page without one gets it. */
const BEAT_MS = 2_000;
/** Told nothing for this long, it drops it: the worker or the debugger is gone, or the page is back from the cache. */
const LIFE_MS = 5_000;
/** Until then a page whose HTML is still arriving gets none: it must stay the last node of the body (see DRAW). */
const LOADING_MS = 5_000;
/** The most a screenshot keeps it away; longer than the capture's own deadline (lib/cdp/actions.ts). */
const CAPTURE_MS = 10_000;

/** What the page can see: every rule is `!important`, so no style of the page can change it. */
const HOST = ['all:initial', 'position:fixed', 'inset:0', 'z-index:2147483647', 'pointer-events:none'].map((rule) => `${rule} !important`).join(';');
/** What it can't. High-contrast themes drop shadows unless told not to. */
const EDGE = 'position:absolute;inset:0;forced-color-adjust:none;box-shadow:';
const shadow = (color: string) => `inset 0 0 0 3px ${color},inset 0 0 24px ${color}`;

// `look` is a box-shadow, 'none' (there, unseen) or null (gone). It is set inside a closed shadow root, so the page sees one
// element that never changes: a page that knew when a screenshot is taken could show the model something the user never
// sees. An <aside>, since a page can define a custom element and be handed its shadow root. `add` is false for a change of
// look: a page that takes the element out would otherwise see it come back at that moment.
// It goes last in the body: React rebuilds a page it takes over, typed text and all, over an extra node anywhere else. As a
// popover it is laid out against the window even when the page moves its body, and above what the page already shows.
// ponytail: a dialog or full-screen element opened later covers it, and a bare SVG file shows none.
const DRAW = `(function (look, add) {
  var w = globalThis, host = w.__shGlow, make = function (tag) { return document.createElementNS('http://www.w3.org/1999/xhtml', tag); };
  clearTimeout(w.__shGlowTimer);
  if (look === null) { if (host) host.remove(); return; }
  if (!add && !(host && host.isConnected)) return;
  if (document.readyState === 'loading' && performance.now() < ${LOADING_MS}) return;
  if (!host) {
    host = w.__shGlow = make('aside');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('popover', 'manual');
    host.style.cssText = '${HOST}';
    w.__shGlowEdge = host.attachShadow({ mode: 'closed' }).appendChild(make('div'));
  }
  w.__shGlowEdge.style.cssText = '${EDGE}' + look;
  if (!host.isConnected) { document.body.appendChild(host); host.showPopover(); }
  w.__shGlowTimer = setTimeout(function () { host.remove(); }, ${LIFE_MS});
})`;

/**
 * `blocked`: a dialog is open, and the page answers nothing until it closes. `inView`: the tab is the selected one of its
 * window; a page nobody looks at gets no element, which would only tell its scripts about the agent.
 */
export function pageGlow(t: Pick<CdpTarget, 'send' | 'mainFrameId' | 'documentEpoch'>, blocked: () => boolean, inView: () => Promise<boolean>) {
  let glow: Glow | null = null;
  let beat: ReturnType<typeof setInterval> | undefined;
  let awayUntil = 0;
  /** The page was last told to have one, seen or not. */
  let there = false;
  let world: { epoch: number; ready: Promise<number>; id?: number } | undefined;

  const draw = (contextId: number, look: string | null, add = false) => {
    there = look !== null;
    return t.send('Runtime.evaluate', { expression: `${DRAW}(${JSON.stringify(look)}, ${add})`, contextId, silent: true });
  };

  /** Best effort: a page that is leaving, cannot be drawn on, or is under a dialog is tried again on the next beat. */
  async function paint(add: boolean): Promise<void> {
    if (blocked()) return;
    const seen = await inView();
    if (!seen && !there) return;
    if (world?.epoch !== t.documentEpoch) {
      const ready = t.send('Page.createIsolatedWorld', { frameId: t.mainFrameId, worldName: WORLD }).then((r) => r.executionContextId as number);
      world = { epoch: t.documentEpoch, ready };
    }
    const w = world;
    try {
      w.id = await w.ready;
      await draw(w.id, seen && glow ? (Date.now() < awayUntil ? 'none' : shadow(GLOW_COLOR[glow])) : null, add);
    } catch {
      if (world === w) world = undefined;
    }
  }

  return {
    set(next: Glow | null): void {
      if (next === glow) return;
      const first = glow === null;
      glow = next;
      // One beat from start to end: a page can time it, so a change of colour must not shift it.
      if (next === null) clearInterval(beat);
      else if (first) beat = setInterval(() => void paint(true), BEAT_MS);
      void paint(first);
    },
    /** The page's HTML has arrived, or the user came to the tab (`add`) or maybe left it. */
    refresh(add: boolean): void {
      if (glow) void paint(add);
    },
    /** Takes a screenshot without it. */
    async away<T>(capture: () => Promise<T>): Promise<T> {
      if (!glow) return capture();
      const until = (awayUntil = Date.now() + CAPTURE_MS);
      await paint(false);
      try {
        return await capture();
      } finally {
        // Not when the caller gave this one up and is taking another.
        if (awayUntil === until) {
          awayUntil = 0;
          if (glow) void paint(false);
        }
      }
    },
    /** Sent before it returns, so the debugger can be let go right after: what is sent first arrives first. */
    stop(): void {
      clearInterval(beat);
      if (there && world?.id !== undefined && world.epoch === t.documentEpoch) draw(world.id, null).catch(() => {});
      glow = null;
    },
  };
}
