import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HUD_TERMINAL_THEMES, terminalThemeById } from '../src/components/terminalThemes';

// HudTerminalThemes in HudsonKit (Swift) is the source of these themes.
const swiftDir = resolve(__dirname, '../../../native/apple/HudsonKit/Sources/HudsonTerminal');
const swift = ['HudTerminalAppearance.swift', 'HudTerminalThemes.swift']
  .map((name) => readFileSync(resolve(swiftDir, name), 'utf8'))
  .join('\n');

function swiftTheme(id: string) {
  const start = swift.indexOf(`id: "${id}"`);
  expect(start, `Swift theme ${id}`).toBeGreaterThan(-1);
  const body = swift.slice(start, swift.indexOf('\n    )', start));
  const color = (key: string) => `#${body.match(new RegExp(`${key}: \\.init\\(hex: 0x([0-9A-Fa-f]{6})\\)`))![1]!.toLowerCase()}`;
  return {
    id,
    name: body.match(/name: "([^"]+)"/)![1],
    colorScheme: body.match(/colorScheme: \.(dark|light)/)![1],
    background: color('background'),
    foreground: color('foreground'),
    cursor: color('cursor'),
    selectionBackground: color('selectionBackground'),
    selectionForeground: color('selectionForeground'),
    ansi: [...body.split('ansiPalette:')[1]!.matchAll(/0x([0-9A-Fa-f]{6})/g)].map((m) => `#${m[1]!.toLowerCase()}`),
  };
}

describe('Hudson terminal themes', () => {
  it('match the Swift themes id for id and color for color', () => {
    const swiftIds = [...swift.matchAll(/TerminiTerminalTheme\(\s*id: "([^"]+)"/g)].map((m) => m[1]);
    expect(HUD_TERMINAL_THEMES.map((theme) => theme.id)).toEqual(swiftIds);
    for (const theme of HUD_TERMINAL_THEMES) {
      expect(theme).toEqual(swiftTheme(theme.id));
    }
  });

  it('finds a theme by id and nothing for an unknown id', () => {
    expect(terminalThemeById('ember-glow')?.name).toBe('Ember Glow');
    expect(terminalThemeById('auto')).toBeUndefined();
    expect(terminalThemeById(undefined)).toBeUndefined();
  });
});
