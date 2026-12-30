#!/usr/bin/env node
/**
 * 在 `qq-version-watch` 的 compat 验证后提取 QQ 签名命令表，附加到本轮 compat 报告。
 *
 * 固定 compat checker 角色只允许 `checkSigner`（nt_helper 明确拒绝 compat 调用
 * `scanSignList`），所以这里作为独立步骤运行：先按 `native/pinned.json` 与发布
 * 清单签名校验 pinned native，再在隔离目录/清空环境的子进程里以普通 Node 身份调用
 * 只读 `scanSignList`。扫描不执行 wrapper、不计算签名。
 *
 * 环境变量：
 *   TARGET        五端 target（win32-x64 / linux-x64 / ...）
 *   PLATFORM      可选；仅用于校验与 TARGET 的映射一致
 *   WRAPPER_PATH  已解包出的 wrapper.node
 *   NATIVE_DIR    含 nt_helper-<target>.node、manifest.json、manifest.json.sig 的目录
 *   PIN_FILE      native 版本锚，默认 native/pinned.json
 *   OUTPUT_PATH   compat 报告 result.json（原地附加 signList 字段）
 *   WORK_ROOT     隔离运行目录的父目录，默认 RUNNER_TEMP 或系统临时目录
 *
 * 提取成功时追加：
 *   signList: { ok: true, schemaVersion, target, wrapperSha256, mode2, mode3,
 *               scannerVersion, selfCheck, elapsedMs }
 * 提取失败时追加 `{ ok: false, target, wrapperSha256, error }` 并以非零退出。
 */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import releaseRoot from '../packages/native/src/release-root.json' with { type: 'json' };
import {
  COMPAT_TARGETS,
  NATIVE_PIN_FILE,
  isSha256Hex,
  platformForTarget,
  sanitizeText,
  targetForPlatform,
} from './compat-contract.mjs';
import { validateNativePin, verifyNativeBundle } from './compat-checker.mjs';
import { createControlledRunDir } from './run-compat-check.mjs';

const SCAN_TIMEOUT_MS = 120_000;
const ERROR_LIMIT = 200;

function hasControlChar(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function validateCommandArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`);
  const seen = new Set();
  let previous;
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.length === 0 || item.trim() !== item) {
      throw new Error(`${label}[${index}] 不是有效命令`);
    }
    if (hasControlChar(item)) throw new Error(`${label}[${index}] 含控制字符`);
    const bytes = Buffer.from(item, 'utf8');
    if (previous) {
      const order = previous.compare(bytes);
      if (order === 0) throw new Error(`${label} 有重复命令`);
      if (order > 0) throw new Error(`${label} 未按 UTF-8 字节升序`);
    }
    if (seen.has(item)) throw new Error(`${label} 有重复命令`);
    seen.add(item);
    previous = bytes;
  }
  return value;
}

/** 严格校验 `scanSignList` 返回值，拒绝缺字段、自检失败、未排序或与 wrapper 不符的结果。 */
export function validateSignScanResult(
  raw,
  { target, wrapperSha256, declaredScannerVersion } = {},
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('扫描结果不是对象');
  }
  if (raw.schemaVersion !== 1) throw new Error(`扫描结果 schemaVersion=${raw.schemaVersion}`);
  if (typeof raw.target !== 'string' || !COMPAT_TARGETS[raw.target]) {
    throw new Error(`扫描结果 target 无效：${raw.target}`);
  }
  if (target !== undefined && raw.target !== target) {
    throw new Error(`扫描结果 target ${raw.target} 与请求 ${target} 不一致`);
  }
  if (raw.selfCheck !== true) throw new Error('扫描结果 selfCheck 不是 true');
  if (typeof raw.scannerVersion !== 'string' || raw.scannerVersion.trim() === '') {
    throw new Error('扫描结果缺少 scannerVersion');
  }
  if (
    typeof declaredScannerVersion === 'string' &&
    declaredScannerVersion.trim() !== '' &&
    declaredScannerVersion !== raw.scannerVersion
  ) {
    throw new Error(
      `扫描结果 scannerVersion ${raw.scannerVersion} 与 native 声明 ${declaredScannerVersion} 不一致`,
    );
  }
  if (typeof raw.elapsedMs !== 'number' || !Number.isFinite(raw.elapsedMs) || raw.elapsedMs < 0) {
    throw new Error('扫描结果 elapsedMs 无效');
  }
  if (!isSha256Hex(raw.wrapperSha256)) throw new Error('扫描结果 wrapperSha256 无效');
  const normalizedHash = raw.wrapperSha256.toLowerCase();
  if (
    typeof wrapperSha256 === 'string' &&
    wrapperSha256 !== '' &&
    normalizedHash !== wrapperSha256.toLowerCase()
  ) {
    throw new Error('扫描结果 wrapperSha256 与 compat 报告不一致');
  }
  const mode2 = validateCommandArray(raw.mode2, 'mode2');
  const mode3 = validateCommandArray(raw.mode3, 'mode3');
  if (raw.target.startsWith('linux-') && mode2.length > 0) {
    throw new Error(`${raw.target} 的 mode2 必须为空`);
  }
  if (mode2.length + mode3.length === 0) throw new Error('扫描结果为空表');
  const seen = new Set(mode2);
  for (const command of mode3) {
    if (seen.has(command)) throw new Error(`mode2 与 mode3 冲突：${command}`);
  }
  return {
    schemaVersion: 1,
    target: raw.target,
    wrapperSha256: normalizedHash,
    mode2: [...mode2],
    mode3: [...mode3],
    scannerVersion: raw.scannerVersion,
    selfCheck: true,
    elapsedMs: raw.elapsedMs,
  };
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function cleanScanEnv(baseEnv, isolatedRoot) {
  const keep = new Set([
    'PATH',
    'LANG',
    'LC_ALL',
    'TZ',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'OS',
  ]);
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && keep.has(key)) env[key] = value;
  }
  const home = join(isolatedRoot, 'home');
  const temp = join(isolatedRoot, 'tmp');
  const logs = join(isolatedRoot, 'logs');
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  mkdirSync(logs, { recursive: true });
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    WEQ_LOG_DIR: logs,
  };
}

function runIsolatedScan({ nativePath, wrapperPath, target, workRoot, baseEnv = process.env }) {
  const workerScript = join(
    dirname(fileURLToPath(import.meta.url)),
    'scan-qq-sign-list-worker.mjs',
  );
  const runDir = createControlledRunDir(workRoot);
  try {
    const nativeCopy = join(runDir, nativePath.split(/[\\/]/).pop());
    copyFileSync(nativePath, nativeCopy);
    const outputPath = join(runDir, 'scan-output.json');
    const child = spawnSync(
      process.execPath,
      [workerScript, nativeCopy, wrapperPath, target, outputPath],
      {
        cwd: runDir,
        env: cleanScanEnv(baseEnv, runDir),
        encoding: 'utf8',
        timeout: SCAN_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (child.error) {
      if (child.error.code === 'ETIMEDOUT') throw new Error('签名列表扫描超时');
      throw new Error(`签名列表扫描无法启动：${child.error.message}`);
    }
    if (child.signal || child.status === null) {
      throw new Error(
        child.signal ? `签名列表扫描被信号 ${child.signal} 终止` : '签名列表扫描异常退出',
      );
    }
    if (!existsSync(outputPath)) {
      const detail = (child.stderr || child.stdout || '').trim();
      throw new Error(`签名列表扫描失败（exit=${child.status}）${detail ? `：${detail}` : ''}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch {
      throw new Error('签名列表扫描输出不是有效 JSON');
    }
    return {
      result: parsed.result,
      declaredScannerVersion: parsed.scannerVersion,
    };
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

function resolveTarget(env) {
  let target = env.TARGET?.trim() || '';
  if (!target) {
    if (!env.PLATFORM) throw new Error('缺少 TARGET 或 PLATFORM');
    target = targetForPlatform(env.PLATFORM);
  }
  if (!COMPAT_TARGETS[target]) throw new Error(`未知目标 ${target}`);
  if (env.PLATFORM && env.PLATFORM !== platformForTarget(target)) {
    throw new Error(`平台 ${env.PLATFORM} 与目标 ${target} 不一致`);
  }
  return target;
}

function failureText(error, paths) {
  return sanitizeText(error instanceof Error ? error.message : String(error), {
    paths,
    limit: ERROR_LIMIT,
  });
}

export function main(env = process.env) {
  const outputPath = resolve(env.OUTPUT_PATH || join(tmpdir(), 'qq', 'result.json'));
  const wrapperPath = env.WRAPPER_PATH ? resolve(env.WRAPPER_PATH) : '';
  const nativeDir = env.NATIVE_DIR ? resolve(env.NATIVE_DIR) : '';
  const pinPath = resolve(env.PIN_FILE || NATIVE_PIN_FILE);
  const workRoot = resolve(env.WORK_ROOT || env.RUNNER_TEMP || tmpdir());
  const paths = [wrapperPath, nativeDir, pinPath, workRoot, outputPath]
    .filter(Boolean)
    .map((value) => resolve(value));

  let report;
  try {
    report = JSON.parse(readFileSync(outputPath, 'utf8'));
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      throw new Error('compat 报告不是 JSON 对象');
    }
  } catch (error) {
    console.error(`[sign-list] 读取 compat 报告失败：${failureText(error, paths)}`);
    process.exitCode = 1;
    return;
  }

  let target = env.TARGET?.trim() || '';
  try {
    target = resolveTarget(env);
    if (!wrapperPath) throw new Error('缺少 WRAPPER_PATH');
    if (!nativeDir) throw new Error('缺少 NATIVE_DIR');
    const spec = COMPAT_TARGETS[target];
    const pin = JSON.parse(readFileSync(pinPath, 'utf8'));
    validateNativePin(pin, target);
    const nativePath = join(nativeDir, spec.nativeAsset);
    verifyNativeBundle({
      nativePath,
      manifestPath: join(nativeDir, 'manifest.json'),
      manifestSigPath: join(nativeDir, 'manifest.json.sig'),
      target,
      pin,
      publicKey: releaseRoot.compressedP256,
    });
    const scanned = runIsolatedScan({ nativePath, wrapperPath, target, workRoot, baseEnv: env });
    const validated = validateSignScanResult(scanned.result, {
      target,
      wrapperSha256: report.wrapperSha256,
      declaredScannerVersion: scanned.declaredScannerVersion,
    });
    report.signList = { ok: true, ...validated };
    writeJsonAtomic(outputPath, report);
    console.log(
      `[sign-list] ${target} mode2=${validated.mode2.length} mode3=${validated.mode3.length}` +
        ` scanner=${validated.scannerVersion} elapsed=${validated.elapsedMs}ms`,
    );
  } catch (error) {
    const message = failureText(error, paths);
    report.signList = {
      ok: false,
      target: target && COMPAT_TARGETS[target] ? target : null,
      wrapperSha256: typeof report.wrapperSha256 === 'string' ? report.wrapperSha256 : null,
      error: message,
    };
    try {
      writeJsonAtomic(outputPath, report);
    } catch {
      // 报告不可写时仍以非零退出，让 compat job 标红。
    }
    console.error(`[sign-list] 提取失败：${message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
