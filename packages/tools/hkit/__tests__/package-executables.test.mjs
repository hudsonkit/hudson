import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAppBundle,
  normalizeHelperExecutables,
  planHelperExecutables,
  shouldUseDeepSigning,
} from '../src/commands/package.mjs';

const canSign = process.platform === 'darwin'
  && spawnSync('xcrun', ['-f', 'cc'], { stdio: 'ignore' }).status === 0;

let root;

function compileExecutable(path) {
  mkdirSync(join(path, '..'), { recursive: true });
  execFileSync('xcrun', ['cc', '-x', 'c', '-', '-o', path], { input: 'int main(void) { return 0; }\n' });
}

function context() {
  return { configDir: root, version: '1.2.3', minimumSystemVersion: '14.0', signingIdentity: '-' };
}

function build(app, bundlePath = join(root, 'dist', `${app.name}.app`)) {
  return buildAppBundle(app, bundlePath, { skipSign: false, keepStaging: false }, context(), []);
}

/** codesign's description of one signed file, from `codesign -dv` (written to stderr). */
function signatureOf(path) {
  return spawnSync('codesign', ['-dv', path], { encoding: 'utf8' }).stderr;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hkit-executables-'));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('hkit helper executables config', () => {
  it('accepts a path or an object, and names each one under the owning bundle', () => {
    expect(normalizeHelperExecutables({})).toEqual([]);
    expect(normalizeHelperExecutables({
      bundleIdentifier: 'dev.hudson.desk',
      executables: [' .build/release/DeskShareAudit ', { path: 'bin/x', name: 'desk-share-audit', identifier: 'dev.hudson.audit' }],
    })).toEqual([
      { path: '.build/release/DeskShareAudit', name: 'DeskShareAudit', identifier: 'dev.hudson.desk.DeskShareAudit', entitlements: undefined },
      { path: 'bin/x', name: 'desk-share-audit', identifier: 'dev.hudson.audit', entitlements: undefined },
    ]);
  });

  it('rejects malformed entries', () => {
    expect(() => normalizeHelperExecutables({ name: 'App', executables: 'x' })).toThrow('executables for App must be an array');
    expect(() => normalizeHelperExecutables({ name: 'App', executables: [{}] })).toThrow('executables[0] for App must name a non-empty path');
    expect(() => normalizeHelperExecutables({ name: 'App', executables: [{ path: 'x', name: 'a/b' }] })).toThrow('no usable file name');
    expect(() => normalizeHelperExecutables({ name: 'App', executables: [{ path: 'x', identifier: ' ' }] })).toThrow('identifier for App must be a non-empty string');
  });

  it('turns off deep signing so each executable keeps its own signature', () => {
    expect(shouldUseDeepSigning({})).toBe(true);
    expect(shouldUseDeepSigning({ executables: ['bin/tool'] })).toBe(false);
  });
});

describe.skipIf(!canSign)('hkit helper executables bundling', { timeout: 60_000 }, () => {
  it('rejects missing files, non-Mach-O files, and names a helper app already uses', () => {
    compileExecutable(join(root, 'bin', 'tool'));
    writeFileSync(join(root, 'bin', 'script.sh'), '#!/bin/sh\n');
    const bundlePath = join(root, 'dist', 'App.app');
    const plan = app => planHelperExecutables({ name: 'App', bundleIdentifier: 'dev.hudson.app', ...app }, bundlePath, context());

    expect(() => plan({ executables: ['bin/missing'] })).toThrow(`executable not found for App: ${join(root, 'bin', 'missing')}`);
    expect(() => plan({ executables: ['bin/script.sh'] })).toThrow('is not a Mach-O binary');
    expect(() => plan({ executables: ['bin/tool', { path: 'bin/tool' }] })).toThrow('duplicate Contents/Helpers name for App: tool');
    expect(() => plan({
      executables: [{ path: 'bin/tool', name: 'Tool.app' }],
      embeddedHelpers: [{ name: 'Tool', bundleName: 'Tool.app', destination: 'Contents/Helpers' }],
    })).toThrow('duplicate Contents/Helpers name for App: Tool.app');
    expect(() => plan({ executables: [{ path: 'bin/tool', entitlements: 'missing.entitlements' }] }))
      .toThrow('entitlements not found for App executable tool');
    expect(plan({ executables: ['bin/tool'] })[0].destination).toBe(join(bundlePath, 'Contents', 'Helpers', 'tool'));
  });

  it('copies a bare executable into Contents/Helpers and signs it before sealing the app', () => {
    compileExecutable(join(root, '.build', 'release', 'App'));
    compileExecutable(join(root, '.build', 'release', 'DeskShareAudit'));

    const { bundlePath } = build({
      name: 'App',
      bundleIdentifier: 'dev.hudson.test.app',
      binaryPath: '.build/release/App',
      executables: [{ path: '.build/release/DeskShareAudit', name: 'desk-share-audit' }],
    });

    const helper = join(bundlePath, 'Contents', 'Helpers', 'desk-share-audit');
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    expect(signatureOf(helper)).toContain('Identifier=dev.hudson.test.app.desk-share-audit');
    expect(spawnSync('codesign', ['--verify', '--strict', helper]).status).toBe(0);
    expect(spawnSync('codesign', ['--verify', '--deep', '--strict', bundlePath]).status).toBe(0);
    expect(spawnSync(helper).status).toBe(0);
  });

  it('carries executables in a nested helper app, as Scout carries Desk', () => {
    compileExecutable(join(root, '.build', 'release', 'Scout'));
    compileExecutable(join(root, '.build', 'release', 'Desk'));
    compileExecutable(join(root, '.build', 'release', 'DeskShareAudit'));

    const { bundlePath } = build({
      name: 'Scout',
      bundleIdentifier: 'dev.hudson.test.scout',
      binaryPath: '.build/release/Scout',
      embeddedHelpers: [{
        name: 'Desk',
        bundleName: 'Desk.app',
        bundleIdentifier: 'dev.hudson.test.desk',
        binaryPath: '.build/release/Desk',
        executables: [{ path: '.build/release/DeskShareAudit', name: 'desk-share-audit' }],
      }],
    });

    const desk = join(bundlePath, 'Contents', 'Library', 'LoginItems', 'Desk.app');
    const helper = join(desk, 'Contents', 'Helpers', 'desk-share-audit');
    expect(existsSync(helper)).toBe(true);
    expect(signatureOf(helper)).toContain('Identifier=dev.hudson.test.desk.desk-share-audit');
    expect(spawnSync('codesign', ['--verify', '--deep', '--strict', desk]).status).toBe(0);
    expect(spawnSync('codesign', ['--verify', '--deep', '--strict', bundlePath]).status).toBe(0);
  });

  it('checks every executable before assembling any bundle', () => {
    compileExecutable(join(root, '.build', 'release', 'Scout'));
    compileExecutable(join(root, '.build', 'release', 'Desk'));
    const bundlePath = join(root, 'dist', 'Scout.app');

    expect(() => build({
      name: 'Scout',
      bundleIdentifier: 'dev.hudson.test.scout',
      binaryPath: '.build/release/Scout',
      embeddedHelpers: [{
        name: 'Desk',
        bundleIdentifier: 'dev.hudson.test.desk',
        binaryPath: '.build/release/Desk',
        executables: ['.build/release/missing'],
      }],
    }, bundlePath)).toThrow('executable not found for Desk');
    expect(existsSync(bundlePath)).toBe(false);
  });
});
