// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Until hudsonkit 0.7 deletes `hudsonkit/browser`, its copy of the browser
// view must match this one apart from imports, so a fix here also reaches
// 0.6 users. Change both copies, or end the overlap.
const here = resolve(__dirname, '../renderer');
const core = resolve(__dirname, '../../../hudsonkit/src/browser');

/** The file without its import statements (single- or multi-line). */
function body(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];\n/gm, '')
    .replace(/^import\s+['"][^'"]+['"];\n/gm, '');
}

describe('hudsonkit/browser parity', () => {
  for (const file of ['BrowserView.tsx', 'address.ts', 'describe.ts']) {
    it(`${file} matches the core copy, imports aside`, () => {
      const mine = body(resolve(here, file));
      expect(mine.length).toBeGreaterThan(200);
      expect(body(resolve(core, file))).toBe(mine);
    });
  }
});
