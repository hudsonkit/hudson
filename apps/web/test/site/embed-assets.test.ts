// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStaticEmbedAsset } from '../../embed-worker/src/staticAsset';
import { copyAppIcons, embedClientHeaders } from '../../site/export-pages.mjs';

const REVALIDATE = 'public, max-age=0, must-revalidate';
const IMMUTABLE = 'public, max-age=31536000, immutable';

describe('embed client caching', () => {
  const origin = vi.fn();
  beforeEach(() => vi.stubGlobal('fetch', origin));
  afterEach(() => vi.unstubAllGlobals());

  async function cacheControl(path: string, hash?: string, status = 200) {
    origin.mockResolvedValue(new Response(status === 304 ? null : 'bundle', {
      status,
      headers: { 'Cache-Control': REVALIDATE, ...(hash ? { 'X-Hudson-Embed-Hash': hash } : {}) },
    }));
    const response = await fetchStaticEmbedAsset(new Request(`https://hudsonkit.com${path}`));
    return response.headers.get('Cache-Control');
  }

  it('caches the bundle for good when ?v= matches the served bytes', async () => {
    expect(await cacheControl('/embed/client.js?v=abc', 'abc')).toBe(IMMUTABLE);
    expect(await cacheControl('/embed/client.js?v=abc', 'abc', 304)).toBe(IMMUTABLE);
  });

  it('keeps revalidating unversioned, stale, unlabelled and failed responses', async () => {
    expect(await cacheControl('/embed/client.js', 'abc')).toBe(REVALIDATE);
    expect(await cacheControl('/embed/client.js?v=', 'abc')).toBe(REVALIDATE);
    expect(await cacheControl('/embed/client.js?v=new', 'old')).toBe(REVALIDATE);
    expect(await cacheControl('/embed/client.js?v=abc')).toBe(REVALIDATE);
    expect(await cacheControl('/embed/client.css?v=abc')).toBe(REVALIDATE);
    expect(await cacheControl('/embed/client.js?v=abc', 'abc', 404)).toBe(REVALIDATE);
  });
});

describe('static export', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'hudson-export-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('labels the embed bundle with its content hash', async () => {
    expect(await embedClientHeaders(dir)).toEqual([]);
    await mkdir(join(dir, 'embed'));
    await writeFile(join(dir, 'embed', 'client.js'), 'bundle');
    const hash = createHash('sha256').update('bundle').digest('hex').slice(0, 12);
    expect(await embedClientHeaders(dir)).toContain(`  X-Hudson-Embed-Hash: ${hash}`);
  });

  it('copies the app icons and fails when one is missing', async () => {
    const app = join(dir, 'app');
    await mkdir(app);
    await writeFile(join(app, 'favicon.ico'), 'ico');
    await expect(copyAppIcons(join(dir, 'out'), app)).rejects.toThrow('icon.svg');
    await writeFile(join(app, 'icon.svg'), 'svg');
    await copyAppIcons(join(dir, 'out'), app);
    expect(await readFile(join(dir, 'out', 'icon.svg'), 'utf-8')).toBe('svg');
  });
});
