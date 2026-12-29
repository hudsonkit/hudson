// What the person typed in a browser tab's address bar, as a URL to load.
//
// Local development comes first: `5173`, `:5173`, `localhost:3000/x` and
// `app.localhost` go to http on this machine, the way T3's and Claude's
// previews open a dev server. Anything with a scheme must be http or https.
// A bare host gets https. Anything else is a search, when the app gives one.

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|[\w-]+(?:\.[\w-]+)*\.(?:localhost|test|local|internal))(:\d{1,5})?(?:[/?#]|$)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function web(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * The URL for an address bar entry, or null when it isn't one (and there's no
 * search). `search` turns free text into a URL, e.g. `(q) => \`https://duckduckgo.com/?q=${encodeURIComponent(q)}\``.
 */
export function normalizeAddress(input: string, search?: ((query: string) => string) | null): string | null {
  const value = input.trim();
  if (!value) return null;
  // A port on its own: a dev server on this machine.
  const port = /^:?(\d{1,5})(\/.*)?$/.exec(value);
  if (port && Number(port[1]) > 0 && Number(port[1]) < 65536) return web(`http://localhost:${port[1]}${port[2] ?? '/'}`);
  if (LOCAL_HOST.test(value)) return web(`http://${value}`);
  // `host:port` parses as a scheme, so check for one only after local hosts.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return web(value);
  if (/^[^\s/:]+:\d{1,5}(?:[/?#]|$)/.test(value)) return web(`http://${value}`);
  if (!HAS_SCHEME.test(value) && !/\s/.test(value) && /^[^/?#]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(value)) return web(`https://${value}`);
  return search ? web(search(value)) : null;
}

/** A URL as the address bar shows it when it isn't being edited. */
export function displayAddress(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return url;
    const path = parsed.pathname === '/' && !parsed.search && !parsed.hash ? '' : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.protocol === 'http:' ? 'http://' : ''}${parsed.host}${path}`;
  } catch {
    return url;
  }
}

/** True for a page on this machine: dev servers, which never need a site approval. */
export function isLocalUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i.test(hostname) || /\.localhost$/i.test(hostname);
  } catch {
    return false;
  }
}

export const DUCKDUCKGO_SEARCH = (query: string) => `https://duckduckgo.com/?q=${encodeURIComponent(query)}`;
