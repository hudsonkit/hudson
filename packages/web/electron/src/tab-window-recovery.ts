import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface SavedWindow {
  id: string;
  bounds: Electron.Rectangle;
}

interface SessionIndex {
  version: 1;
  homeId: string;
  windows: SavedWindow[];
  /** Snapshot IDs to read after restart without recreating native windows. */
  retiredWindowIds?: string[];
  focusedId: string;
  owners: Record<string, string>;
}

// Bound both the size of a read and the number of windows a bad index could open.
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_WINDOWS = 128;
const MAX_SNAPSHOTS = 4096;
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

function valid(index: SessionIndex): boolean {
  if (index?.version !== 1 || typeof index.homeId !== 'string' || !uuid.test(index.homeId) ||
    !Array.isArray(index.windows) || index.windows.length > MAX_WINDOWS ||
    (index.retiredWindowIds !== undefined && (!Array.isArray(index.retiredWindowIds) ||
      index.retiredWindowIds.length + index.windows.length > MAX_SNAPSHOTS)) ||
    !index.owners || typeof index.owners !== 'object' || Array.isArray(index.owners)) return false;
  const ids = new Set([index.homeId]);
  for (const child of index.windows) {
    if (!child?.bounds || typeof child.id !== 'string' || !uuid.test(child.id) || ids.has(child.id)) return false;
    const { x, y, width, height } = child.bounds;
    if (![x, y, width, height].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 1_000_000) ||
      width <= 0 || height <= 0) return false;
    ids.add(child.id);
  }
  if (!ids.has(index.focusedId)) return false;
  for (const id of index.retiredWindowIds ?? []) {
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id)) return false;
    ids.add(id);
  }
  return Object.entries(index.owners).every(([tab, id]) => tab && ids.has(id));
}

export function sessionFile(directory: string, url: string, workspaceId: string, homeStoreId: string): string {
  const key = createHash('sha256').update(JSON.stringify([url, workspaceId, homeStoreId])).digest('hex');
  return join(directory, key + '.json');
}

/** Only identities and native geometry live here. The renderer owns the actual snapshots. */
export class TabWindowRecovery {
  private constructor(
    readonly file: string, private index: SessionIndex, private pending: boolean, private readonly coldLoad = true,
  ) {}

  static open(file: string, coldLoad = true): TabWindowRecovery | undefined {
    try {
      if (statSync(file).size > MAX_BYTES) return;
      const index = JSON.parse(readFileSync(file, 'utf8'));
      if (valid(index)) {
        const pending = index.windows.length > 0 || (coldLoad && !!index.retiredWindowIds?.length);
        return new TabWindowRecovery(file, index, pending, coldLoad);
      }
    } catch (error) {
      // Never replace an unreadable index or a newer format with an empty workspace.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
      const homeId = randomUUID();
      const session = new TabWindowRecovery(file, { version: 1, homeId, windows: [], focusedId: homeId, owners: {} }, false);
      if (session.save(session.index)) return session;
    }
  }

  get homeId() { return this.index.homeId; }
  get focusedId() { return this.index.focusedId; }
  get recovery() {
    if (!this.pending) return;
    const retired = this.coldLoad ? this.index.retiredWindowIds ?? [] : [];
    return {
      windowIds: [...this.index.windows.map(child => child.id), ...retired],
      owners: { ...this.index.owners },
      ...(retired.length ? { retiredWindowIds: [...retired] } : {}),
    };
  }

  savedWindow(id: string): SavedWindow | undefined {
    return this.index.windows.find(child => child.id === id);
  }

  liveOwners(otherWindows: Set<string>): Record<string, string> | undefined {
    if (this.pending || !otherWindows.size) return;
    const entries = Object.entries(this.index.owners).filter(([, id]) => otherWindows.has(id));
    if (entries.length) return Object.fromEntries(entries);
  }

  /** A renderer save can precede Chromium's disk write. Keep a retired snapshot
   * until a later launch confirms none of its tabs needed a fresh copy. */
  confirm(ids: string[], retain: string[] = []): SavedWindow[] | undefined {
    if (!this.pending) return [];
    const retired = new Set(this.index.retiredWindowIds);
    if (!Array.isArray(ids) || ids.length > this.index.windows.length ||
      !Array.isArray(retain) || retain.length > retired.size ||
      retain.some(id => !retired.has(id))) return;
    const retained = new Set(retain);
    if (retained.size !== retain.length) return;
    const keep = new Set(ids);
    const windows = this.index.windows.filter(child => keep.has(child.id));
    if (windows.length !== ids.length) return;
    const focusedId = keep.has(this.focusedId) ? this.focusedId : this.homeId;
    // Preserve retirement order even if reconciliation visited newer backups first.
    const retiredWindowIds = [...retired].filter(id => !this.coldLoad || retained.has(id));
    for (const child of this.index.windows) if (!keep.has(child.id)) retiredWindowIds.push(child.id);
    const snapshots = new Set([...ids, ...retiredWindowIds]);
    // A second crash could still leave older duplicate copies on disk.
    const owners = snapshots.size ? Object.fromEntries(Object.entries(this.index.owners)
      .filter(([, owner]) => owner === this.homeId || snapshots.has(owner))) : {};
    if (!this.save({ ...this.index, windows, retiredWindowIds, focusedId, owners })) return;
    this.pending = false;
    return windows;
  }

  claim(tabs: string[], owner: string, created?: SavedWindow): boolean {
    const windows = created ? [...this.index.windows, created] : this.index.windows;
    const owners = { ...this.index.owners, ...Object.fromEntries(tabs.map(tab => [tab, owner])) };
    return this.save({ ...this.index, windows, owners });
  }

  remove(id: string): void {
    const windows = this.index.windows.filter(child => child.id !== id);
    if (windows.length === this.index.windows.length) return;
    const retiredWindowIds = [...(this.index.retiredWindowIds ?? []), id];
    const focusedId = this.focusedId === id ? this.homeId : this.focusedId;
    this.save({ ...this.index, windows, retiredWindowIds, focusedId });
  }

  place(id: string, bounds?: Electron.Rectangle, focused = false): void {
    // The home may receive initial native focus while its renderer is still loading.
    if (this.pending) return;
    const child = this.index.windows.find(win => win.id === id);
    if (!child && id !== this.homeId) return;
    const focusedId = focused ? id : this.focusedId;
    const moved = child && bounds && (['x', 'y', 'width', 'height'] as const).some(k => bounds[k] !== child.bounds[k]);
    if (!moved && focusedId === this.focusedId) return;
    const windows = moved ? this.index.windows.map(win => win === child ? { id, bounds } : win) : this.index.windows;
    this.save({ ...this.index, windows, focusedId });
  }

  // Transfers must not release the source between a destination ACK and this rename.
  private save(index: SessionIndex): boolean {
    if (!valid(index)) return false;
    const json = JSON.stringify(index);
    if (Buffer.byteLength(json) > MAX_BYTES) return false;
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temp, json, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, this.file);
      this.index = index;
      return true;
    } catch {
      try { unlinkSync(temp); } catch { /* No temporary file was created. */ }
      return false;
    }
  }
}
