// ---------------------------------------------------------------------------
// Checking a grab payload in main (Orca's clampGrabPayload).
//
// The picker runs in the page, so its payload is untrusted: a page can shape
// it however it likes. Main rebuilds it field by field, with caps on every
// string and list, drops queries and fragments from URLs (tokens live there),
// and drops attribute values that look like secrets.
// ---------------------------------------------------------------------------
import type { HudsonBrowserRect, HudsonElementPick, HudsonGrabPayload } from 'hudsonkit/bridge-protocol';

export const GRAB_BUDGET = {
  textSnippet: 200,
  htmlSnippet: 4096,
  selector: 700,
  path: 900,
  attribute: 300,
  attributes: 16,
  ancestors: 10,
  ancestor: 160,
  nearbyText: 10,
  nearbyTextEntry: 200,
  name: 200,
  title: 300,
  components: 8,
  component: 120,
  sourceFile: 500,
} as const;

/** Substrings that mark a value as a credential. Checked lower-case. */
const SECRET_PATTERNS = ['token', 'secret', 'password', 'passwd', 'api_key', 'apikey', 'bearer ', 'session=', 'sk-', 'ghp_', 'xox'];

export function looksSecret(value: string): boolean {
  const lower = value.toLowerCase();
  return SECRET_PATTERNS.some((p) => lower.includes(p));
}

const str = (value: unknown, max: number): string => {
  const s = typeof value === 'string' ? value : '';
  return s.length <= max ? s : `${s.slice(0, max)}…`;
};

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** A URL without its query and fragment; '' if it isn't http, https or file. */
export function stripUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return '';
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return '';
  }
}

function rect(value: unknown): HudsonBrowserRect {
  const r = (value ?? {}) as Record<string, unknown>;
  return { x: num(r.x), y: num(r.y), width: Math.max(0, num(r.width)), height: Math.max(0, num(r.height)) };
}

function strings(value: unknown, entries: number, max: number): string[] {
  return (Array.isArray(value) ? value : [])
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .slice(0, entries)
    .map((v) => str(v, max));
}

/**
 * Rebuild a payload from the page's raw answer, or null if it isn't one.
 * `react` is the main-world answer to `reactInfoScript`, also untrusted.
 */
export function clampGrabPayload(raw: unknown, react?: unknown): Omit<HudsonGrabPayload, 'capture'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.page || typeof obj.page !== 'object' || !obj.target || typeof obj.target !== 'object') return null;
  const page = obj.page as Record<string, unknown>;
  const target = obj.target as Record<string, unknown>;
  const viewport = (page.viewport ?? {}) as Record<string, unknown>;

  const attributes: Record<string, string> = {};
  const rawAttrs = target.attributes && typeof target.attributes === 'object' ? (target.attributes as Record<string, unknown>) : {};
  for (const [name, value] of Object.entries(rawAttrs).slice(0, GRAB_BUDGET.attributes)) {
    if (typeof value !== 'string' || !/^[a-z][a-z0-9-]*$/i.test(name)) continue;
    // A URL's query is dropped before it's judged, so a token there doesn't cost the link.
    const kept = name === 'href' || name === 'src' ? stripUrl(value) || str(value.split(/[?#]/)[0], GRAB_BUDGET.attribute) : str(value, GRAB_BUDGET.attribute);
    if (looksSecret(kept)) continue;
    attributes[name] = kept;
  }

  const info = react && typeof react === 'object' ? (react as Record<string, unknown>) : {};
  const sourceFile = typeof info.source === 'string' && info.source ? str(info.source, GRAB_BUDGET.sourceFile) : null;

  const text = (value: unknown, max: number) => {
    const s = str(value, max);
    return looksSecret(s) ? '' : s;
  };

  return {
    page: {
      url: stripUrl(page.url),
      title: str(page.title, GRAB_BUDGET.title),
      viewport: { width: num(viewport.width), height: num(viewport.height) },
    },
    target: {
      tagName: str(target.tagName, 40).toLowerCase(),
      selector: str(target.selector, GRAB_BUDGET.selector),
      path: str(target.path, GRAB_BUDGET.path),
      textSnippet: text(target.textSnippet, GRAB_BUDGET.textSnippet),
      htmlSnippet: text(target.htmlSnippet, GRAB_BUDGET.htmlSnippet),
      attributes,
      role: typeof target.role === 'string' ? str(target.role, 40) : null,
      accessibleName: typeof target.accessibleName === 'string' ? text(target.accessibleName, GRAB_BUDGET.name) || null : null,
      rect: rect(target.rect),
      components: strings(info.names, GRAB_BUDGET.components, GRAB_BUDGET.component),
      sourceFile,
    },
    ancestors: strings(obj.ancestors, GRAB_BUDGET.ancestors, GRAB_BUDGET.ancestor),
    nearbyText: strings(obj.nearbyText, GRAB_BUDGET.nearbyText, GRAB_BUDGET.nearbyTextEntry).filter((t) => !looksSecret(t)),
  };
}

/** Keep the small cross-host pick separate from a rich capture. Never trust a
 * page-supplied URL, attributes, or snippets. Local paths stay on the host. */
export function clampElementPick(raw: unknown, pageURL: string): HudsonElementPick | null {
  const t = (raw as { target?: Record<string, unknown> } | null)?.target;
  if (!t || typeof t.tagName !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(t.tagName)) return null;
  if (typeof t.selector !== 'string' || !t.selector || t.selector.length > GRAB_BUDGET.selector ||
      !validSelector.test(t.selector) || looksSecret(t.selector)) return null;
  const r = t.rect as Record<string, unknown> | undefined;
  if (!r || ![r.x, r.y, r.width, r.height].every(
    (n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e7
  )) return null;
  const bounds = rect(r);
  if (!bounds.width || !bounds.height) return null;
  const role = typeof t.role === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(t.role) &&
    !looksSecret(t.role) ? t.role : null;
  const name = typeof t.accessibleName === 'string' ? t.accessibleName.trim() : '';
  const accessibleName = name && name.length <= GRAB_BUDGET.name && !/[\x00-\x1f\x7f<>?]/.test(name)
    && !looksSecret(name) && !/^(input|textarea|select|option)$/.test(t.tagName) ? name : null;
  const url = stripUrl(pageURL);
  return {
    page: { url: /^https?:/.test(url) && url.length <= 2048 ? url : '' },
    target: { tagName: t.tagName, selector: t.selector, role, accessibleName, rect: bounds },
  };
}

const validSelector = /^(?:#[A-Za-z_][A-Za-z0-9_-]{0,79}|\[data-testid="[A-Za-z_][A-Za-z0-9_-]{0,79}"\]|[A-Za-z][A-Za-z0-9-]{0,79}(?::nth-of-type\([1-9][0-9]*\))?(?: > [A-Za-z][A-Za-z0-9-]{0,79}(?::nth-of-type\([1-9][0-9]*\))?){0,15})$/;
