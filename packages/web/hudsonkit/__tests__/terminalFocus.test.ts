import { expect, it } from 'vitest';
import { terminalFocusAction } from '../src/components/terminalFocus';
import cases from './fixtures/terminal-focus.json';

it.each(cases)('terminal focus — $name', test => {
  expect(terminalFocusAction(test)).toBe(test.action);
});
