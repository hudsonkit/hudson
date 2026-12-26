// ---------------------------------------------------------------------------
// Element grab, in the page (Orca's element-grab, T3's picker, trimmed).
//
// Main runs `grabScript()` in an isolated world of a browser guest: it shares
// the page's DOM but none of its JavaScript, so the page can't change what
// the picker does. The script draws its overlay in a closed shadow root and
// resolves with a raw payload when the person picks, or null on Escape.
//
// React component names live in the page's own world (fiber expandos on DOM
// nodes), so after a pick main runs `reactInfoScript()` in the main world
// against a one-time marker attribute the picker left on the element.
//
// Everything these scripts return is untrusted. `clampGrabPayload` (grab.ts)
// checks it again in main.
// ---------------------------------------------------------------------------
import type { HudsonGrabKind } from 'hudsonkit/bridge-protocol';

/** The isolated world element grab runs in. Any id above 999 is free for embedders. */
export const GRAB_WORLD_ID = 1717;
/** The attribute the picker leaves on a picked element for `reactInfoScript`. */
export const GRAB_MARKER = 'data-hudson-grab';

export function grabScript(kind: Exclude<HudsonGrabKind, 'page'>, marker: string, accent = '#4f8cff'): string {
  const config = JSON.stringify({ kind, marker, accent, markerAttr: GRAB_MARKER });
  return pickerScript(config, false);
}

/** Shared in-page interaction. The lightweight script has no capture or React code. */
function pickerScript(config: string, lightweight: boolean): string {
  return `(() => new Promise((resolve) => {
  const C = ${config};
  window.__hudsonGrab?.cancel?.();
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = '<style>' +
    '.shield{position:fixed;inset:0;pointer-events:auto;cursor:crosshair}' +
    '.box{position:fixed;border:2px solid ' + C.accent + ';background:' + C.accent + '1f;border-radius:3px;pointer-events:none;display:none}' +
    '.tag{position:fixed;font:600 11px/18px ui-monospace,SFMono-Regular,Menlo,monospace;color:#fff;background:' + C.accent + ';padding:0 6px;border-radius:3px;pointer-events:none;white-space:nowrap;display:none}' +
    '.hint{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);font:500 12px/28px -apple-system,system-ui,sans-serif;color:#fff;background:#111c;padding:0 12px;border-radius:14px;pointer-events:none}' +
    '</style><div class="shield"></div><div class="box"></div><div class="tag"></div>' +
    '<div class="hint">' + (C.kind === 'region' ? 'Drag to select an area' : 'Click an element') + ' · Esc to cancel</div>';
  const shield = shadow.querySelector('.shield');
  const box = shadow.querySelector('.box');
  const tag = shadow.querySelector('.tag');
  const previous = document.activeElement;
  const modal = C.requestId && (previous?.closest(':modal') || document.querySelector(':modal'));
  (modal || document.documentElement || document.body).appendChild(host);
  if (C.requestId) {
    shield.tabIndex = -1;
    shield.focus({ preventScroll: true });
  }

  let done = false;
  let hovered = null;
  let start = null;
  const finish = (value) => {
    if (done) return;
    done = true;
    removeEventListener('keydown', onKey, true);
    removeEventListener('pagehide', cancel, true);
    const restoreFocus = document.activeElement === host;
    host.remove();
    if (restoreFocus && previous?.isConnected) previous.focus?.({ preventScroll: true });
    delete window.__hudsonGrab;
    resolve(value);
  };
  const cancel = () => finish(null);
  window.__hudsonGrab = { requestId: C.requestId, cancel };
  addEventListener('pagehide', cancel, true);

  const under = (x, y) => document.elementsFromPoint(x, y).find((el) => el !== host && !host.contains(el)) || null;
  const draw = (r, label) => {
    Object.assign(box.style, { display: 'block', left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px' });
    if (label) {
      tag.textContent = label;
      Object.assign(tag.style, { display: 'block', left: Math.max(0, r.x) + 'px', top: Math.max(0, r.y - 20) + 'px' });
    } else tag.style.display = 'none';
  };
  const short = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = [...el.classList].slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };

  const onKey = (e) => {
    if (C.requestId && ['Enter', ' ', 'Tab'].includes(e.key)) { e.preventDefault(); e.stopPropagation(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
  };
  addEventListener('keydown', onKey, true);

  shield.addEventListener('pointermove', (e) => {
    if (C.kind === 'region') {
      if (!start) return;
      draw(rectOf(start, e), null);
      return;
    }
    const el = under(e.clientX, e.clientY);
    if (!el || el === hovered) return;
    hovered = el;
    const r = el.getBoundingClientRect();
    draw(r, short(el) + '  ' + Math.round(r.width) + '×' + Math.round(r.height));
  });
  const rectOf = (a, b) => ({
    x: Math.min(a.clientX, b.clientX), y: Math.min(a.clientY, b.clientY),
    width: Math.abs(a.clientX - b.clientX), height: Math.abs(a.clientY - b.clientY),
  });
  shield.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (C.kind === 'region') { start = { clientX: e.clientX, clientY: e.clientY }; shield.setPointerCapture(e.pointerId); }
  });
  // Keep the shield through click so releasing the pointer cannot activate a link.
  shield.addEventListener(C.requestId ? 'click' : 'pointerup', (e) => {
    if (C.requestId && !e.isTrusted) return;
    e.stopPropagation();
    e.preventDefault();
    if (C.kind === 'region') {
      if (!start) return;
      const r = rectOf(start, e);
      start = null;
      if (r.width < 4 || r.height < 4) return;
      const el = under(r.x + r.width / 2, r.y + r.height / 2);
      // The overlay leaves before the payload is built, so a capture doesn't show it.
      host.style.display = 'none';
      finish(build(el || document.body, r));
      return;
    }
    const el = under(e.clientX, e.clientY);
    host.style.display = 'none';
    try { finish(el ? build(el, null) : null); } catch { finish(null); }
  });

${lightweight ? elementBuilder : grabBuilder}

  function implicitRole(el) {
    const t = el.tagName.toLowerCase();
    const roles = { a: el.hasAttribute('href') ? 'link' : null, button: 'button', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo',
      form: 'form', img: 'img', ul: 'list', ol: 'list', li: 'listitem', table: 'table', textarea: 'textbox', select: 'combobox', dialog: 'dialog',
      h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading' };
    if (t === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', range: 'slider', search: 'searchbox' }[type] || 'textbox';
    }
    return roles[t] || null;
  }

}))()`;
}

const grabBuilder = `
  function build(el, region) {
    el.setAttribute(C.markerAttr, C.marker);
    const r = region || el.getBoundingClientRect();
    const SAFE = ['id', 'class', 'name', 'type', 'role', 'href', 'src', 'alt', 'title', 'placeholder', 'aria-label', 'data-testid', 'data-test', 'for'];
    const attributes = {};
    for (const name of SAFE) { const v = el.getAttribute(name); if (v != null) attributes[name] = v; }
    const ancestors = [];
    for (let p = el.parentElement; p && ancestors.length < 10; p = p.parentElement) ancestors.push(short(p));
    const nearbyText = [];
    const seen = new Set();
    for (const n of [el.previousElementSibling, el.nextElementSibling, el.parentElement, el.closest('label,section,article,form,li')]) {
      const t = n && n !== el ? (n.innerText || '').trim().replace(/\\s+/g, ' ') : '';
      if (t && !seen.has(t)) { seen.add(t); nearbyText.push(t.slice(0, 200)); }
    }
    return {
      page: { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight } },
      target: {
        tagName: el.tagName.toLowerCase(),
        selector: selectorOf(el),
        path: [short(el), ...ancestors.slice(0, 4)].reverse().join(' > '),
        textSnippet: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 200),
        htmlSnippet: (el.outerHTML || '').replace(' ' + C.markerAttr + '="' + C.marker + '"', '').slice(0, 4096),
        attributes,
        role: el.getAttribute('role') || implicitRole(el),
        accessibleName: nameOf(el),
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      },
      ancestors,
      nearbyText,
    };
  }

  function selectorOf(el) {
    const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const test = el.getAttribute('data-testid');
    if (test) return '[data-testid="' + test.replace(/"/g, '\\\\"') + '"]';
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 6; n = n.parentElement) {
      if (n.id && document.querySelectorAll('#' + esc(n.id)).length === 1) { parts.unshift('#' + esc(n.id)); break; }
      let part = n.tagName.toLowerCase();
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
      parts.unshift(part);
      const sel = parts.join(' > ');
      try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
    }
    return parts.join(' > ');
  }

  function nameOf(el) {
    const label = el.getAttribute('aria-label');
    if (label) return label.trim().slice(0, 200);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = by.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ').trim();
      if (text) return text.slice(0, 200);
    }
    if (el.labels && el.labels[0]) return el.labels[0].innerText.trim().slice(0, 200);
    for (const a of ['alt', 'title', 'placeholder']) { const v = el.getAttribute(a); if (v) return v.trim().slice(0, 200); }
    const t = el.tagName.toLowerCase();
    if (['button', 'a', 'summary', 'label', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'option'].includes(t)) {
      return (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 200) || null;
    }
    return null;
  }
`;

// Only this builder crosses into WebKit. Never mark the node, read its value,
// serialize HTML, or follow a label reference into an editable subtree.
const elementBuilder = String.raw`
  function build(el) {
    const selector = selectorOf(el);
    if (!selector) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    const role = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    return { target: {
      tagName: el.localName.toLowerCase(), selector,
      role: /^[a-z][a-z0-9-]{0,39}$/.test(role) ? role : implicitRole(el),
      accessibleName: nameOf(el), rect: { x, y, width, height },
    } };
  }

  function selectorOf(el) {
    const unique = (s) => {
      const matches = document.querySelectorAll(s);
      return matches.length === 1 && matches[0] === el;
    };
    const safe = (s) => s && /^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/.test(s) &&
      !/(token|secret|password|passwd|api_?key|sk-|ghp_|xox)/i.test(s);
    if (safe(el.id) && unique('#' + el.id)) return '#' + el.id;
    const test = el.getAttribute('data-testid');
    if (safe(test)) {
      const s = '[data-testid="' + test + '"]';
      if (unique(s)) return s;
    }
    const parts = [];
    for (let n = el; n && parts.length < 16; n = n.parentElement) {
      let part = n.localName;
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,79}$/.test(part)) return null;
      let index = 1;
      for (let p = n.previousElementSibling; p; p = p.previousElementSibling) {
        if (p.localName === part) index++;
      }
      if (index > 1 || n.nextElementSibling) part += ':nth-of-type(' + index + ')';
      parts.unshift(part);
      const selector = parts.join(' > ');
      if (selector.length > 700) return null;
      if (unique(selector)) return selector;
    }
    return null;
  }

  function nameOf(el) {
    const field = 'input,textarea,select,option,[contenteditable]';
    const text = (node) => node && !node.closest(field) && !node.querySelector(field)
      ? (node.innerText || '').trim() : '';
    if (el.closest(field)) return null;
    let label = el.getAttribute('aria-label');
    if (!label && el.hasAttribute('aria-labelledby')) {
      label = el.getAttribute('aria-labelledby').split(/\s+/).slice(0, 8)
        .map((id) => text(document.getElementById(id))).join(' ').trim();
    }
    label ||= el.getAttribute('alt') || el.getAttribute('title');
    if (!label && el.matches('button,a,summary,label,h1,h2,h3,h4,h5,h6,[role=button]')) label = text(el);
    return label ? label.trim().replace(/\s+/g, ' ').slice(0, 200) || null : null;
  }
`;

/** Cancel a rich grab only. */
export const GRAB_CANCEL_SCRIPT = `window.__hudsonGrab && !window.__hudsonGrab.requestId && window.__hudsonGrab.cancel()`;

/**
 * In the page's main world: React component names and the dev build's source
 * location for the element the picker marked, then remove the marker.
 */
export function reactInfoScript(marker: string): string {
  return `(() => {
  const el = document.querySelector('[${GRAB_MARKER}="' + ${JSON.stringify(marker)} + '"]');
  if (!el) return null;
  el.removeAttribute('${GRAB_MARKER}');
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
  if (!key) return null;
  const names = [];
  let source = null;
  for (let f = el[key], i = 0; f && i < 60 && names.length < 8; f = f.return, i++) {
    const t = f.type;
    const n = t && (t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)));
    if (typeof t !== 'string' && typeof n === 'string' && n && !names.includes(n)) names.push(n);
    const s = f._debugSource;
    if (!source && s && s.fileName) source = s.fileName + (s.lineNumber ? ':' + s.lineNumber : '');
  }
  return { names, source };
})()`;
}

/** Remove the marker without reading React (a page that isn't React, or a failed read). */
export function clearMarkerScript(marker: string): string {
  return `document.querySelector('[${GRAB_MARKER}="' + ${JSON.stringify(marker)} + '"]')?.removeAttribute('${GRAB_MARKER}')`;
}

// WebKit passes requestId as a callAsyncJavaScript argument. Electron uses
// the same functions with a JSON-encoded argument in its isolated world.
export const ELEMENT_PICK_FUNCTION = '(requestId) => ' +
  pickerScript('({ kind: "element", accent: "#4f8cff", requestId })', true);
export const ELEMENT_CANCEL_FUNCTION =
  '(requestId) => { const pick = window.__hudsonGrab; if (pick?.requestId === requestId) pick.cancel(); }';

export function elementPickScript(requestId: string): string {
  return `(${ELEMENT_PICK_FUNCTION})(${JSON.stringify(requestId)})`;
}

export function cancelElementPickScript(requestId: string): string {
  return `(${ELEMENT_CANCEL_FUNCTION})(${JSON.stringify(requestId)})`;
}
