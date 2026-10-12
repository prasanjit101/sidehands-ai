import { describe, expect, test } from 'vitest';
import {
  actionGrantCovers,
  actionScriptGrantable,
  grantsAfterOriginChange,
  webmcpGrantCovers,
} from '../../lib/session/grants';
import type { Grant, ScriptEffect } from '../../lib/shared/types';

const SITE = 'https://shop.example.com';
const actionGrant: Grant = { grantId: 'g1', kind: 'action_script', origin: SITE, createdAt: 1 };
const toolGrant: Grant = {
  grantId: 'g2',
  kind: 'webmcp',
  origin: SITE,
  toolName: 'search_products',
  definitionHash: 'abc123',
  createdAt: 1,
};
const script = (effects: ScriptEffect[], origin = SITE, world: 'isolated' | 'page' = 'isolated') => ({ origin, world, effects });
const call = (over: Partial<{ toolName: string; origin: string; definitionHash: string }> = {}) => ({
  toolName: 'search_products',
  origin: SITE,
  definitionHash: 'abc123',
  ...over,
});

describe('actionScriptGrantable (spec §9.5.3)', () => {
  test('isolated scripts limited to ui_state/form_values are grantable', () => {
    expect(actionScriptGrantable(script(['ui_state']))).toBe(true);
    expect(actionScriptGrantable(script(['form_values']))).toBe(true);
    expect(actionScriptGrantable(script(['ui_state', 'form_values']))).toBe(true);
  });

  test('any other declared effect is not grantable', () => {
    for (const e of ['submit', 'navigate', 'network', 'destructive'] as const) {
      expect(actionScriptGrantable(script([e])), e).toBe(false);
      expect(actionScriptGrantable(script(['ui_state', e])), `ui_state+${e}`).toBe(false);
    }
  });

  test('A45: a page-world script is never grantable', () => {
    expect(actionScriptGrantable(script(['ui_state'], SITE, 'page'))).toBe(false);
  });

  test('empty, missing, or unknown effects fail closed', () => {
    expect(actionScriptGrantable(script([]))).toBe(false);
    expect(actionScriptGrantable({ world: 'isolated', effects: undefined as unknown as ScriptEffect[] })).toBe(false);
    expect(actionScriptGrantable(script(['UI_STATE' as ScriptEffect]))).toBe(false);
    expect(actionScriptGrantable({ world: undefined as unknown as 'isolated', effects: ['ui_state'] })).toBe(false);
  });
});

describe('actionGrantCovers', () => {
  test('covers a later low-risk isolated script on the same origin', () => {
    expect(actionGrantCovers(actionGrant, script(['form_values']))).toBe(true);
  });

  test('A45: the task grant does not cover a page-world script', () => {
    expect(actionGrantCovers(actionGrant, script(['ui_state'], SITE, 'page'))).toBe(false);
  });

  test('a riskier declared effect still asks', () => {
    expect(actionGrantCovers(actionGrant, script(['ui_state', 'submit']))).toBe(false);
  });

  test('origin must match exactly: scheme, host, and port', () => {
    for (const other of [
      'http://shop.example.com', // scheme downgrade
      'https://shop.example.com:8443', // port
      'https://example.com', // parent domain
      'https://evil.shop.example.com', // subdomain
      'https://shop.example.com.evil.test', // suffix trick
      'https://SHOP.example.com', // non-canonical serialization fails closed
    ])
      expect(actionGrantCovers(actionGrant, script(['ui_state'], other)), other).toBe(false);
  });

  test('opaque origins are never covered, even by a grant recorded for "null"', () => {
    const opaque: Grant = { ...actionGrant, origin: 'null' };
    expect(actionGrantCovers(opaque, script(['ui_state'], 'null'))).toBe(false);
    expect(actionGrantCovers({ ...actionGrant, origin: '' }, script(['ui_state'], ''))).toBe(false);
  });

  test('a grant and a request that both lack an origin do not match', () => {
    const none = undefined as unknown as string; // corrupt record or unresolved frame origin
    expect(actionGrantCovers({ ...actionGrant, origin: none }, script(['ui_state'], none))).toBe(false);
    expect(webmcpGrantCovers({ ...toolGrant, origin: none }, call({ origin: none }))).toBe(false);
  });

  test('a WebMCP grant never covers an action script', () => {
    expect(actionGrantCovers(toolGrant, script(['ui_state']))).toBe(false);
  });
});

describe('webmcpGrantCovers (spec §9.6.5)', () => {
  test('covers the same tool, origin, and definition', () => {
    expect(webmcpGrantCovers(toolGrant, call())).toBe(true);
  });

  test('A38: a changed definition is not covered', () => {
    expect(webmcpGrantCovers(toolGrant, call({ definitionHash: 'def456' }))).toBe(false);
  });

  test('a different tool or origin is not covered', () => {
    expect(webmcpGrantCovers(toolGrant, call({ toolName: 'checkout' }))).toBe(false);
    expect(webmcpGrantCovers(toolGrant, call({ origin: 'http://shop.example.com' }))).toBe(false);
    expect(webmcpGrantCovers(toolGrant, call({ origin: 'https://other.example.com' }))).toBe(false);
  });

  test('an action-script grant or an incomplete grant never covers a tool call', () => {
    expect(webmcpGrantCovers({ ...actionGrant }, call())).toBe(false);
    const { definitionHash: _h, ...noHash } = toolGrant;
    expect(webmcpGrantCovers(noHash, call())).toBe(false);
    expect(webmcpGrantCovers({ ...toolGrant, definitionHash: '' }, call({ definitionHash: '' }))).toBe(false);
    expect(webmcpGrantCovers({ ...toolGrant, toolName: '' }, call({ toolName: '' }))).toBe(false);
    expect(webmcpGrantCovers({ ...toolGrant, origin: 'null' }, call({ origin: 'null' }))).toBe(false);
    // Missing on both sides is not a match.
    const { toolName: _n, definitionHash: _d, ...bare } = toolGrant;
    const missing = undefined as unknown as string;
    expect(webmcpGrantCovers(bare, call({ toolName: missing, definitionHash: missing }))).toBe(false);
  });
});

describe('grantsAfterOriginChange (spec §10.1)', () => {
  const grants = [actionGrant, toolGrant];

  test('A46: an origin change ends every grant; the next call asks again', () => {
    const after = grantsAfterOriginChange(grants, 'https://other.example.com', SITE);
    expect(after).toEqual([]);
    expect(after.some((g) => actionGrantCovers(g, script(['ui_state'], 'https://other.example.com')))).toBe(false);
  });

  test('same-origin navigation keeps grants', () => {
    expect(grantsAfterOriginChange(grants, SITE, SITE)).toEqual(grants);
  });

  test('returning to the original origin does not revive grants', () => {
    const away = grantsAfterOriginChange(grants, 'https://other.example.com', SITE);
    expect(grantsAfterOriginChange(away, SITE, 'https://other.example.com')).toEqual([]);
  });

  test('http↔https and port changes are origin changes', () => {
    expect(grantsAfterOriginChange(grants, 'http://shop.example.com', SITE)).toEqual([]);
    expect(grantsAfterOriginChange(grants, 'https://shop.example.com:8443', SITE)).toEqual([]);
  });

  test('a grant for a cross-origin frame ends when the tab moves to that origin', () => {
    const frameGrant: Grant = { ...actionGrant, grantId: 'g3', origin: 'https://widget.example.net' };
    expect(grantsAfterOriginChange([frameGrant], 'https://widget.example.net', SITE)).toEqual([]);
    // Same-origin navigation of the top level keeps the frame grant.
    expect(grantsAfterOriginChange([frameGrant], SITE, SITE)).toEqual([frameGrant]);
  });

  test('A46: an unknown previous origin fails closed, even for a grant on the new origin', () => {
    const frameGrant: Grant = { ...actionGrant, grantId: 'g3', origin: 'https://widget.example.net' };
    const missing = undefined as unknown as string; // untyped caller omitting previousOrigin
    const kept = grantsAfterOriginChange([frameGrant], 'https://widget.example.net', missing);
    expect(kept).toEqual([]);
    expect(kept.some((g) => actionGrantCovers(g, script(['ui_state'], 'https://widget.example.net')))).toBe(false);
    expect(grantsAfterOriginChange(grants, SITE, missing)).toEqual([]);
    expect(grantsAfterOriginChange(grants, SITE, '')).toEqual([]);
  });

  test('navigating to an opaque origin ends every grant', () => {
    expect(grantsAfterOriginChange(grants, 'null', SITE)).toEqual([]);
    expect(grantsAfterOriginChange([{ ...actionGrant, origin: 'null' }], 'null', 'null')).toEqual([]);
  });
});
