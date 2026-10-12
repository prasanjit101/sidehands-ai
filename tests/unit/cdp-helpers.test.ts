import { describe, expect, test } from 'vitest';
import { keyDefinition, parseKeyCombo, redactSecrets, validateNavigationUrl, visibleCenter } from '../../lib/cdp/actions';

describe('keyDefinition', () => {
  test('named keys carry key/code/keyCode and text only where typing produces it', () => {
    expect(keyDefinition('Enter')).toEqual({ key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
    expect(keyDefinition('Tab')).toEqual({ key: 'Tab', code: 'Tab', keyCode: 9 });
    expect(keyDefinition('esc')).toMatchObject({ key: 'Escape', keyCode: 27 });
    expect(keyDefinition('arrowdown')).toMatchObject({ key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 });
    expect(keyDefinition('Space')).toEqual({ key: ' ', code: 'Space', keyCode: 32, text: ' ' });
    expect(keyDefinition('PageDown')).toMatchObject({ keyCode: 34 });
    expect(keyDefinition('Shift')).toMatchObject({ code: 'ShiftLeft', keyCode: 16, location: 1 });
  });

  test('single characters map to US-layout codes', () => {
    expect(keyDefinition('a')).toEqual({ key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
    expect(keyDefinition('7')).toEqual({ key: '7', code: 'Digit7', keyCode: 55, text: '7' });
    expect(keyDefinition('/')).toEqual({ key: '/', code: 'Slash', keyCode: 191, text: '/' });
    expect(keyDefinition('é')).toMatchObject({ key: 'é', text: 'é' });
  });

  test('unknown names and multi-character strings are rejected', () => {
    expect(keyDefinition('F13')).toBeUndefined();
    expect(keyDefinition('hello')).toBeUndefined();
    expect(keyDefinition('')).toBeUndefined();
  });
});

describe('parseKeyCombo shortcut policy (spec §3.2)', () => {
  test('accepts plain keys, editing chords, and "Mod+key" strings', () => {
    expect(parseKeyCombo('Enter')).toMatchObject({ def: { key: 'Enter' }, modifiers: [] });
    expect(parseKeyCombo('Control+a')).toMatchObject({ def: { key: 'a' }, modifiers: ['Control'] });
    expect(parseKeyCombo('a', ['Meta'])).toMatchObject({ modifiers: ['Meta'] });
    expect(parseKeyCombo('Shift+Tab')).toMatchObject({ def: { key: 'Tab' }, modifiers: ['Shift'] });
    expect(parseKeyCombo('Alt+ArrowLeft')).toMatchObject({ modifiers: ['Alt'] });
    expect(parseKeyCombo('+')).toMatchObject({ def: { key: '+' } });
  });

  test('blocks clipboard shortcuts', () => {
    for (const k of ['Control+c', 'Control+x', 'Control+v', 'Meta+v', 'Meta+Shift+V', 'Shift+Delete']) {
      expect(parseKeyCombo(k), k).toMatchObject({ blocked: true });
    }
    expect(parseKeyCombo('v', ['Control'])).toMatchObject({ blocked: true });
  });

  test('blocks browser shortcuts that could reach other tabs or the window', () => {
    for (const k of ['Control+Tab', 'Control+w', 'Control+t', 'Meta+1', 'Control+PageDown', 'Alt+f', 'Control+Shift+n']) {
      expect(parseKeyCombo(k), k).toMatchObject({ blocked: true });
    }
  });

  test('extra Shift/Alt on an editing chord cannot reach browser UI (regression)', () => {
    const browserUi = [
      'Control+u', // view-source in a new tab (Windows/Linux)
      'Meta+Alt+u', // view-source (macOS)
      'Control+Shift+i', // DevTools
      'Meta+Alt+i', // DevTools (macOS)
      'Meta+Alt+j', // console
      'Control+Shift+Delete', // Clear browsing data tab
      'Control+Shift+a', // tab search
      'Control+Shift+b', // bookmarks bar
      'Meta+y', // History tab (macOS)
      'Control+Alt+ArrowLeft',
    ];
    for (const k of browserUi) expect(parseKeyCombo(k), k).toMatchObject({ blocked: true });
    expect(parseKeyCombo('i', ['Control', 'Shift'])).toMatchObject({ blocked: true });
  });

  test('keeps redo and selection-extending chords', () => {
    for (const k of ['Control+Shift+z', 'Meta+Shift+z', 'Control+Shift+ArrowLeft', 'Meta+Shift+End', 'Control+b', 'Meta+i', 'Alt+Shift+ArrowRight']) {
      expect(parseKeyCombo(k), k).toHaveProperty('def');
    }
  });

  test('rejects unknown keys and modifiers without blocking flags', () => {
    expect(parseKeyCombo('Hyper+a')).toMatchObject({ error: expect.stringContaining('Unknown key') });
    expect(parseKeyCombo('a', ['Super' as never])).toMatchObject({ error: expect.stringContaining('Unknown modifier') });
  });
});

describe('validateNavigationUrl', () => {
  test('accepts http(s) and normalizes', () => {
    expect(validateNavigationUrl('https://Example.com')).toEqual({ ok: true, url: 'https://example.com/' });
    expect(validateNavigationUrl('  http://a.test/p?q=1#h ')).toEqual({ ok: true, url: 'http://a.test/p?q=1#h' });
  });

  test.each([
    'javascript:alert(1)',
    ' JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'chrome://settings',
    'chrome-extension://abcdefghijklmnop/sidepanel.html',
    'about:blank',
    'view-source:https://a.test',
    'blob:https://a.test/uuid',
    'example.com',
    '//a.test/x',
    'https://user:secret@a.test/',
    '',
  ])('rejects %j', (url) => {
    expect(validateNavigationUrl(url).ok).toBe(false);
  });

  test('rejects non-strings', () => {
    expect(validateNavigationUrl(42).ok).toBe(false);
    expect(validateNavigationUrl(undefined).ok).toBe(false);
  });
});

describe('redactSecrets', () => {
  test('removes bearer tokens, JWTs, key=value secrets, and long opaque tokens', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijk';
    const out = redactSecrets(
      `Authorization: Bearer abc.def-123456 token=sk_live_9z8y7x password: "hunter22" ${jwt} id=0123456789abcdef0123456789abcdef01`,
    );
    for (const secret of ['abc.def-123456', 'sk_live_9z8y7x', 'hunter22', jwt, '0123456789abcdef0123456789abcdef01']) {
      expect(out).not.toContain(secret);
    }
  });

  test('leaves ordinary diagnostics readable', () => {
    const msg = 'Failed to load resource: the server responded with a status of 404 (Not Found)';
    expect(redactSecrets(msg)).toBe(msg);
  });
});

describe('visibleCenter', () => {
  const quad = (x: number, y: number, w: number, h: number) => [x, y, x + w, y, x + w, y + h, x, y + h];

  test('center of an on-screen box, shifted by a frame offset', () => {
    expect(visibleCenter([quad(10, 20, 100, 40)], 0, 0, 800, 600)).toEqual({ x: 60, y: 40 });
    expect(visibleCenter([quad(10, 20, 100, 40)], 5, 7, 800, 600)).toEqual({ x: 65, y: 47 });
  });

  test('clips to the viewport and skips empty or off-screen quads', () => {
    expect(visibleCenter([quad(700, 0, 200, 100)], 0, 0, 800, 600)).toEqual({ x: 750, y: 50 });
    expect(visibleCenter([quad(0, 700, 100, 50)], 0, 0, 800, 600)).toBeNull();
    expect(visibleCenter([quad(5, 5, 0, 0), quad(1, 1, 10, 10)], 0, 0, 800, 600)).toEqual({ x: 6, y: 6 });
    expect(visibleCenter([], 0, 0, 800, 600)).toBeNull();
  });
});
