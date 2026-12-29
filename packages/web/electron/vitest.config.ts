import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const hudsonkit = resolve(__dirname, '../hudsonkit/src');
const rootModules = resolve(__dirname, '../../../node_modules');

export default defineConfig({
  test: { environment: 'node' },
  resolve: {
    // One React for the renderer tests: hudsonkit's source and this package
    // must share it, as they do in an app.
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: 'hudsonkit/browser', replacement: resolve(hudsonkit, 'browser.ts') },
      { find: 'hudsonkit/bridge-protocol', replacement: resolve(hudsonkit, 'platform/bridgeProtocol.ts') },
      { find: 'hudsonkit/workspace', replacement: resolve(hudsonkit, 'workspace.ts') },
      { find: 'hudsonkit/context', replacement: resolve(hudsonkit, 'context.ts') },
      { find: /^hudsonkit$/, replacement: resolve(hudsonkit, 'index.ts') },
      { find: /^react$/, replacement: resolve(rootModules, 'react') },
      { find: /^react-dom$/, replacement: resolve(rootModules, 'react-dom') },
    ],
  },
});
