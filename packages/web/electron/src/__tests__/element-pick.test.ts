// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { swiftFile, swiftSource } from '../../scripts/element-picker';
import { clampElementPick } from '../grab';
import { cancelElementPickScript, elementPickScript } from '../grab-script';

const rect = { x: 40, y: 60, width: 160, height: 48 };
const target = { tagName: 'button', selector: '#save', role: 'button', accessibleName: 'Save', rect };
const url = 'https://user:pass@fixture.test/page?token=private#hash';
const pick = (overrides: object) => clampElementPick({ target: { ...target, ...overrides } }, url);

describe('portable element pick', () => {
  it('embeds the same interaction and cancellation functions in HudsonUIWeb', () => {
    expect(readFileSync(swiftFile, 'utf8')).toBe(swiftSource);
    for (const script of [elementPickScript('a"b'), cancelElementPickScript('a"b')]) {
      expect(() => new Function(script)).not.toThrow();
      expect(script).not.toMatch(/outerHTML|htmlSnippet|nearbyText|__reactFiber|\.value\b|location\.href/);
    }
  });

  it('rebuilds the small result from the selected target and the host URL', () => {
    const raw = { page: { url: 'https://untrusted.test' }, target: {
      ...target, rect: { ...rect, value: 'private' }, attributes: { value: 'private' }, htmlSnippet: 'private',
    }, screenshot: 'private' };
    expect(clampElementPick(raw, url)).toEqual({ page: { url: 'https://fixture.test/page' }, target });
    expect(clampElementPick(raw, 'file:///private/path')?.page.url).toBe('');
    expect(clampElementPick(raw, 'data:text/html,private')?.page.url).toBe('');
    expect(pick({ selector: '[data-testid="save"]' })).not.toBeNull();
    expect(pick({ selector: 'div:nth-of-type(2) > button' })).not.toBeNull();
  });

  it('rejects malformed selectors, names and coordinates', () => {
    for (const selector of ['', '#password', '#x, body', '[value="private"]', 'x'.repeat(701)]) {
      expect(pick({ selector })).toBeNull();
    }
    for (const width of [0, -1, 1e7+1, true, '20', Infinity, NaN]) {
      expect(pick({ rect: { ...rect, width } })).toBeNull();
    }
    for (const accessibleName of ['Bearer secret', 'x'.repeat(201), 'https://fixture.test/?a=1', '<div>']) {
      expect(pick({ accessibleName })?.target.accessibleName).toBeNull();
    }
    expect(pick({ tagName: 'textarea' })?.target.accessibleName).toBeNull();
  });
});
