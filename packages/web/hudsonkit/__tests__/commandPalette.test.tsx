import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CommandPalette from '../src/components/overlays/CommandPalette';

afterEach(cleanup);

it('keeps commands with the same ID from different apps independently selectable', () => {
  const notes = { id: 'create', label: 'Create note', action: vi.fn() };
  const tasks = { id: 'create', label: 'Create task', action: vi.fn() };
  const palette = (commands: typeof tasks[]) =>
    <CommandPalette isOpen commands={commands} onClose={vi.fn()} />;
  const { rerender } = render(palette([notes, tasks]));
  const input = screen.getByRole('combobox');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Create task');
  rerender(palette([tasks, notes]));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(tasks.action).toHaveBeenCalledOnce();
  fireEvent.mouseMove(screen.getByRole('option', { name: 'Create note' }));
  rerender(palette([tasks]));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(notes.action).not.toHaveBeenCalled();
  expect(tasks.action).toHaveBeenCalledOnce();
});
