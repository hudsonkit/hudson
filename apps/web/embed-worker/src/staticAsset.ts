const STATIC_ASSET_ORIGIN = 'https://app.hudsonkit.com';

/**
 * True when `?v=` names exactly the bytes the origin returned. The origin
 * stamps X-Hudson-Embed-Hash on the asset (site/export-pages.mjs); the site and
 * this worker deploy separately, so trusting `?v=` alone could pin an old
 * bundle under a new hash for a year.
 */
function isCurrentVersion(url: URL, response: Response): boolean {
  if (response.status !== 200 && response.status !== 304) return false;
  const hash = response.headers.get('X-Hudson-Embed-Hash');
  return hash !== null && hash === url.searchParams.get('v');
}

export async function fetchStaticEmbedAsset(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const assetUrl = new URL(`${url.pathname}${url.search}`, STATIC_ASSET_ORIGIN);
  const response = await fetch(new Request(assetUrl, request));
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('X-Hudson-Asset-Proxy', '1');
  // Unversioned or mismatched requests keep the origin's revalidating policy.
  if (isCurrentVersion(url, response)) {
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
