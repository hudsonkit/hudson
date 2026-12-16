/**
 * The terminal themes Hudson ships, for web terminals.
 *
 * The ids and colors match `HudTerminalThemes` in HudsonKit (Swift), which is
 * the source. A test fails when the two drift. A host stores a theme's `id`
 * and finds it again with `terminalThemeById`.
 */

export type HudTerminalThemeId =
  | 'hudson-graphite'
  | 'hudson-paper'
  | 'midnight-bloom'
  | 'ember-glow'
  | 'jade-night'
  | 'paper-lantern'
  | 'blueprint';

export interface HudTerminalTheme {
  id: HudTerminalThemeId;
  name: string;
  colorScheme: 'dark' | 'light';
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  selectionForeground: string;
  /** ANSI colors 0-15: black, red, green, yellow, blue, magenta, cyan, white, then the bright set. */
  ansi: readonly string[];
}

/** Every theme Hudson ships: the two defaults first, then the rest. */
export const HUD_TERMINAL_THEMES: readonly HudTerminalTheme[] = [
  {
    id: 'hudson-graphite',
    name: 'Hudson Graphite',
    colorScheme: 'dark',
    background: '#0a0f14',
    foreground: '#e6edf3',
    cursor: '#6ce5b1',
    selectionBackground: '#12313a',
    selectionForeground: '#f4fbff',
    ansi: [
      '#101820', '#ef6a6a', '#6ce5b1', '#f6c177',
      '#5bc0eb', '#d06a8a', '#4fd1c5', '#d8e2ec',
      '#39505e', '#ff8a8a', '#92f0c7', '#ffd79a',
      '#8ed8f8', '#ea8eaa', '#8ae8dd', '#ffffff',
    ],
  },
  {
    id: 'hudson-paper',
    name: 'Hudson Paper',
    colorScheme: 'light',
    background: '#fafafa',
    foreground: '#1f2937',
    cursor: '#0891b2',
    selectionBackground: '#cfeff6',
    selectionForeground: '#0f172a',
    ansi: [
      '#1f2937', '#c2410c', '#15803d', '#a16207',
      '#2563eb', '#0f766e', '#0891b2', '#e5e7eb',
      '#64748b', '#ea580c', '#16a34a', '#ca8a04',
      '#3b82f6', '#14b8a6', '#06b6d4', '#ffffff',
    ],
  },
  {
    id: 'midnight-bloom',
    name: 'Midnight Bloom',
    colorScheme: 'dark',
    background: '#0d1321',
    foreground: '#e6edf7',
    cursor: '#ff8a5b',
    selectionBackground: '#243b53',
    selectionForeground: '#f8fbff',
    ansi: [
      '#172033', '#ff6b6b', '#8ed081', '#ffd166',
      '#65afff', '#c792ea', '#63d2ff', '#d8e1f0',
      '#41516e', '#ff9c8f', '#b5e48c', '#ffe29a',
      '#90c2ff', '#e0aaff', '#9be7ff', '#ffffff',
    ],
  },
  {
    id: 'ember-glow',
    name: 'Ember Glow',
    colorScheme: 'dark',
    background: '#1a120f',
    foreground: '#f7e7d7',
    cursor: '#ffb36a',
    selectionBackground: '#5d2e1e',
    selectionForeground: '#fff7ed',
    ansi: [
      '#241714', '#e76f51', '#7fb069', '#f4a261',
      '#4ea8de', '#b07bac', '#4fd1c5', '#e9d8c7',
      '#6c4a3d', '#ff9770', '#9ad576', '#ffcc80',
      '#74c0fc', '#d0a5db', '#7be0d6', '#fff5eb',
    ],
  },
  {
    id: 'jade-night',
    name: 'Jade Night',
    colorScheme: 'dark',
    background: '#071a1f',
    foreground: '#dcf7f3',
    cursor: '#6ce5b1',
    selectionBackground: '#124d5f',
    selectionForeground: '#f2fffd',
    ansi: [
      '#10282e', '#f07178', '#6ce5b1', '#f6c177',
      '#5bc0eb', '#c792ea', '#4fd1c5', '#c7ece5',
      '#35535a', '#ff9eaa', '#9cf3cb', '#ffd7a5',
      '#8ed8f8', '#e0b8ff', '#8ae8dd', '#f7fffe',
    ],
  },
  {
    id: 'paper-lantern',
    name: 'Paper Lantern',
    colorScheme: 'light',
    background: '#fff8ec',
    foreground: '#332a1f',
    cursor: '#d94841',
    selectionBackground: '#f7d7a8',
    selectionForeground: '#23180f',
    ansi: [
      '#3f352a', '#c8553d', '#5d8a4a', '#c9941e',
      '#2f6da3', '#8c5e99', '#287d8e', '#e3d6c4',
      '#7d6a58', '#e07a5f', '#7fb069', '#e9c46a',
      '#5a8fc2', '#b084cc', '#4fb0c6', '#fffdf8',
    ],
  },
  {
    id: 'blueprint',
    name: 'Blueprint',
    colorScheme: 'light',
    background: '#f3f8ff',
    foreground: '#16324f',
    cursor: '#2563eb',
    selectionBackground: '#cfe1ff',
    selectionForeground: '#0f2236',
    ansi: [
      '#23384d', '#d94f4f', '#2f855a', '#c48a12',
      '#2563eb', '#8b5cf6', '#0f9fb6', '#dce7f5',
      '#5c7690', '#f97373', '#4eb37d', '#e8b948',
      '#5b8cff', '#b692ff', '#59c6d9', '#ffffff',
    ],
  },
];

/** The shipped theme with this id, if there is one. */
export function terminalThemeById(id: string | null | undefined): HudTerminalTheme | undefined {
  return HUD_TERMINAL_THEMES.find((theme) => theme.id === id);
}

const ANSI_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const;

/** The theme as an xterm.js `ITheme`. */
export function xtermThemeFor(theme: HudTerminalTheme): Record<string, string> {
  const colors: Record<string, string> = {
    background: theme.background,
    foreground: theme.foreground,
    cursor: theme.cursor,
    cursorAccent: theme.background,
    selectionBackground: theme.selectionBackground,
    selectionForeground: theme.selectionForeground,
  };
  ANSI_KEYS.forEach((key, index) => {
    colors[key] = theme.ansi[index]!;
  });
  return colors;
}
