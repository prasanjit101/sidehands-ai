// The page side of the recorder (record and repeat design, sections 3 and 4): a listener that runs in an isolated world
// of each frame and reports what the user does through a binding only that world has. A file of its own so the real-page
// test installs exactly what ships.

import { PROP } from './actions';
import { PAGE_IS_SECRET, SECRET_NAME } from './snapshot';

export const RECORDER_BINDING = '__sidehandsRecord';
export const RECORDER_WORLD = 'sidehands-recorder';
/** A listener that sends and hears nothing back for this long removes itself (section 4). */
const ACK_TIMEOUT_MS = 10_000;
export const RECORDER_ACK = 'globalThis.__shRecorder && globalThis.__shRecorder.ack()';
export const RECORDER_STOP = 'globalThis.__shRecorder && globalThis.__shRecorder.stop()';

// Every element is read through PROP: a form's fields hide its DOM properties of the same name (<input name="children">).
const SOURCE = String.raw`(function () {
  'use strict';
  if (globalThis.__shRecorder) globalThis.__shRecorder.stop();
  var prop = ${PROP}, pageIsSecret = ${PAGE_IS_SECRET};
  var secretName = new RegExp(${JSON.stringify(SECRET_NAME.source)}, 'i'), secretLabel = /\b(pin|security code|verification code)\b/i;
  var roles = /^(button|link|checkbox|radio|combobox|textbox|searchbox|tab|menuitem|menuitemcheckbox|menuitemradio|option|switch|treeitem|slider|spinbutton|gridcell)$/;
  var pressable = /^(button|checkbox|radio|tab|menuitem|menuitemcheckbox|menuitemradio|option|switch|treeitem)$/;

  var call = function (n, name, a) { return prop(n, name).call(n, a); };
  var attr = function (e, name) { return call(e, 'getAttribute', name); };
  var tag = function (e) { return String(prop(e, 'nodeName')).toUpperCase(); };
  var list = function (x) { return Array.prototype.slice.call(x || []); };
  var editable = function (e) { return prop(e, 'isContentEditable') === true; };
  var parent = function (e) {
    var p = prop(e, 'parentNode');
    return p && prop(p, 'nodeType') === 11 ? prop(p, 'host') : p && prop(p, 'nodeType') === 1 ? p : null;
  };
  var inputType = function (e) { return tag(e) === 'INPUT' ? String(prop(e, 'type')) : ''; };
  var isField = function (e) {
    if (tag(e) === 'TEXTAREA') return true;
    if (tag(e) === 'INPUT') return !/^(button|submit|reset|image|checkbox|radio|file|hidden)$/.test(inputType(e));
    return editable(e);
  };

  // Visible text, without what is in form fields: a value the user typed is never part of a name.
  var parts = function (node) {
    var out = [], length = 0;
    (function walk(n, shown) {
      if (length > 400) return;
      var kind = prop(n, 'nodeType');
      if (kind === 3) {
        if (shown) { var t = String(prop(n, 'nodeValue')); out.push(t); length += t.length; }
        return;
      }
      if (kind !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|INPUT|TEXTAREA|SELECT)$/.test(tag(n)) || editable(n)) return;
      var style = getComputedStyle(n);
      if (style.display === 'none') return;
      var visible = style.visibility === 'visible', block = style.display !== 'inline' && style.display !== 'contents';
      if (tag(n) === 'IMG') { if (visible) out.push(' ' + (attr(n, 'alt') || '') + ' '); return; }
      var shadow = prop(n, 'shadowRoot');
      var kids = shadow ? prop(shadow, 'childNodes') : tag(n) === 'SLOT' && call(n, 'assignedNodes').length ? call(n, 'assignedNodes') : prop(n, 'childNodes');
      if (block) out.push(' ');
      list(kids).forEach(function (k) { walk(k, visible); });
      if (block) out.push(' ');
    })(node, true);
    return out;
  };
  var tidy = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  var text = function (e) { return tidy(parts(e).join('')); };
  var cut = function (s) { return String(s || '').slice(0, 300); };

  // --- Names ---------------------------------------------------------------------------------------------------------
  var labelledBy = function (e) {
    var ids = tidy(attr(e, 'aria-labelledby'));
    if (!ids) return '';
    var root = call(e, 'getRootNode');
    return tidy(ids.split(' ').map(function (id) {
      var t = call(root, 'getElementById', id);
      return t ? text(t) || tidy(prop(t, 'textContent')) : '';
    }).join(' '));
  };
  var labels = function (e) { return tidy(list(prop(e, 'labels')).map(text).join(' ')); };
  var nameOf = function (e) {
    var n = labelledBy(e) || tidy(attr(e, 'aria-label')) || labels(e);
    if (n) return n;
    var type = inputType(e);
    // A button input's value is its caption, not something the user typed.
    if (/^(button|submit|reset)$/.test(type)) return tidy(prop(e, 'value')) || { button: tidy(attr(e, 'title')), submit: 'Submit', reset: 'Reset' }[type];
    if (!isField(e) && tag(e) !== 'SELECT') n = text(e);
    if (n) return n;
    var drawn = !isField(e) && call(e, 'querySelector', 'title');
    return tidy(attr(e, 'placeholder') || attr(e, 'title') || attr(e, 'alt') || (drawn && prop(drawn, 'textContent')));
  };
  var groupName = function (e) {
    for (var p = parent(e); p; p = parent(p)) {
      var fieldset = tag(p) === 'FIELDSET';
      if (!fieldset && !/^(radiogroup|group)$/.test(attr(p, 'role') || '')) continue;
      var legend = fieldset && call(p, 'querySelector', ':scope > legend');
      return labelledBy(p) || tidy(attr(p, 'aria-label')) || (legend ? text(legend) : '');
    }
    return '';
  };

  // --- Secrets: decided here, so a secret value never leaves the page --------------------------------------------------
  var wasPassword = new WeakSet(), passwordNames = new Set(), observed = new WeakSet();
  var key = function (e) { return attr(e, 'name') || attr(e, 'id') || ''; };
  var remember = function (e) { wasPassword.add(e); if (key(e)) passwordNames.add(key(e)); };
  var note = function (e) { if (tag(e) === 'INPUT' && String(attr(e, 'type')).toLowerCase() === 'password') remember(e); };
  var changes = function (records) {
    records.forEach(function (r) {
      if (r.type === 'attributes') {
        if (String(r.oldValue).toLowerCase() === 'password') remember(r.target);
        return note(r.target);
      }
      list(r.addedNodes).forEach(function (n) {
        if (prop(n, 'nodeType') !== 1) return;
        note(n);
        list(call(n, 'querySelectorAll', 'input')).forEach(note);
      });
    });
  };
  var observer = new MutationObserver(changes);
  var observe = function (root) {
    if (observed.has(root)) return;
    observed.add(root);
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
    list(call(root, 'querySelectorAll', 'input')).forEach(note);
  };
  var isSecret = function (e) {
    changes(observer.takeRecords());
    note(e);
    if (pageIsSecret(e) || wasPassword.has(e) || passwordNames.has(key(e))) return true;
    var masked = getComputedStyle(e).webkitTextSecurity;
    if (masked && masked !== 'none') return true;
    return [labelledBy(e), attr(e, 'aria-label'), labels(e), attr(e, 'placeholder'), attr(e, 'title'), groupName(e)].some(function (s) {
      return !!s && (secretName.test(s) || secretLabel.test(s));
    });
  };

  // --- The target ------------------------------------------------------------------------------------------------------
  var roleOf = function (e) {
    var role = tidy(attr(e, 'role')).split(' ')[0];
    if (roles.test(role)) return role;
    var t = tag(e);
    if (t === 'A' || t === 'AREA') return call(e, 'hasAttribute', 'href') ? 'link' : '';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') {
      var type = inputType(e);
      return { button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'button', checkbox: 'checkbox', radio: 'radio',
        search: 'searchbox', number: 'spinbutton', range: 'slider', hidden: '' }[type] ?? 'textbox';
    }
    var up = parent(e);
    return editable(e) && !(up && editable(up)) ? 'textbox' : '';
  };
  var control = function (path) {
    for (var i = 0; i < path.length; i++) {
      if (tag(path[i]) === 'LABEL' && prop(path[i], 'control')) return prop(path[i], 'control');
      if (roleOf(path[i])) return path[i];
    }
    return null;
  };

  var cellsOf = ':scope > td, :scope > [role="cell"], :scope > [role="gridcell"], :scope > [role="rowheader"]';
  var isRow = function (e) { return tag(e) === 'TR' || attr(e, 'role') === 'row'; };
  var isItem = function (e) { return tag(e) === 'LI' || attr(e, 'role') === 'listitem'; };
  var isCard = function (e) { return tag(e) === 'ARTICLE' || attr(e, 'role') === 'article' || call(prop(e, 'classList'), 'contains', 'card'); };
  var containerName = function (e) {
    var caption = tag(e) === 'TABLE' && call(e, 'querySelector', ':scope > caption');
    return labelledBy(e) || tidy(attr(e, 'aria-label')) || (caption ? text(caption) : '');
  };
  // The table row, list item or card around the target: its position and first text.
  var placeOf = function (path) {
    for (var i = 0; i < path.length; i++) {
      var e = path[i], kind = isRow(e) ? 'row' : isItem(e) ? 'item' : isCard(e) ? 'card' : '';
      if (!kind) continue;
      var box = parent(e), all, first;
      if (kind === 'row') {
        for (box = parent(e); box && !(tag(box) === 'TABLE' || /^(table|grid|treegrid)$/.test(attr(box, 'role') || '')); box = parent(box));
        if (!box) return undefined;
        // Header rows have no data cells and are not counted.
        all = list(tag(box) === 'TABLE' ? prop(box, 'rows') : call(box, 'querySelectorAll', '[role="row"]'))
          .filter(function (r) { return call(r, 'querySelector', cellsOf); });
        first = list(prop(e, 'children')).map(text).filter(Boolean)[0];
      } else {
        if (!box) return undefined;
        all = list(prop(box, 'children')).filter(kind === 'item' ? isItem : isCard);
        first = tidy(parts(e).filter(function (s) { return s.trim(); })[0]);
      }
      var index = all.indexOf(e) + 1;
      if (!index) return undefined;
      var within = kind === 'row' || (kind === 'item' && (/^(UL|OL)$/.test(tag(box)) || attr(box, 'role') === 'list')) ? containerName(box) : '';
      return { kind: kind, index: index, text: cut(first), in: cut(within) || undefined };
    }
  };

  var salt = Math.random().toString(36).slice(2, 8), ids = new WeakMap(), issued = 0;
  var idOf = function (e) {
    if (!ids.has(e)) ids.set(e, salt + ':' + ++issued);
    return ids.get(e);
  };
  var clickOn = function (e, path) {
    return { kind: 'click', role: roleOf(e), name: cut(nameOf(e)), field: isField(e) ? idOf(e) : undefined, place: placeOf(path) };
  };
  // The visible text of the smallest element around a target that has no role; longer than click-by-text takes, none.
  var textAround = function (path) {
    for (var i = 0; i < path.length && !/^(BODY|HTML)$/.test(tag(path[i])); i++) {
      var s = text(path[i]);
      if (s) return s.length > 200 ? '' : s;
    }
    return '';
  };
  var describe = function (path) {
    var e = control(path);
    if (!e) return { kind: 'click', role: '', name: cut(textAround(path)), place: placeOf(path) };
    // These report what they became (change), not that they were clicked.
    if (/^(checkbox|radio|file)$/.test(inputType(e)) || tag(e) === 'SELECT' || tag(e) === 'OPTION') return null;
    return clickOn(e, path);
  };

  // --- Sending, and the end ------------------------------------------------------------------------------------------
  var done = false, timer = 0, press = null, listening = [];
  var stop = function () {
    done = true;
    clearTimeout(timer);
    observer.disconnect();
    listening.forEach(function (l) { removeEventListener(l[0], l[1], true); });
    if (globalThis.__shRecorder === self) delete globalThis.__shRecorder;
  };
  var send = function (message) {
    if (done) return;
    try { globalThis[${JSON.stringify(RECORDER_BINDING)}](JSON.stringify(message)); } catch (e) { return stop(); }
    // An acknowledgement held back by a dialog is queued behind this timer: it gets a last moment to arrive.
    if (!timer) timer = setTimeout(function () { timer = setTimeout(stop, 500); }, ${ACK_TIMEOUT_MS});
  };
  var self = globalThis.__shRecorder = { stop: stop, ack: function () { clearTimeout(timer); timer = 0; } };
  var on = function (type, handle) {
    var listener = function (e) {
      if (!e.isTrusted) return;
      var path = e.composedPath().filter(function (n) {
        var kind = n !== window && prop(n, 'nodeType');
        if (kind === 11) observe(n);
        return kind === 1;
      });
      handle(e, path);
    };
    listening.push([type, listener]);
    addEventListener(type, listener, true);
  };
  var finish = function () {
    if (press && press.event) send(press.event);
    press = null;
  };
  var drag = function () {
    // Dragging in a field selects text or moves a slider: its value is reported as typing.
    if (!press.inField) send({ kind: 'unrecorded', what: 'drag', place: press.place });
    press = null;
  };

  // A click is described when the pointer goes down, while its target is still there, and sent when it comes up.
  on('pointerdown', function (e, path) {
    if (!e.isPrimary || !path.length) return;
    finish();
    if (e.button) return send({ kind: 'unrecorded', what: e.button === 2 ? 'right click' : 'middle click', place: placeOf(path) });
    var t = path[0], width = prop(t, 'clientWidth'), height = prop(t, 'clientHeight');
    if (width && height && (e.offsetX > width || e.offsetY > height)) return; // a scrollbar: scrolling leaves no trace
    var c = control(path);
    press = { x: e.clientX, y: e.clientY, event: describe(path), inField: !!c && isField(c), place: placeOf(path) };
  });
  on('pointerup', function (e) {
    if (!press || !e.isPrimary) return;
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) drag();
    else finish();
  });
  on('pointercancel', function () { press = null; }); // a touch that became a scroll
  on('dragstart', function () { if (press) drag(); });
  // The page is leaving under the pointer. Not pagehide: what is sent from there does not arrive. Nothing is prevented,
  // so no leave-page prompt comes of it.
  on('beforeunload', finish);
  on('pageshow', function (e) { if (e.persisted) send({ kind: 'hello' }); }); // back from the cache: is anyone listening?
  on('dblclick', function (e, path) {
    if (!path.length || control(path)) return;
    var name = textAround(path);
    if (name) send({ kind: 'double', name: cut(name), place: placeOf(path) });
  });
  on('focusin', function (e, path) { if (path.length) note(path[0]); });

  on('input', function (e, path) {
    var t = path[0];
    if (!t || !isField(t)) return;
    while (editable(t) && parent(t) && editable(parent(t))) t = parent(t);
    var secret = isSecret(t);
    send({ kind: 'typed', field: idOf(t), name: cut(nameOf(t)), secret: secret || undefined,
      value: secret ? '' : cut(prop(t, editable(t) ? 'innerText' : 'value')), place: placeOf(path) });
  });

  on('change', function (e, path) {
    var t = path[0];
    if (!t) return;
    var type = inputType(t), place = placeOf(path);
    if (type === 'checkbox') return send({ kind: 'check', name: cut(nameOf(t)), checked: prop(t, 'checked'), place: place });
    if (type === 'file') return send({ kind: 'unrecorded', what: 'file upload', place: place });
    if (type === 'radio') {
      var group = idOf(prop(t, 'form') || call(t, 'getRootNode')) + ':' + (attr(t, 'name') || idOf(t));
      return send({ kind: 'choose', radio: true, field: group, name: cut(groupName(t)), value: cut(nameOf(t)), place: place });
    }
    if (tag(t) !== 'SELECT') return;
    var secret = isSecret(t);
    send({ kind: 'choose', field: idOf(t), name: cut(nameOf(t)), secret: secret || undefined, place: place,
      value: secret ? '' : cut(list(prop(t, 'selectedOptions')).map(function (o) { return tidy(prop(o, 'label')); }).join(', ')) });
  });

  // Ordinary characters are never sent: only Enter, Escape, the arrows and shortcuts.
  on('keydown', function (e, path) {
    var k = e.key, t = path[0];
    if (!t || e.isComposing || e.keyCode === 229 || /^(Control|Shift|Alt|AltGraph|Meta|CapsLock|Dead|Process|Unidentified)$/.test(k)) return;
    note(t);
    var field = isField(t);
    if (e.ctrlKey || e.metaKey || e.altKey) {
      // AltGr and Option type characters, which are typing.
      if (e.getModifierState('AltGraph') || (e.altKey && k.length === 1)) return;
      if (!e.altKey && /^[acvxyz]$/i.test(k)) return; // editing
      if (field && /^(Arrow|Home$|End$|Backspace$|Delete$)/.test(k)) return;
      var combo = (e.ctrlKey ? 'Ctrl+' : '') + (e.metaKey ? 'Cmd+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '');
      return send({ kind: 'unrecorded', what: 'shortcut', name: combo + (k === ' ' ? 'Space' : k.length === 1 ? k.toUpperCase() : k), place: placeOf(path) });
    }
    if (k === 'Enter' || k === ' ') {
      var c = !field && control(path), role = c ? roleOf(c) : '';
      // Pressing a focused control is a click on it; Enter on a checkbox or radio submits the form instead.
      var native = c && /^(checkbox|radio)$/.test(inputType(c));
      var presses = k === 'Enter' ? (role === 'link' || pressable.test(role)) && !native : pressable.test(role) && !native;
      if (presses) return e.repeat ? undefined : send(clickOn(c, path));
      if (k === ' ' || e.repeat) return;
      // In a multi-line field, Enter is a new line.
      if ((tag(t) === 'TEXTAREA' || editable(t)) && attr(t, 'aria-multiline') !== 'false' && !/^(combobox)$/.test(attr(t, 'role') || '')) return;
      return send({ kind: 'key', key: 'Enter', place: placeOf(path) });
    }
    if (k === 'Escape') return e.repeat ? undefined : send({ kind: 'key', key: k, place: placeOf(path) });
    if (!/^Arrow(Up|Down|Left|Right)$/.test(k)) return;
    var suggests = attr(t, 'list') || attr(t, 'role') === 'combobox' || (attr(t, 'aria-autocomplete') || 'none') !== 'none';
    // Elsewhere an arrow moves the cursor, or changes a value that reports itself.
    if ((field || /^(SELECT|INPUT)$/.test(tag(t))) && !suggests && !/^(button|submit|reset)$/.test(inputType(t))) return;
    send({ kind: 'key', key: k, place: placeOf(path) });
  });

  observe(document);
})();`;

/** Installs the listener in one CDP session's documents, the current one and later ones. */
export async function armRecorder(send: (method: string, params?: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Runtime.addBinding', { name: RECORDER_BINDING, executionContextName: RECORDER_WORLD });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: SOURCE, worldName: RECORDER_WORLD, runImmediately: true });
}
