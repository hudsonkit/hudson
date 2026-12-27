import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserPipController } from '../browser-pip';

const display = { workArea: { x: -1440, y: 24, width: 1440, height: 900 } };

class Preview extends EventEmitter {
  static latest: Preview;
  webContents = Object.assign(new EventEmitter(), { executeJavaScript: vi.fn(async () => {}) });
  resizable = true;
  constructor(public bounds: Electron.Rectangle) {
    super();
    Preview.latest = this;
  }
  getBounds() { return this.bounds; }
  setBounds(bounds: Electron.Rectangle) { this.bounds = bounds; }
  setResizable(value: boolean) { this.resizable = value; }
  setMinimumSize() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  isDestroyed() { return false; }
  showInactive() {}
  async loadURL() { this.webContents.emit('did-finish-load'); }
  close() { this.emit('closed'); }
  click(action: string) {
    this.webContents.emit('will-navigate', { preventDefault() {} }, 'hudson-pip://' + action);
  }
}

vi.mock('electron', () => ({
  get BrowserWindow() { return Preview; },
  screen: { getPrimaryDisplay: () => display, getDisplayMatching: () => display },
}));
vi.mock('../guests', () => ({ findGuest: () => guest }));

const guest = {
  contents: Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getTitle: () => 'Test',
    capturePage: vi.fn(async () => ({ isEmpty: () => true })),
  }),
  registry: { hold: () => 'pip', release: vi.fn() },
  state: { url: 'https://example.com/' },
};
const recovery = { hint: 'Reopen from View', onChange: vi.fn() };
const onTakeover = vi.fn();
const pip = createBrowserPipController({
  recovery, onTakeover, onFocusGuest: vi.fn(), onStateChange: vi.fn(), getDriver: () => null,
});

afterEach(() => {
  pip.dispose();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('floating browser preview', () => {
  it('restores expanded and custom bounds independently and skips capture while minimized', async () => {
    vi.useFakeTimers();
    pip.open(7, { source: 'agent' });
    const win = Preview.latest;
    const compact = { x: -560, y: 590, width: 480, height: 300 };
    win.setBounds(compact);
    win.click('size');
    const expanded = win.bounds;
    expect(expanded.width).toBeGreaterThan(compact.width);
    expect(expanded.x + expanded.width).toBeLessThan(0);
    win.click('minimize');
    expect(win.bounds.height).toBe(48);
    expect(win.resizable).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(guest.contents.capturePage).toHaveBeenCalledTimes(1);
    win.click('size');
    expect(win.bounds).toEqual(expanded);
    expect(win.resizable).toBe(true);
    expect(guest.contents.capturePage).toHaveBeenCalledTimes(2);
    win.click('size');
    expect(win.bounds).toEqual(compact);
    expect(guest.registry.release).not.toHaveBeenCalled();
    expect(onTakeover).not.toHaveBeenCalled();
    pip.onAgentEnd(7);
    expect(pip.isOpen(7)).toBe(false);
    expect(recovery.onChange).not.toHaveBeenCalled();
  });

  it('offers the hidden tab until reopened or destroyed, without taking over', () => {
    pip.open(7, { source: 'agent' });
    const first = Preview.latest;
    first.click('close');
    expect(pip.isOpen(7)).toBe(false);
    expect(guest.registry.release).toHaveBeenCalledWith('pip');
    expect(onTakeover).not.toHaveBeenCalled();
    expect(recovery.onChange).toHaveBeenLastCalledWith(7);
    pip.open(7);
    expect(recovery.onChange).toHaveBeenLastCalledWith(null);
    first.click('close');
    expect(pip.isOpen(7)).toBe(true);
    pip.toggle(7);
    expect(recovery.onChange).toHaveBeenLastCalledWith(7);
    guest.contents.emit('destroyed');
    expect(recovery.onChange).toHaveBeenLastCalledWith(null);
    expect(guest.contents.listenerCount('destroyed')).toBe(0);
  });
});
