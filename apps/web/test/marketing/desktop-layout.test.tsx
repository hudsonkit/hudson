import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SectionDesktop } from '@/marketing/sheets/SectionDesktop';

describe('desktop workspace example', () => {
  it('keeps one editor and its selection through every placement', () => {
    render(<SectionDesktop />);
    const draft = screen.getByRole('textbox', { name: 'Field note draft' }) as HTMLTextAreaElement;
    const preview = screen.getByRole('article');
    fireEvent.change(draft, { target: { value: 'The ferry left early.' } });
    draft.setSelectionRange(4, 9);
    for (const name of ['Dock below', 'Tabs', 'Split', 'Tabs', 'Dock below', 'Split']) {
      const control = screen.getByRole('radio', { name });
      fireEvent.click(control);
      expect(control).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('textbox')).toBe(draft);
      expect(draft).toHaveValue('The ferry left early.');
      expect(draft.selectionStart).toBe(4);
      expect(draft.selectionEnd).toBe(9);
      expect(preview).toHaveTextContent('The ferry left early.');
      if (name === 'Tabs') {
        expect(preview).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
        expect(preview).toBeVisible();
        expect(draft).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Draft' }));
        expect(draft).toBeVisible();
      } else {
        expect(preview).toBeVisible();
      }
    }
  });

  it('keeps keyboard focus on the selected layout, including wraparound', () => {
    render(<SectionDesktop />);
    const radios = screen.getAllByRole('radio');
    radios[1].focus();
    fireEvent.keyDown(radios[1], { key: 'ArrowRight' });
    expect(radios[2]).toHaveFocus();
    expect(radios[2]).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(radios[2], { key: 'ArrowRight' });
    expect(radios[0]).toHaveFocus();
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Draft' })).toHaveAttribute('aria-pressed', 'true');
  });
});
