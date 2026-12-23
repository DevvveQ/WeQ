import { execFile } from 'node:child_process';
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import type { VideoCoverExtractor } from '@weq/service';

const MAX_COVER_EDGE = 640;
const EXTRACT_TIMEOUT_MS = 10_000;
const MAX_FFMPEG_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_QLMANAGE_COPY_BYTES = 64 * 1024 * 1024;
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export interface HostVideoCoverDeps {
  platform?: NodeJS.Platform;
  execBuffer?: (
    cmd: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; windowsHide?: boolean },
  ) => Promise<Uint8Array>;
  convertPngToJpeg?: (png: Uint8Array) => Promise<Uint8Array>;
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function recognizedVideoExt(pathOrName: string | undefined): string | null {
  if (!pathOrName) return null;
  const ext = extname(pathOrName).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext) ? ext : null;
}

function defaultExecBuffer(
  cmd: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide?: boolean },
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], { ...options, encoding: 'buffer' }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(new Uint8Array(stdout));
    });
  });
}

async function defaultConvertPngToJpeg(png: Uint8Array): Promise<Uint8Array> {
  const { default: sharp } = await import('sharp');
  const output = await sharp(png)
    .flatten({ background: '#000000' })
    .resize({
      width: MAX_COVER_EDGE,
      height: MAX_COVER_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 80 })
    .toBuffer();
  return new Uint8Array(output);
}

async function extractWithFfmpeg(
  inputPath: string,
  platform: NodeJS.Platform,
  execBuffer: NonNullable<HostVideoCoverDeps['execBuffer']>,
): Promise<Uint8Array | null> {
  // 从 Finder / Dock 启动的桌面端可能不含 Homebrew PATH。
  const candidates =
    platform === 'darwin'
      ? ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
      : ['ffmpeg'];
  const args = [
    '-nostdin',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-frames:v',
    '1',
    '-vf',
    `scale='min(${MAX_COVER_EDGE},iw)':'min(${MAX_COVER_EDGE},ih)':force_original_aspect_ratio=decrease`,
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    '-q:v',
    '4',
    '-',
  ];
  for (const cmd of candidates) {
    try {
      const output = await execBuffer(cmd, args, {
        timeout: EXTRACT_TIMEOUT_MS,
        maxBuffer: MAX_FFMPEG_OUTPUT_BYTES,
        windowsHide: true,
      });
      if (isJpeg(output)) return output;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
  }
  return null;
}

async function prepareQlInput(
  inputPath: string,
  fileSize: number,
  ext: string,
  tmpDir: string,
): Promise<string | null> {
  const realPath = await realpath(inputPath).catch(() => inputPath);
  if (recognizedVideoExt(realPath)) return realPath;
  // qlmanage 遇到无扩展名文件或指向无扩展名文件的软链会挂死；解析真实目标后优先硬链补扩展名。
  const target = join(tmpDir, `input${ext}`);
  try {
    await link(realPath, target);
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV' || fileSize > MAX_QLMANAGE_COPY_BYTES) {
      return null;
    }
    await copyFile(realPath, target);
    return target;
  }
}

async function extractWithQlmanage(
  inputPath: string,
  fileSize: number,
  ext: string,
  tmpDir: string,
  execBuffer: NonNullable<HostVideoCoverDeps['execBuffer']>,
  convertPngToJpeg: NonNullable<HostVideoCoverDeps['convertPngToJpeg']>,
): Promise<Uint8Array | null> {
  const qlInput = await prepareQlInput(inputPath, fileSize, ext, tmpDir);
  if (!qlInput) return null;
  const outDir = join(tmpDir, 'ql');
  await mkdir(outDir, { mode: 0o700 });
  try {
    await execBuffer(
      '/usr/bin/qlmanage',
      ['-t', '-s', String(MAX_COVER_EDGE), '-o', outDir, qlInput],
      {
        timeout: EXTRACT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
  } catch {
    return null;
  }
  const expected = join(outDir, `${basename(qlInput)}.png`);
  let png: Uint8Array | null = null;
  try {
    png = new Uint8Array(await readFile(expected));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    // 兼容 macOS 对中文文件名做 NFC/NFD 归一化。
    const entries = await readdir(outDir).catch(() => []);
    const fallback = entries.find((name) => name.toLowerCase().endsWith('.png'));
    if (!fallback) return null;
    png = new Uint8Array(await readFile(join(outDir, fallback)));
  }
  if (!isPng(png)) return null;
  try {
    const jpeg = await convertPngToJpeg(png);
    return isJpeg(jpeg) ? jpeg : png;
  } catch {
    return png;
  }
}

/**
 * 宿主端兜底提取视频首帧：优先走跨平台 ffmpeg（无扩展名可用且更快），
 * 在 macOS 缺少 ffmpeg 或解码失败时回退到系统自带的 qlmanage + sharp。
 */
export async function extractHostVideoCover(
  input: Parameters<VideoCoverExtractor>[0],
  deps: HostVideoCoverDeps = {},
): Promise<Uint8Array | null> {
  const platform = deps.platform ?? process.platform;
  const execBuffer = deps.execBuffer ?? defaultExecBuffer;
  const convertPngToJpeg = deps.convertPngToJpeg ?? defaultConvertPngToJpeg;
  const { source, fileName } = input;
  const tmpDir = await mkdtemp(join(tmpdir(), 'weq-video-cover-'));
  try {
    let inputPath: string;
    let fileSize: number;
    const ext =
      recognizedVideoExt(fileName) ??
      recognizedVideoExt(typeof source === 'string' ? source : undefined) ??
      '.mp4';
    if (typeof source === 'string') {
      const trimmed = source.trim();
      if (!trimmed || /^https?:\/\//i.test(trimmed)) return null;
      const info = await stat(trimmed).catch(() => null);
      if (!info?.isFile() || info.size <= 0) return null;
      inputPath = trimmed;
      fileSize = info.size;
    } else if (source instanceof Uint8Array && source.byteLength > 0) {
      inputPath = join(tmpDir, `input${ext}`);
      await writeFile(inputPath, source, { mode: 0o600 });
      fileSize = source.byteLength;
    } else {
      return null;
    }

    const fromFfmpeg = await extractWithFfmpeg(inputPath, platform, execBuffer);
    if (fromFfmpeg) return fromFfmpeg;
    if (platform === 'darwin') {
      return await extractWithQlmanage(
        inputPath,
        fileSize,
        ext,
        tmpDir,
        execBuffer,
        convertPngToJpeg,
      );
    }
    return null;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
