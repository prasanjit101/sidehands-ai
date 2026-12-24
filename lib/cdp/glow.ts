// The glow around the page the agent works in (spec §14), for a user looking at that tab. One element, drawn from an
// isolated world, where the page's scripts can see it but not reach what draws it.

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

/** Every rule is `!important`, so no style of the page can change it. High-contrast themes drop shadows unless told not to. */
const css = (color: string) =>
  ['all:initial', 'forced-color-adjust:none', 'position:fixed', 'inset:0', 'z-index:2147483647', 'pointer-events:none', `box-shadow:inset 0 0 0 3px ${color},inset 0 0 24px ${color}`]
    .map((rule) => `${rule} !important`)
    .join(';');

// Nothing is written while the look stays the same: a page that watches its own document is not woken every beat.
// It goes last in the body: React rebuilds a page it takes over, typed text and all, over an extra node anywhere else. As a
// popover it is laid out against the window even when the page moves its body, and above what the page already shows.
// ponytail: a dialog or full-screen element opened later covers it, and a bare SVG file shows none.
const DRAW = `(function (css) {
  var w = globalThis, el = w.__shGlow;
  clearTimeout(w.__shGlowTimer);
  if (!css) { if (el) el.remove(); return; }
  if (document.readyState === 'loading' && performance.now() < ${LOADING_MS}) return;
  if (!el) {
    el = w.__shGlow = document.createElementNS('http://www.w3.org/1999/xhtml', 'sidehands-glow');
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('popover', 'manual');
  }
  if (w.__shGlowCss !== css) el.style.cssText = w.__shGlowCss = css;
  if (!el.isConnected) { document.body.appendChild(el); el.showPopover(); }
  w.__shGlowTimer = setTimeout(function () { el.remove(); }, ${LIFE_MS});
})`;

/** `blocked`: a dialog is open, and the page answers nothing until it closes. */
export function pageGlow(t: Pick<CdpTarget, 'send' | 'mainFrameId' | 'documentEpoch'>, blocked: () => boolean) {
  let glow: Glow | null = null;
  let beat: ReturnType<typeof setInterval> | undefined;
  let awayUntil = 0;
  /** The page was last told to show one. */
  let shown = false;
  let world: { epoch: number; ready: Promise<number>; id?: number } | undefined;

  const draw = (contextId: number, g: Glow | null) => {
    shown = g !== null;
    return t.send('Runtime.evaluate', { expression: `${DRAW}(${JSON.stringify(g && css(GLOW_COLOR[g]))})`, contextId, silent: true });
  };

  /** Best effort: a page that is leaving, cannot be drawn on, or is under a dialog is tried again on the next beat. */
  async function paint(): Promise<void> {
    if (blocked()) return;
    if (world?.epoch !== t.documentEpoch) {
      const ready = t.send('Page.createIsolatedWorld', { frameId: t.mainFrameId, worldName: WORLD }).then((r) => r.executionContextId as number);
      world = { epoch: t.documentEpoch, ready };
    }
    const w = world;
    try {
      w.id = await w.ready;
      await draw(w.id, Date.now() < awayUntil ? null : glow);
    } catch {
      if (world === w) world = undefined;
    }
  }

  return {
    set(next: Glow | null): void {
      if (next === glow) return;
      glow = next;
      clearInterval(beat);
      if (next) beat = setInterval(() => void paint(), BEAT_MS);
      void paint();
    },
    /** The page's HTML has arrived. */
    loaded(): void {
      if (glow) void paint();
    },
    /** Takes a screenshot without it. */
    async away<T>(capture: () => Promise<T>): Promise<T> {
      if (!glow) return capture();
      const until = (awayUntil = Date.now() + CAPTURE_MS);
      await paint();
      try {
        return await capture();
      } finally {
        // Not when the caller gave this one up and is taking another.
        if (awayUntil === until) {
          awayUntil = 0;
          if (glow) void paint();
        }
      }
    },
    /** Sent before it returns, so the debugger can be let go right after: what is sent first arrives first. */
    stop(): void {
      clearInterval(beat);
      if (shown && world?.id !== undefined && world.epoch === t.documentEpoch) draw(world.id, null).catch(() => {});
      glow = null;
    },
  };
}
