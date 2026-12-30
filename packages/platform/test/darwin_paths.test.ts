/**
 * Darwin path-resolution tests — pure filesystem helpers.
 *
 * The QQ data root is the sandboxed container path; the per-account layout is
 * identical to linux (hashed `nt_qq_<hash>` dirs, two login.db locations).
 * QQ install paths are the app-bundle layout (`…/Contents/Resources/app`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  accountDirName,
  candidateQqRoots,
  compareQqVersionStrings,
  defaultQqDataRoot,
  discoverQqInstalls,
  discoverQqInstallsAsync,
  findLoginDbs,
  findNtMsgDb,
  findQqBundlesViaSpotlightAsync,
  findQqMajorNode,
  findQqWrapperNode,
  isOfficialQqEntryMain,
  rankQqInstalls,
  resetSpotlightQqCache,
} from '../src/darwin/paths';

const tmpRoots: string[] = [];

function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-darwin-paths-'));
  tmpRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

describe('data root', () => {
  it('derives the sandboxed container path from home', () => {
    expect(defaultQqDataRoot('/Users/test')).toBe(
      join(
        '/Users/test',
        'Library',
        'Containers',
        'com.tencent.qq',
        'Data',
        'Library',
        'Application Support',
        'QQ',
      ),
    );
  });

  it('prepends an existing override and dedupes', () => {
    const override = tmpRoot();
    const roots = candidateQqRoots('/Users/test', override);
    expect(roots[0]).toBe(override);
    expect(roots).toContain(defaultQqDataRoot('/Users/test'));
    expect(new Set(roots).size).toBe(roots.length);
  });
});

describe('login.db (same two-location list as linux)', () => {
  it('finds primary then supplementary in merge-priority order', () => {
    const root = tmpRoot();
    const primary = join(root, 'global', 'nt_db');
    const secondary = join(root, 'nt_qq', 'global', 'nt_db');
    mkdirSync(primary, { recursive: true });
    mkdirSync(secondary, { recursive: true });
    writeFileSync(join(primary, 'login.db'), '');
    writeFileSync(join(secondary, 'login.db'), '');

    const dbs = findLoginDbs('/Users/test', root);
    expect(dbs).toEqual([join(primary, 'login.db'), join(secondary, 'login.db')]);
  });

  it('returns only the locations that exist', () => {
    const root = tmpRoot();
    const primary = join(root, 'global', 'nt_db');
    mkdirSync(primary, { recursive: true });
    writeFileSync(join(primary, 'login.db'), '');
    expect(findLoginDbs('/Users/test', root)).toEqual([join(primary, 'login.db')]);
  });
});

describe('per-account databases (hashed dir, same as linux)', () => {
  it('resolves nt_msg.db under nt_qq_<hash>', () => {
    const root = tmpRoot();
    const uid = 'u_LKt3AdAIMP-CUfn6ydzDzw';
    const db = join(root, accountDirName(uid), 'nt_db');
    mkdirSync(db, { recursive: true });
    writeFileSync(join(db, 'nt_msg.db'), '');
    expect(findNtMsgDb(uid, '/Users/test', root)).toBe(join(db, 'nt_msg.db'));
  });

  it('returns null when the uid is empty', () => {
    expect(findNtMsgDb('', '/Users/test', tmpRoot())).toBeNull();
  });
});

describe('QQ install (app bundle layout)', () => {
  it('resolves wrapper.node / major.node under Contents/Resources/app', () => {
    const app = join(tmpRoot(), 'QQ.app');
    const resourcesApp = join(app, 'Contents', 'Resources', 'app');
    mkdirSync(resourcesApp, { recursive: true });
    writeFileSync(join(resourcesApp, 'wrapper.node'), '');
    writeFileSync(join(resourcesApp, 'major.node'), '');

    const exe = join(app, 'Contents', 'MacOS', 'QQ');
    expect(findQqWrapperNode(exe)).toBe(join(resourcesApp, 'wrapper.node'));
    expect(findQqMajorNode(exe)).toBe(join(resourcesApp, 'major.node'));
  });

  it('returns null when the companion file is missing', () => {
    const app = join(tmpRoot(), 'QQ.app');
    mkdirSync(join(app, 'Contents', 'Resources', 'app'), { recursive: true });
    expect(findQqWrapperNode(join(app, 'Contents', 'MacOS', 'QQ'))).toBeNull();
  });

  it('discovers official + App Store installs, excludes debug copy, and ranks clean newer installs first', () => {
    const root = tmpRoot();
    const sysApps = join(root, 'Applications');
    const userHome = join(root, 'home');
    const userApps = join(userHome, 'Applications');
    const makeApp = (
      dir: string,
      name: string,
      opts: {
        version: string;
        main?: string;
        isMas?: boolean;
        receipt?: boolean;
        debugCopy?: boolean;
      },
    ) => {
      const app = join(dir, name);
      mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
      mkdirSync(join(app, 'Contents', 'Resources', 'app'), { recursive: true });
      writeFileSync(join(app, 'Contents', 'MacOS', 'QQ'), '');
      writeFileSync(
        join(app, 'Contents', 'Resources', 'app', 'package.json'),
        JSON.stringify({
          name: 'qq-chat',
          productName: 'QQ',
          version: opts.version,
          main: opts.main ?? './application.asar/app_launcher/index.js',
          ...(opts.isMas ? { isMas: true } : {}),
        }),
      );
      if (opts.receipt) mkdirSync(join(app, 'Contents', '_MASReceipt'), { recursive: true });
      if (opts.debugCopy) {
        writeFileSync(
          join(app, 'Contents', 'Resources', 'weq-debug-copy.json'),
          JSON.stringify({
            format: 1,
            source: '/Applications/QQ.app',
            sourceVersion: opts.version,
          }),
        );
      }
      return app;
    };

    const patchedOfficial = makeApp(sysApps, 'QQ.app', {
      version: '7.0.1-52892',
      main: 'loadNineBird.js',
    });
    const masNewer = makeApp(sysApps, 'QQ 2.app', {
      version: '7.0.6-55723',
      isMas: true,
      receipt: true,
    });
    makeApp(userApps, 'QQ-WeQ.app', { version: '7.0.1-52892', debugCopy: true });

    const installs = discoverQqInstalls(userHome, {
      appDirs: [sysApps, userApps],
      spotlightBundles: () => [],
    });
    expect(installs.map((i) => i.bundlePath)).toEqual([masNewer, patchedOfficial]);
    expect(installs[0]).toMatchObject({
      version: '7.0.6-55723',
      isAppStore: true,
      hasCustomEntry: false,
    });
    expect(installs[1]).toMatchObject({
      version: '7.0.1-52892',
      isAppStore: false,
      hasCustomEntry: true,
    });

    // 同版本且都干净时官网版优先于 App Store 版。
    const ranked = rankQqInstalls([
      {
        bundlePath: '/Applications/QQ 2.app',
        executablePath: '/Applications/QQ 2.app/Contents/MacOS/QQ',
        version: '7.0.6-55723',
        isAppStore: true,
        hasCustomEntry: false,
      },
      {
        bundlePath: '/Applications/QQ.app',
        executablePath: '/Applications/QQ.app/Contents/MacOS/QQ',
        version: '7.0.6-55723',
        isAppStore: false,
        hasCustomEntry: false,
      },
    ]);
    expect(ranked[0]?.bundlePath).toBe('/Applications/QQ.app');
    expect(isOfficialQqEntryMain('./application.asar/app_launcher/index.js')).toBe(true);
    expect(isOfficialQqEntryMain('loadNineBird.js')).toBe(false);
    expect(compareQqVersionStrings('7.0.6-55723', '7.0.1-52892')).toBeGreaterThan(0);
  });

  it('async Spotlight probe memoizes results and filters implausible bundles', async () => {
    resetSpotlightQqCache();
    let clock = 1_000_000;
    const execFile = vi.fn(async () => ({
      stdout: [
        '/Volumes/Backup/QQ.app',
        '/Users/tester/.Trash/QQ.app',
        '/Users/tester/.hidden/QQ.app',
        '/opt/apps/QQ.app',
      ].join('\n'),
    }));
    const first = await findQqBundlesViaSpotlightAsync({ execFile, now: () => clock });
    expect(first).toEqual(['/opt/apps/QQ.app']);
    expect(execFile).toHaveBeenCalledTimes(1);

    // Within TTL: hits cache without spawning mdfind again.
    clock += 60_000;
    const second = await findQqBundlesViaSpotlightAsync({ execFile, now: () => clock });
    expect(second).toEqual(['/opt/apps/QQ.app']);
    expect(execFile).toHaveBeenCalledTimes(1);

    // discoverQqInstallsAsync falls back to async Spotlight when standard appDirs are empty.
    const emptyDir = tmpRoot();
    const customApp = join(tmpRoot(), 'QQ.app');
    mkdirSync(join(customApp, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(customApp, 'Contents', 'Resources', 'app'), { recursive: true });
    writeFileSync(join(customApp, 'Contents', 'MacOS', 'QQ'), '');
    writeFileSync(
      join(customApp, 'Contents', 'Resources', 'app', 'package.json'),
      JSON.stringify({
        name: 'qq-chat',
        productName: 'QQ',
        version: '7.0.6-55723',
        main: './application.asar/app_launcher/index.js',
      }),
    );
    resetSpotlightQqCache();
    const asyncExec = vi.fn(async () => ({ stdout: `${customApp}\n` }));
    const discovered = await discoverQqInstallsAsync(tmpRoot(), {
      appDirs: [emptyDir],
      execFile: asyncExec,
    });
    expect(discovered.map((i) => i.bundlePath)).toEqual([customApp]);
    expect(asyncExec).toHaveBeenCalledTimes(1);
    resetSpotlightQqCache();
  });
});
