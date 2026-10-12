// Task-grant coverage rules (spec §10.1, §9.5.3, §9.6.5). Pure; the controller owns the grant list.
// Origins are compared as exact `URL.origin` serializations (scheme + host + port). A mismatch in
// representation fails closed: the user is asked again.

import type { Grant, ScriptEffect } from '../shared/types';

const GRANTABLE_EFFECTS: ReadonlySet<ScriptEffect> = new Set<ScriptEffect>(['ui_state', 'form_values']);

// Identity fields come from persisted records and CDP payloads; a missing one never matches another
// missing one (undefined === undefined would otherwise grant).
function present(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

// Opaque origins (sandboxed frames, data:, about:blank) serialize as "null" and are never same-origin
// with anything, including each other, so a grant can't be scoped to one.
function siteOrigin(origin: string): boolean {
  return present(origin) && origin !== 'null';
}

/**
 * Spec §9.5.3: a task grant can cover only isolated-world scripts whose declared effects are all
 * ui_state/form_values. An empty effects list declares nothing checkable, so it is not grantable.
 */
export function actionScriptGrantable(req: { world: 'isolated' | 'page'; effects: ScriptEffect[] }): boolean {
  return (
    req.world === 'isolated' &&
    Array.isArray(req.effects) &&
    req.effects.length > 0 &&
    req.effects.every((e) => GRANTABLE_EFFECTS.has(e))
  );
}

export function actionGrantCovers(
  g: Grant,
  req: { origin: string; world: 'isolated' | 'page'; effects: ScriptEffect[] },
): boolean {
  return g.kind === 'action_script' && siteOrigin(req.origin) && g.origin === req.origin && actionScriptGrantable(req);
}

/** Spec §9.6.5: bound to tool name, origin, and definition hash; a changed definition (A38) asks again. */
export function webmcpGrantCovers(g: Grant, req: { toolName: string; origin: string; definitionHash: string }): boolean {
  return (
    g.kind === 'webmcp' &&
    siteOrigin(req.origin) &&
    g.origin === req.origin &&
    present(req.toolName) &&
    g.toolName === req.toolName &&
    present(req.definitionHash) &&
    g.definitionHash === req.definitionHash
  );
}

/**
 * Spec §10.1, A46: grants end when the assigned tab's top-level origin changes — all of them, even one
 * whose own origin equals the new one (e.g. granted for a cross-origin frame on that origin). Coming
 * back later doesn't revive them; a same-origin navigation keeps them.
 *
 * `previousOrigin` is the tab's top-level origin before the navigation. It is required: a grant's own
 * origin can't stand in for it (a frame grant would survive the tab moving to the frame's origin). A
 * missing or opaque origin on either side fails closed.
 */
export function grantsAfterOriginChange(grants: Grant[], newOrigin: string, previousOrigin: string): Grant[] {
  return siteOrigin(newOrigin) && previousOrigin === newOrigin ? grants : [];
}
