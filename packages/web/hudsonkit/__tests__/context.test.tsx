import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import * as context from '../src/context';
import { PlatformProvider, usePlatform, WEB_ADAPTER } from '../src/index';
import { useOptionalTabs, useTab } from '../src/workspace';

// hudsonkit/context hands out the same contexts as the full entries, so a
// provider from `hudsonkit` and a hook from `hudsonkit/context` meet.
describe('hudsonkit/context', () => {
  it('exports the same hooks and provider as the full entries', () => {
    expect(context.PlatformProvider).toBe(PlatformProvider);
    expect(context.usePlatform).toBe(usePlatform);
    expect(context.WEB_ADAPTER).toBe(WEB_ADAPTER);
    expect(context.useTab).toBe(useTab);
    expect(context.useOptionalTabs).toBe(useOptionalTabs);
  });

  it('reads the adapter a full-entry provider gives', () => {
    function Probe() {
      return <span>{context.usePlatform().apiBaseUrl}</span>;
    }
    render(
      <PlatformProvider adapter={{ ...WEB_ADAPTER, apiBaseUrl: 'http://host.test' }}>
        <Probe />
      </PlatformProvider>,
    );
    expect(screen.getByText('http://host.test')).toBeTruthy();
  });
});
