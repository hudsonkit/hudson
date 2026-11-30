import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SectionContract } from '@/marketing/sheets/SectionContract';
import { SectionStart } from '@/marketing/sheets/SectionStart';

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });
  // jsdom has none; commands glide unless the visitor prefers reduced motion.
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});
afterEach(() => vi.unstubAllGlobals());

const openPalette = () => {
  const button = screen.getByRole('button', { name: 'Commands' });
  fireEvent.click(button);
  return { button, input: screen.getByRole('combobox') };
};

describe('contract demo palette', () => {
  it('leaves focus alone while the tide plays', async () => {
    render(<SectionContract />);
    const slider = screen.getAllByRole('slider')[0];
    fireEvent.click(screen.getByRole('button', { name: 'Play the day' }));
    const { input } = openPalette();
    expect(input).toHaveFocus();

    const web = screen.getByRole('radio', { name: 'Web' });
    const before = slider.getAttribute('aria-valuetext') ?? slider.getAttribute('aria-valuenow');
    act(() => web.focus());
    await act(() => new Promise(r => setTimeout(r, 400)));
    // Guard: playback really did re-render the section.
    expect(slider.getAttribute('aria-valuetext') ?? slider.getAttribute('aria-valuenow')).not.toBe(before);
    expect(web).toHaveFocus();
  });

  it('returns focus to Commands after Escape and after running a command', () => {
    render(<SectionContract />);
    for (const key of ['Escape', 'Enter']) {
      const { button, input } = openPalette();
      fireEvent.keyDown(input, { key });
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(button).toHaveFocus();
    }
  });

  it('closes on an outside press without moving focus to Commands', () => {
    render(<SectionContract />);
    const { button } = openPalette();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(button).not.toHaveFocus();
  });
});

describe('arrow keys', () => {
  it('move the platform choice, wrapping at the ends', () => {
    render(<SectionContract />);
    const radio = (name: string) => screen.getByRole('radio', { name });
    act(() => radio('Web').focus());
    fireEvent.keyDown(radio('Web'), { key: 'ArrowRight' });
    expect(radio('macOS')).toHaveFocus();
    expect(radio('macOS')).toBeChecked();
    expect(radio('Web').tabIndex).toBe(-1);
    fireEvent.keyDown(radio('macOS'), { key: 'ArrowRight' });
    fireEvent.keyDown(radio('iOS'), { key: 'ArrowRight' });
    expect(radio('Web')).toBeChecked();
  });

  it('move between the quickstart steps', () => {
    render(<SectionStart />);
    const tabs = screen.getAllByRole('tab');
    act(() => tabs[1].focus());
    fireEvent.keyDown(tabs[1], { key: 'ArrowDown' });
    expect(tabs[2]).toHaveFocus();
    expect(tabs[2]).toHaveAttribute('aria-selected', 'true');
    expect(tabs.map(t => t.tabIndex)).toEqual([-1, -1, 0]);
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(screen.getByRole('tabpanel')).toHaveTextContent('bun add hudsonkit');
  });
});
