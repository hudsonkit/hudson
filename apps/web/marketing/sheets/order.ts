// Deck order. Sheet numbers and the "NN / total" counters are derived from
// this list, so reordering or adding a sheet never leaves a stale number.
// Every sheet that exists. Only the ones in SHEET_ORDER render; the rest stay
// buildable so they can be brought back by adding their id to the order.
export const ALL_SHEET_IDS = [
  'hero',
  'possession',
  'build-workspace',
  'plotter',
  'voice',
  'surfaces',
  'apps',
  'primitives',
  'quickstart',
  'contract',
  'desktop',
  'gallery',
  'start',
] as const;

export type SheetId = (typeof ALL_SHEET_IDS)[number];

// The home page. The numbered drafting sheets are parked: the live workspace
// and the contract demo tell the story the diagrams used to.
export const SHEET_ORDER: readonly SheetId[] = ['hero', 'contract', 'desktop', 'gallery', 'start'];

const pad = (n: number) => String(n).padStart(2, '0');

export const SHEET_TOTAL = pad(SHEET_ORDER.length);

export function sheetNumber(id: SheetId): string {
  return pad(SHEET_ORDER.indexOf(id) + 1);
}
