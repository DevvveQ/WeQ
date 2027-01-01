import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  AUTHORIZATION_TARGETS,
  authorizationExecutable,
} from '../packages/native/authorization.mjs';
import { manifestValidity } from '../packages/native/validity.mjs';
import {
  acquireProcessLock,
  exists,
  hashFile,
  processIsAlive,
  readCache,
  readJson,
  writeJson,
} from './dev-prepare.mjs';
import { durationTone, formatDuration } from '../packages/service/src/common/console_header.mjs';
import { runCommand, startupLog } from './dev-process.mjs';
import { prepareDress } from './dev-dress.mjs';
import { markerPath } from './native-install.mjs';

const kinds = ['font', 'bubble', 'widget'];
const devProfile = 'weq-dev';
const devProfileConfig = fileURLToPath(new URL('./dev-native.cargo.toml', import.meta.url));
const inputs = [
  'Cargo.toml',
  'Cargo.lock',
  'build.rs',
  'build_support',
  'dress-packer',
  'rust-toolchain',
  'rust-toolchain.toml',
  '.cargo',
  'authorization-helper/src',
  'authorization-helper/build.rs',
  'authorization-helper/Cargo.toml',
  'src',
  'vendor',
  ...kinds.map((kind) => `resources/dress/${kind}_resources`),
];
const copy = (from, to) => copyFile(from, to, constants.COPYFILE_FICLONE);

export function nativePlatform(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const target = AUTHORIZATION_TARGETS[key];
  if (!target) throw new Error(`native 暂不支持 ${key}`);
  return {
    key,
    target,
    directory: `native/${platform}/${arch}`,
    library:
      platform === 'win32'
        ? 'nt_helper.dll'
        : platform === 'darwin'
          ? 'libnt_helper.dylib'
          : 'libnt_helper.so',
    helper: authorizationExecutable(key),
  };
}

export async function nativeSourceFingerprint(
  source,
  { env = process.env, platform = nativePlatform(), run = runCommand } = {},
) {
  const listed = await run(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...inputs],
    { cwd: source, env, capture: true },
  );
  // 原始装扮包通常被 Git 忽略，但它们确实参与打包，必须显式纳入指纹。
  const files = [
    ...new Set([
      ...listed.split('\0').filter(Boolean),
      ...kinds.map((kind) => `resources/dress/${kind}_resources`),
      '.cargo/config',
      '.cargo/config.toml',
    ]),
  ].sort();
  const hash = createHash('sha256').update(
    `weq-dev-native-v4\0${resolve(source)}\0${platform.target}\0${devProfile}\0`,
  );
  hash.update(await readFile(devProfileConfig)).update('\0');
  for (const name of [
    'RUSTFLAGS',
    'CARGO_ENCODED_RUSTFLAGS',
    'RUSTUP_TOOLCHAIN',
    'CC',
    'CXX',
    'CFLAGS',
    'CXXFLAGS',
    'CARGO_INCREMENTAL',
    'CARGO_BUILD_INCREMENTAL',
    'WEQ_DRESS_KEYS',
    ...Object.keys(env).filter((name) => name.startsWith('CARGO_PROFILE_')),
  ].sort())
    hash.update(`${name}=${env[name] ?? ''}\0`);
  const hashEntry = async (rootDir, relPath) => {
    const full = join(rootDir, relPath);
    hash.update(`${relPath}\0`);
    try {
      hash.update(await hashFile(full));
    } catch (error) {
      if (error.code === 'ENOENT') {
        hash.update('missing');
        return;
      }
      if (error.code === 'EISDIR') {
        // Submodule gitlink (mode 160000): fingerprint its HEAD and working tree files.
        const head = (
          await run('git', ['rev-parse', 'HEAD'], { cwd: full, env, capture: true })
        ).trim();
        const subListed = await run(
          'git',
          ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
          { cwd: full, env, capture: true },
        );
        hash.update(`submodule:${head}\0`);
        for (const subPath of [...new Set(subListed.split('\0').filter(Boolean))].sort()) {
          await hashEntry(full, subPath);
        }
        return;
      }
      throw error;
    }
  };
  for (const path of files) {
    await hashEntry(source, path);
  }
  return hash.digest('hex');
}

export function nativeFiles(platform = nativePlatform(), { withDress = true } = {}) {
  return [
    `${platform.directory}/nt_helper.node`,
    ...(withDress ? kinds.map((kind) => `resources/dress/${kind}.dat`) : []),
  ];
}

export async function bundleMatches(
  root,
  marker,
  platform = nativePlatform(),
  { withDress = true } = {},
) {
  if (!marker || !Array.isArray(marker.files)) return false;
  for (const path of nativeFiles(platform, { withDress })) {
    // marker 里可能留着旧版 Windows 反斜杠写法，比较前统一成 POSIX 分隔符。
    const expected = marker.files.find((entry) => markerPath(entry.path ?? '') === path)?.sha256;
    if (
      !/^[a-f0-9]{64}$/.test(expected ?? '') ||
      !(await exists(join(root, path))) ||
      (await hashFile(join(root, path))) !== expected
    )
      return false;
  }
  return true;
}

export async function verifyNativeBundle(
  bundle,
  root,
  { local = false, platform = nativePlatform(), run = runCommand, env = process.env } = {},
) {
  // 验证子进程先退出，安装进程自身不持有 .node，Windows 也能替换目标文件。
  await run(
    process.execPath,
    [
      '--input-type=commonjs',
      '-e',
      `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const nt = require(process.argv[1]);
    assert.equal(nt.getInitStatus(), 0, 'native 初始化失败或构建已过期');
    const info = nt.getBuildInfo();
    assert.equal(info.isDev, process.argv[3] === 'local', 'native 来源模式不一致');
    assert.notEqual(info.hostAuthorization, 'denied', '此正式组件需要有效的设备开发授权，或使用本地 nt_helper 源码编译开发版');
    assert.equal(typeof nt.ptFetchOidbPskey, 'function', '当前 native 缺少 QQ 空间和频道所需的 ptFetchOidbPskey，请更新配套 native 后重新启动');
    for (const kind of process.argv[3] === 'local' ? ['font', 'bubble', 'widget'] : []) {
      const { response: { items } } = JSON.parse(fs.readFileSync(path.join(process.argv[2], 'resources/dress', 'ranking-' + kind + '.json')));
      assert(items.slice(0, 20).some(({ item }) => ['config.json', 'main', 'fzfont', 'aio_50.png'].some(part =>
        nt.queryDressResourceUrl(kind, String(item.itemId), part))), kind + ' 装扮资源不匹配');
    }
  `,
      join(bundle, platform.directory, 'nt_helper.node'),
      root,
      local ? 'local' : 'release',
    ],
    {
      cwd: root,
      env: { ...env, NT_HELPER_DRESS_DIR: join(bundle, 'resources/dress') },
      capture: true,
    },
  );
}

function nativeInUseError(pids, message) {
  const list = pids.join(', ');
  return Object.assign(
    new Error(
      message ??
        `当前仓库的 native 正被使用（PID ${list}），如需更新，请先停止占用它的后台服务或开发进程`,
    ),
    { code: 'NATIVE_IN_USE', pids },
  );
}

export async function findNativeHolders(
  root,
  { platform = nativePlatform(), run = runCommand } = {},
) {
  const addon = join(root, platform.directory, 'nt_helper.node');
  if (!(await exists(addon))) return [];
  if (process.platform === 'darwin') {
    let pids;
    try {
      pids = await run('/usr/sbin/lsof', ['-t', addon], { capture: true });
    } catch (error) {
      if (error.exitCode === 1) return [];
      throw error;
    }
    return [...new Set(pids.trim().split(/\s+/).filter(Boolean))];
  }
  if (process.platform === 'linux') {
    const holders = [];
    for (const pid of await readdir('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if ((await readFile(`/proc/${pid}/maps`, 'utf8')).includes(addon)) holders.push(pid);
      } catch (error) {
        if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      }
    }
    return holders;
  }
  // Windows 的已加载 DLL 由系统文件共享规则阻止替换，安装事务会恢复已经替换的文件。
  return [];
}

export async function assertNativeUnused(root, options = {}) {
  const pids = await findNativeHolders(root, options);
  if (pids.length) throw nativeInUseError(pids);
}

function repoDaemonEntries(repoRoots) {
  return repoRoots.flatMap((dir) => [
    join(dir, 'resources/weqbot/weqbot-daemon.mjs'),
    join(dir, 'resources/weqbot/weq-bot.exe'),
    join(dir, 'resources/weqbot/weq-bot'),
    join(dir, 'resources/resources/weqbot/weq-bot.exe'),
    join(dir, 'resources/resources/weqbot/weq-bot'),
    join(dir, 'vendor/weqbot/packages/node/src/daemon-entry.ts'),
  ]);
}

export function parseRepoWeqbotDaemonCommand(command, repoRoots) {
  const text = command.trim();
  for (const entry of repoDaemonEntries(repoRoots)) {
    const marker = `${entry} --serve --account `;
    let index = text.indexOf(marker);
    while (index !== -1) {
      if (index === 0 || /\s/.test(text[index - 1])) {
        const match = /^([1-9]\d*) --socket (.+)$/.exec(text.slice(index + marker.length));
        if (match) return { entry, uin: match[1], socketPath: match[2].trim() };
      }
      index = text.indexOf(marker, index + 1);
    }
  }
  return null;
}

function parseRepoWeqbotDaemonArgv(argv, repoRoots) {
  const entries = new Set(repoDaemonEntries(repoRoots));
  for (let i = 0; i <= argv.length - 5; i++) {
    if (
      entries.has(argv[i]) &&
      argv[i + 1] === '--serve' &&
      argv[i + 2] === '--account' &&
      /^[1-9]\d*$/.test(argv[i + 3]) &&
      argv[i + 4] === '--socket' &&
      argv[i + 5]
    ) {
      return { entry: argv[i], uin: argv[i + 3], socketPath: argv[i + 5] };
    }
  }
  return null;
}

function requestDaemonControl(socketPath, method, params = {}, timeoutMs = 3_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection(socketPath);
    let buffer = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    const timer = setTimeout(
      () => finish(rejectPromise, new Error(`WeqBot daemon 控制请求超时（${method}）`)),
      timeoutMs,
    );
    socket.on('error', (error) => finish(rejectPromise, error));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ v: 1, kind: 'request', id: 1, method, params })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      let envelope;
      try {
        envelope = JSON.parse(buffer.slice(0, newline));
      } catch (error) {
        finish(rejectPromise, error);
        return;
      }
      if (envelope?.v !== 1 || envelope?.kind !== 'response' || envelope?.id !== 1) {
        finish(rejectPromise, new Error('WeqBot daemon 控制响应协议无效'));
        return;
      }
      if (envelope.ok) finish(resolvePromise, envelope.result);
      else
        finish(
          rejectPromise,
          Object.assign(new Error(envelope.error?.message ?? 'WeqBot daemon 控制请求失败'), {
            code: envelope.error?.code,
          }),
        );
    });
  });
}

async function readRepoDaemonHolder(pid, repoRoots, { run = runCommand } = {}) {
  if (process.platform === 'linux') {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return parseRepoWeqbotDaemonArgv(raw.split('\0').filter(Boolean), repoRoots);
  }
  if (process.platform === 'darwin') {
    const command = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], {
      capture: true,
    });
    return parseRepoWeqbotDaemonCommand(command, repoRoots);
  }
  return null;
}

export async function releaseAttachedDaemons(
  root,
  pids,
  {
    run = runCommand,
    log = startupLog,
    request = requestDaemonControl,
    isAlive = processIsAlive,
    readHolder = readRepoDaemonHolder,
    timeoutMs = 10_000,
  } = {},
) {
  const realRoot = await realpath(root).catch(() => resolve(root));
  const repoRoots = [...new Set([resolve(root), realRoot])];
  const targets = [];
  // 先确认全部占用者都是本仓库的非独立模式 daemon，再开始停止，避免误停无辜进程。
  for (const pidText of pids) {
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 1) return { released: false };
    if (!isAlive(pid)) continue;
    let parsed;
    try {
      parsed = await readHolder(pid, repoRoots, { run });
    } catch {
      if (!isAlive(pid)) continue;
      return { released: false };
    }
    if (!parsed) return { released: false };
    let info;
    try {
      info = await lstat(parsed.socketPath);
    } catch {
      return { released: false };
    }
    if (!info.isSocket()) return { released: false };
    let status;
    try {
      status = await request(parsed.socketPath, 'status', {}, 3_000);
    } catch {
      return { released: false };
    }
    if (status?.mode === 'standalone') {
      return {
        released: false,
        error: nativeInUseError(
          pids,
          `当前仓库的 native 正被独立模式 WeqBot daemon（PID ${pid}）使用，未自动停止以免断开在线会话`,
        ),
      };
    }
    targets.push({ pid, ...parsed });
  }
  if (!targets.length) return { released: true };
  log(
    `正在停止占用旧 native 的有头模式 WeqBot daemon（PID ${targets.map((item) => item.pid).join(', ')}）以更新本地构建`,
    'info',
    'native',
  );
  for (const target of targets) {
    try {
      await request(
        target.socketPath,
        'shutdown',
        { reason: 'native-update', unlessMode: 'standalone' },
        timeoutMs,
      );
    } catch (error) {
      if (error?.code === 'ALREADY_ONLINE') {
        return {
          released: false,
          error: nativeInUseError(
            pids,
            `当前仓库的 native 正被独立模式 WeqBot daemon（PID ${target.pid}）使用，未自动停止以免断开在线会话`,
          ),
        };
      }
      return { released: false, error };
    }
    const deadline = Date.now() + timeoutMs;
    while (isAlive(target.pid) || (await exists(target.socketPath))) {
      if (Date.now() >= deadline) {
        return {
          released: false,
          error: nativeInUseError(
            pids,
            `等待占用 native 的 WeqBot daemon（PID ${target.pid}）退出超时`,
          ),
        };
      }
      await pause(25);
    }
  }
  return { released: true };
}

async function ensureNativeUnusedForUpdate(root, options) {
  const { unused, releaseDaemons } = options;
  try {
    await unused(root, options);
  } catch (error) {
    if (
      error?.code !== 'NATIVE_IN_USE' ||
      !Array.isArray(error.pids) ||
      !error.pids.length ||
      (process.platform !== 'darwin' && process.platform !== 'linux')
    )
      throw error;
    const outcome = await releaseDaemons(root, error.pids, options);
    if (!outcome.released) throw outcome.error ?? error;
    await unused(root, options);
  }
}

export async function installNativeBundle({
  bundle,
  root,
  marker,
  platform = nativePlatform(),
  verify = verifyNativeBundle,
  unused = assertNativeUnused,
  replace = rename,
  local = false,
  withDress = true,
}) {
  const native = join(root, 'native');
  await mkdir(native, { recursive: true });
  const staging = await mkdtemp(join(native, '.dev-install-'));
  const changed = [];
  let retained = false;
  try {
    const paths = nativeFiles(platform, { withDress });
    const helper = `${platform.directory}/${platform.helper}`;
    if (await exists(join(bundle, helper))) paths.push(helper);
    await verify(bundle, root, { local, platform });
    const files = [];
    for (const path of paths) {
      const dest = join(staging, path);
      await mkdir(dirname(dest), { recursive: true });
      await copy(join(bundle, path), dest);
      files.push({ path, sha256: await hashFile(dest) });
    }
    const next = {
      ...marker,
      // 旧 marker 的 Windows 反斜杠条目也要被本次写入覆盖，否则会留下重复记录。
      files: [
        ...(marker.files ?? []).filter((entry) => !paths.includes(markerPath(entry.path ?? ''))),
        ...files,
      ],
    };
    await writeJson(join(staging, '.installed.json'), next);
    await unused(root, { platform });
    for (const [index, path] of [...paths, 'native/.installed.json'].entries()) {
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true });
      const backup = join(staging, `previous-${index}`);
      const existed = await exists(destination);
      if (existed) await copy(destination, backup);
      await replace(
        path === 'native/.installed.json' ? join(staging, '.installed.json') : join(staging, path),
        destination,
      );
      changed.push({ destination, backup, existed });
    }
    return next;
  } catch (error) {
    const errors = [error];
    for (const { destination, backup, existed } of changed.reverse()) {
      try {
        if (existed) await rename(backup, destination);
        else await rm(destination);
      } catch (restoreError) {
        errors.push(restoreError);
        retained = true;
      }
    }
    if (retained) throw new AggregateError(errors, `安装恢复未完成，恢复文件保留在 ${staging}`);
    throw error;
  } finally {
    if (!retained) await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareNative(
  root,
  config,
  {
    env = process.env,
    run = runCommand,
    log = startupLog,
    verify = verifyNativeBundle,
    install = installNativeBundle,
    unused = assertNativeUnused,
    releaseDaemons = releaseAttachedDaemons,
    platform = nativePlatform(),
  } = {},
) {
  const marker = await readCache(join(root, 'native/.installed.json'));
  const options = { env, run, log, platform, unused, releaseDaemons };
  if (config.mode === 'local') {
    const source = config.source;
    try {
      if (!(await exists(join(source, 'Cargo.toml'))))
        throw new Error(`找不到 native 源码：${source}`);
      const sourceFingerprint = await nativeSourceFingerprint(source, options);
      const buildHelper = await exists(join(source, 'authorization-helper/Cargo.toml'));
      const helperPath = `${platform.directory}/${platform.helper}`;
      const helperDigest = marker?.files?.find((f) => markerPath(f.path) === helperPath)?.sha256;
      if (
        marker?.localBuild?.sourceFingerprint === sourceFingerprint &&
        marker.localBuild.platform === platform.key &&
        marker.localBuild.profile === devProfile &&
        (!buildHelper ||
          (marker.localBuild.developmentHelper === true &&
            (await exists(join(root, helperPath))) &&
            helperDigest === (await hashFile(join(root, helperPath))))) &&
        (await bundleMatches(root, marker, platform))
      ) {
        await verify(root, root, { ...options, local: true });
        log('本地 native 与源码一致，复用现有构建', 'debug', 'native');
        return;
      }
      await ensureNativeUnusedForUpdate(root, options);
      const buildEnv = {
        ...env,
        NT_HELPER_PACK_DRESS: '0',
        CARGO_TERM_COLOR: 'never',
      };
      delete buildEnv.BUILD_TIMESTAMP;
      delete buildEnv.CARGO_BUILD_TARGET;
      const metadata = JSON.parse(
        await run('cargo', ['metadata', '--no-deps', '--format-version', '1', '--locked'], {
          cwd: source,
          env: buildEnv,
          capture: true,
        }),
      );
      const target = metadata.target_directory;
      await mkdir(target, { recursive: true });
      const lock = join(target, '.weq-dev-build-lock');
      // 同一 native 源码的装扮缓存和编译目录跨 WeQ checkout 共用。
      const release = await acquireProcessLock(lock);
      let staging;
      try {
        const commit = (
          await run('git', ['rev-parse', 'HEAD'], { cwd: source, capture: true })
        ).trim();
        const dress = await prepareDress(source, target, commit, config.jobs, {
          run,
          env: buildEnv,
          log,
        });
        buildEnv.DRESS_KEY_SEED = dress.seed;
        const started = performance.now();
        log(`正在构建本地 native（${commit.slice(0, 7)}，${devProfile}）`, 'info', 'native');
        await run(
          'cargo',
          [
            'build',
            '--profile',
            devProfile,
            '--config',
            devProfileConfig,
            '--locked',
            '--lib',
            '--target',
            platform.target,
            '-j',
            String(config.jobs),
          ],
          { cwd: source, env: buildEnv, log, scope: 'native' },
        );
        if (buildHelper) {
          await run(
            'cargo',
            [
              'build',
              '--profile',
              devProfile,
              '--config',
              devProfileConfig,
              '--locked',
              '-p',
              'weq-authorization-helper',
              '--target',
              platform.target,
              '-j',
              String(config.jobs),
            ],
            { cwd: source, env: buildEnv, log, scope: 'native' },
          );
        }
        if (sourceFingerprint !== (await nativeSourceFingerprint(source, options)))
          throw new Error('编译期间 native 输入发生变化，未安装，请重试');
        staging = await mkdtemp(join(target, '.weq-dev-native-'));
        for (const path of nativeFiles(platform))
          await mkdir(dirname(join(staging, path)), { recursive: true });
        await copy(
          join(target, platform.target, devProfile, platform.library),
          join(staging, platform.directory, 'nt_helper.node'),
        );
        if (buildHelper) {
          const executable = join(target, platform.target, devProfile, platform.helper);
          const info = JSON.parse(
            await run(executable, ['build-info'], { cwd: source, capture: true }),
          );
          if (
            info.channel !== 'development' ||
            info.isDev !== true ||
            info.target !== platform.target
          )
            throw new Error('开发权限助手未使用隔离通道');
          await copy(executable, join(staging, helperPath));
        }
        for (const kind of kinds)
          await copy(
            join(dress.directory, `${kind}.dat`),
            join(staging, `resources/dress/${kind}.dat`),
          );
        const localBuild = {
          source,
          sourceFingerprint,
          commit,
          platform: platform.key,
          profile: devProfile,
          pairedDress: true,
          developmentHelper: buildHelper,
          dressFingerprint: dress.fingerprint,
          dressSeed: dress.seed,
          isDev: true,
          installedAt: new Date().toISOString(),
        };
        const { releaseProof: _staleReleaseProof, ...baseMarker } = marker ?? {};
        await install({
          bundle: staging,
          root,
          marker: { ...baseMarker, localBuild },
          platform,
          local: true,
          verify: (bundle, root, flags) => verify(bundle, root, { ...options, ...flags }),
          unused,
        });
        const elapsed = performance.now() - started;
        log('本地 native 构建并安装完成', 'info', 'native', {
          fields: [['耗时', formatDuration(elapsed), durationTone(elapsed)]],
        });
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true });
        await release();
      }
    } catch (error) {
      // 安装恢复未完成时保留恢复文件与错误，不尝试继续启动。
      if (error instanceof AggregateError || [130, 143].includes(error.exitCode)) throw error;
      const local = Boolean(marker?.localBuild);
      try {
        if (
          (!local && manifestValidity(marker).expired) ||
          !(await bundleMatches(root, marker, platform, { withDress: local }))
        )
          throw new Error('没有完整且有效的已安装构建');
        await verify(root, root, { ...options, local });
      } catch (fallbackError) {
        if ([130, 143].includes(fallbackError.exitCode)) throw fallbackError;
        log(`现有 native 无法复用：${fallbackError.message}`, 'warn', 'native');
        throw error;
      }
      log(
        `本地 native 更新失败：${error.message}；复用现有构建继续启动（未包含本次源码改动）`,
        'warn',
        'native',
      );
      return { fallback: true };
    }
    return;
  }

  const pin = await readJson(join(root, 'native/pinned.json'), null);
  const tag = env.NT_HELPER_VERSION ?? pin?.tag;
  if (typeof tag !== 'string' || !tag.trim() || tag === 'latest')
    throw new Error(
      'release 模式需要 native/pinned.json 或 NT_HELPER_VERSION 指定明确版本，不自动选择 latest',
    );
  const origin = {
    repository: env.NT_HELPER_RELEASE_REPO ?? 'DevvveQ/nt_helper_release',
    baseUrl: env.NT_HELPER_RELEASE_BASE_URL ?? '',
  };
  const sameOrigin = marker?.devSource
    ? JSON.stringify(marker.devSource) === JSON.stringify(origin)
    : (origin.repository === 'DevvveQ/nt_helper_release' ||
        origin.repository === 'weq-devs/nt_helper_release') &&
      origin.baseUrl === '';
  if (
    !marker?.localBuild &&
    marker?.tag === tag &&
    sameOrigin &&
    (await bundleMatches(root, marker, platform, { withDress: false }))
  ) {
    if (manifestValidity(marker).expired)
      throw new Error(
        `native ${tag} 已过期，请验证并升级项目版本锚；重新下载同一版本不会延长有效期`,
      );
    await verify(root, root, { ...options, local: false });
    log(`发布版 native 已就绪（${tag}）`, 'debug', 'native');
    return;
  }
  await ensureNativeUnusedForUpdate(root, options);
  await mkdir(join(root, 'native'), { recursive: true });
  const staging = await mkdtemp(join(root, 'native/.dev-fetch-'));
  try {
    log(`正在获取发布版 native（${origin.repository}@${tag}）`, 'info', 'native');
    await run(
      process.execPath,
      [
        join(root, 'scripts/fetch-native.mjs'),
        '--root',
        staging,
        '--version',
        tag,
        '--no-dress',
        '--verify',
      ],
      { cwd: root, env, log, scope: 'native' },
    );
    const downloaded = await readJson(join(staging, 'native/.installed.json'));
    if (
      !downloaded ||
      downloaded.tag !== tag ||
      !(await bundleMatches(staging, downloaded, platform, { withDress: false }))
    )
      throw new Error('下载后的 native 来源或文件清单不完整');
    await install({
      bundle: staging,
      root,
      marker: { ...downloaded, devSource: origin },
      platform,
      withDress: false,
      verify: (bundle, root, flags) => verify(bundle, root, { ...options, ...flags }),
      unused,
    });
    log(`发布版 native 已验证并安装（${tag}）`, 'info', 'native');
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
