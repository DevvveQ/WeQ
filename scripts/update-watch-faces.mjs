// 从手表 QQ APK（如 qq-watch-9.0.7.apk / qq-watch-9.0.1.apk）提取缺失系统表情的编号、名称与静态 PNG。
// 仅保留 emoji_config.json、supplement.json 与 classicPanelFaces 均未覆盖的已核验条目，
// 写入 resources/emoji/watch_faces.json，并为缺失静态图的条目补齐 resources/emoji/classic/<id>.png。
// 用法：pnpm exec node scripts/update-watch-faces.mjs /path/to/qq-watch-9.0.7.apk [qq-watch-9.0.1.apk ...] [--overwrite-pngs]
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const args = process.argv.slice(2);
const overwritePngs = args.includes('--overwrite-pngs');
const apkPaths = args.filter((arg) => !arg.startsWith('--'));
if (!apkPaths.length) {
  throw new Error(
    '请提供至少一个手表 QQ APK 路径，例如：pnpm exec node scripts/update-watch-faces.mjs /path/to/qq-watch-9.0.7.apk',
  );
}

const repoRoot = new URL('..', import.meta.url);
const targetJson = new URL('../resources/emoji/watch_faces.json', import.meta.url);
const classicDir = new URL('../resources/emoji/classic/', import.meta.url);
const emojiConfigPath = new URL('../resources/emoji/emoji_config.json', import.meta.url);
const supplementPath = new URL('../resources/emoji/supplement.json', import.meta.url);
const panelCatalogPath = new URL(
  '../packages/service/src/account/emoji_panel_catalog.ts',
  import.meta.url,
);

/**
 * 手表 QQ `EmotcationConstants.localToServer` 中标记为 `-1` 的 7 个已下架经典槽位：
 * 其 `EmoJIConstant.SYS_EMOTICON_SYMBOL` 与 `f_static_<localId>.png` 仍随包保留，
 * 且静态图已与 QQ 服务端 QSid（186/189/191/195/196/209/213）逐项比对核验一致。
 */
const RETIRED_LOCAL_TO_SERVER = new Map([
  [144, { id: 195, expectedDesc: '/啊' }],
  [145, { id: 196, expectedDesc: '/惶恐' }],
  [158, { id: 209, expectedDesc: '/脸红' }],
  [162, { id: 213, expectedDesc: '/哇哦' }],
  [178, { id: 186, expectedDesc: '/栗子' }],
  [181, { id: 189, expectedDesc: '/马赛克' }],
  [183, { id: 191, expectedDesc: '/肥皂' }],
]);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOCAL_TO_SERVER_PREFIX = Buffer.from(new Int32Array([13, 12, 27, 20, 39, 38, 97, 46]).buffer);

/** 解析标准 ZIP 中央目录，按需读取指定条目。 */
function openZip(buf) {
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('无效的 APK/ZIP 文件（未找到 EOCD）');
  const totalEntries = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < totalEntries; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('无效的 ZIP 中央目录项');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.set(name, { method, compSize, localOff });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      const { method, compSize, localOff } = entry;
      if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`无效的本地文件头：${name}`);
      const nLen = buf.readUInt16LE(localOff + 26);
      const eLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + nLen + eLen;
      const raw = buf.subarray(start, start + compSize);
      if (method === 0) return Buffer.from(raw);
      if (method === 8) return inflateRawSync(raw);
      throw new Error(`不支持的 ZIP 压缩方式 ${method}：${name}`);
    },
  };
}

/** 读取 Android resources.arsc 中所有 drawable `f_static_<localId>` 对应的 APK 文件路径。 */
function parseArscStaticFaces(arsc) {
  function parseStringPool(off) {
    const ctype = arsc.readUInt16LE(off);
    const hsize = arsc.readUInt16LE(off + 2);
    const size = arsc.readUInt32LE(off + 4);
    if (ctype !== 0x0001) throw new Error(`意外的字符串池类型 0x${ctype.toString(16)}`);
    const strCount = arsc.readUInt32LE(off + 8);
    const flags = arsc.readUInt32LE(off + 16);
    const strStart = arsc.readUInt32LE(off + 20);
    const utf8 = Boolean(flags & 0x100);
    const base = off + strStart;
    const out = new Array(strCount);
    for (let i = 0; i < strCount; i += 1) {
      let p = base + arsc.readUInt32LE(off + hsize + i * 4);
      if (utf8) {
        const u16 = arsc[p++];
        if (u16 & 0x80) p += 1;
        let len = arsc[p++];
        if (len & 0x80) len = ((len & 0x7f) << 8) | arsc[p++];
        out[i] = arsc.subarray(p, p + len).toString('utf8');
      } else {
        let len = arsc.readUInt16LE(p);
        p += 2;
        if (len & 0x8000) {
          len = ((len & 0x7fff) << 16) | arsc.readUInt16LE(p);
          p += 2;
        }
        out[i] = arsc.subarray(p, p + len * 2).toString('utf16le');
      }
    }
    return { strings: out, next: off + size };
  }

  const totalSize = arsc.readUInt32LE(4);
  const headerSize = arsc.readUInt16LE(2);
  const { strings: globalPool, next: pkgStart } = parseStringPool(headerSize);
  const fStaticByLocalId = new Map();
  let pos = pkgStart;
  while (pos < totalSize) {
    const ctype = arsc.readUInt16LE(pos);
    const chs = arsc.readUInt16LE(pos + 2);
    const csize = arsc.readUInt32LE(pos + 4);
    if (ctype === 0x0200) {
      const typeStrOff = arsc.readUInt32LE(pos + 268);
      const keyStrOff = arsc.readUInt32LE(pos + 276);
      const typePool = parseStringPool(pos + typeStrOff).strings;
      const keyPool = parseStringPool(pos + keyStrOff).strings;
      let p2 = pos + chs;
      while (p2 < pos + csize) {
        const ct2 = arsc.readUInt16LE(p2);
        const chs2 = arsc.readUInt16LE(p2 + 2);
        const cs2 = arsc.readUInt32LE(p2 + 4);
        if (ct2 === 0x0201) {
          const tid = arsc[p2 + 8];
          const flags2 = arsc[p2 + 9];
          const entryCount = arsc.readUInt32LE(p2 + 12);
          const entriesStart = arsc.readUInt32LE(p2 + 16);
          const typeName = typePool[tid - 1];
          if (typeName === 'drawable') {
            const offBase = p2 + chs2;
            const entBase = p2 + entriesStart;
            const sparse = Boolean(flags2 & 1);
            const offset16 = Boolean(flags2 & 2);
            for (let i = 0; i < entryCount; i += 1) {
              let eoff;
              if (sparse) {
                eoff = arsc.readUInt16LE(offBase + i * 4 + 2) * 4;
              } else if (offset16) {
                const raw = arsc.readUInt16LE(offBase + i * 2);
                if (raw === 0xffff) continue;
                eoff = raw * 4;
              } else {
                const raw = arsc.readUInt32LE(offBase + i * 4);
                if (raw === 0xffffffff) continue;
                eoff = raw;
              }
              const ep = entBase + eoff;
              const esz = arsc.readUInt16LE(ep);
              const efl = arsc.readUInt16LE(ep + 2);
              let keyName;
              let val;
              if (efl & 8) {
                const kidx = arsc.readUInt16LE(ep);
                const dtype = (efl >> 8) & 0xff;
                const dval = arsc.readUInt32LE(ep + 4);
                keyName = keyPool[kidx];
                val = dtype === 3 ? globalPool[dval] : undefined;
              } else if (!(efl & 1)) {
                const kidx = arsc.readUInt32LE(ep + 4);
                const vtype = arsc[ep + esz + 3];
                const vdata = arsc.readUInt32LE(ep + esz + 4);
                keyName = keyPool[kidx];
                val = vtype === 3 ? globalPool[vdata] : undefined;
              }
              const match = keyName?.match(/^f_static_(\d+)$/);
              if (match && val && !fStaticByLocalId.has(Number(match[1]))) {
                fStaticByLocalId.set(Number(match[1]), val);
              }
            }
          }
        }
        p2 += cs2;
      }
    }
    pos += csize;
  }
  return fStaticByLocalId;
}

/** 从 DEX 中提取 EmotcationConstants.localToServer 与 EmoJIConstant.SYS_EMOTICON_SYMBOL。 */
function extractDexTables(dex) {
  const strCount = dex.readUInt32LE(0x38);
  const strOff = dex.readUInt32LE(0x3c);
  const strings = new Array(strCount);
  let ciyaIdx = -1;
  let tiaopiIdx = -1;
  for (let i = 0; i < strCount; i += 1) {
    let p = dex.readUInt32LE(strOff + i * 4);
    while (dex[p] & 0x80) p += 1;
    p += 1;
    let end = p;
    while (end < dex.length && dex[end] !== 0) end += 1;
    const str = dex.subarray(p, end).toString('utf8');
    strings[i] = str;
    if (str === '/呲牙') ciyaIdx = i;
    else if (str === '/调皮') tiaopiIdx = i;
  }

  let localToServer = null;
  const arrPos = dex.indexOf(LOCAL_TO_SERVER_PREFIX);
  if (
    arrPos >= 8 &&
    dex.readUInt16LE(arrPos - 8) === 0x0300 &&
    dex.readUInt16LE(arrPos - 6) === 4
  ) {
    const count = dex.readUInt32LE(arrPos - 4);
    localToServer = [];
    for (let i = 0; i < count; i += 1) {
      localToServer.push(dex.readInt32LE(arrPos + i * 4));
    }
  }

  let symbols = null;
  if (ciyaIdx >= 0 && tiaopiIdx >= 0) {
    const needle = Buffer.alloc(2);
    needle.writeUInt16LE(ciyaIdx & 0xffff, 0);
    const nextNeedle = Buffer.alloc(2);
    nextNeedle.writeUInt16LE(tiaopiIdx & 0xffff, 0);
    let searchFrom = 0;
    while (searchFrom < dex.length) {
      const hit = dex.indexOf(needle, searchFrom);
      if (hit < 0) break;
      searchFrom = hit + 1;
      if (hit < 2 || dex[hit - 2] !== 0x1a) continue;
      if (dex.subarray(hit, Math.min(dex.length, hit + 40)).indexOf(nextNeedle) < 0) continue;
      let p = hit - 2;
      const list = [];
      for (let step = 0; step < 3000 && p < dex.length; step += 1) {
        const op = dex[p];
        if (op === 0x1a) {
          list.push(strings[dex.readUInt16LE(p + 2)]);
          p += 4;
        } else if (op === 0x1b) {
          list.push(strings[dex.readUInt32LE(p + 2)]);
          p += 6;
        } else if (op === 0x12) {
          p += 2;
        } else if (op === 0x13 || op === 0x4d) {
          p += 4;
        } else if (op === 0x69) {
          break;
        } else {
          break;
        }
      }
      if (list.length >= 100) {
        symbols = list;
        break;
      }
    }
  }
  return { localToServer, symbols };
}

// 1. 收集现有目录已有编号，避免重复定义或覆盖现有 classic/supplement 元数据。
const existingIds = new Set();
for (const item of JSON.parse(await readFile(emojiConfigPath, 'utf8'))) {
  existingIds.add(String(item.QSid));
}
for (const item of JSON.parse(await readFile(supplementPath, 'utf8'))) {
  existingIds.add(String(item.id));
}
const panelSource = await readFile(panelCatalogPath, 'utf8');
for (const match of panelSource.matchAll(/\['(\d+)',\s*'([^']+)'\]/g)) {
  existingIds.add(match[1]);
}

// 2. 合并多个手表 QQ APK 的静态图与 EmotcationConstants/EmoJIConstant 映射（新版优先，旧版补齐下架槽位如 9.0.1 的 f_static_214 → 242）。
let localToServer = null;
let symbols = null;
const mergedPngs = new Map();
for (const apkPath of apkPaths) {
  const zip = openZip(await readFile(apkPath));
  const arsc = zip.read('resources.arsc');
  if (arsc) {
    for (const [lid, assetPath] of parseArscStaticFaces(arsc)) {
      if (mergedPngs.has(lid)) continue;
      const png = zip.read(assetPath);
      if (png && png.length >= 32 && png.subarray(0, 8).equals(PNG_MAGIC)) {
        mergedPngs.set(lid, png);
      }
    }
  }
  if (!localToServer || !symbols) {
    for (const name of zip
      .names()
      .filter((n) => /^classes\d*\.dex$/.test(n))
      .sort()) {
      const dex = zip.read(name);
      if (!dex) continue;
      const tables = extractDexTables(dex);
      if (tables.localToServer && !localToServer) localToServer = tables.localToServer;
      if (tables.symbols && !symbols) symbols = tables.symbols;
    }
  }
}

if (!localToServer || !symbols || localToServer.length !== symbols.length) {
  throw new Error('输入 APK 中未找到完整的 EmotcationConstants / EmoJIConstant 系统表情映射表');
}

const discovered = new Map();
for (let lid = 0; lid < localToServer.length; lid += 1) {
  const desc = symbols[lid];
  const png = mergedPngs.get(lid);
  if (!desc?.startsWith('/') || !png) continue;

  let serverId = localToServer[lid];
  if (serverId < 0) {
    const retired = RETIRED_LOCAL_TO_SERVER.get(lid);
    if (!retired) continue;
    if (retired.expectedDesc !== desc) {
      throw new Error(
        `手表 QQ 槽位 localId=${lid} 名称不匹配：期望 ${retired.expectedDesc}，实际 ${desc}`,
      );
    }
    serverId = retired.id;
  }

  const id = String(serverId);
  if (existingIds.has(id) || discovered.has(id)) continue;
  discovered.set(id, { id, desc, png });
}

if (!discovered.size) {
  throw new Error('未从输入 APK 中提取到任何新增手表 QQ 系统表情，请检查 APK 版本');
}

// 3. 写入缺失的静态 PNG，并格式化输出 resources/emoji/watch_faces.json。
await mkdir(classicDir, { recursive: true });
let writtenPngs = 0;
const rows = [...discovered.values()]
  .sort((a, b) => Number(a.id) - Number(b.id))
  .map(({ id, desc, png }) => ({ id, desc, png }));

for (const { id, png } of rows) {
  const pngPath = fileURLToPath(new URL(`${id}.png`, classicDir));
  if (overwritePngs || !existsSync(pngPath)) {
    await writeFile(pngPath, png);
    writtenPngs += 1;
  }
}

const jsonPayload = rows.map(({ id, desc }) => ({ id, desc }));
const formatted = execFileSync(
  'pnpm',
  ['exec', 'biome', 'format', `--stdin-file-path=${fileURLToPath(targetJson)}`],
  { cwd: fileURLToPath(repoRoot), input: JSON.stringify(jsonPayload) },
);
await writeFile(targetJson, formatted);
console.log(
  `已更新手表 QQ 系统表情补充目录：${jsonPayload.length} 条元数据，补写静态图 ${writtenPngs} 张`,
);
