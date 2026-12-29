import { expect, it } from 'vitest';
import { restoreWorkspaceSelection } from '../src/workspace/tabs/workspaceSelection';
import cases from './fixtures/workspace-restore.json';

it.each(cases)('workspace restoration — $name', ({ groups, focusedGroup, expected }) => {
  expect(restoreWorkspaceSelection(groups, focusedGroup)).toEqual(expected);
});
