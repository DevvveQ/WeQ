/**
 * node scripts/probe-lucky-words.mjs [输出路径] [连续空 ID 数]
 * x 为词 ID，y 为最大图片编号。按尺寸分段，首段末尾 primaryY 是估计点亮数。
 * 同尺寸混用无法靠文件头识别，尺寸变化也可能仅是素材规格变化。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const prefix = 'https://tianquan.gtimg.cn/groupluckyword/item';
const concurrency = 5;

export async function probe(x, y) {
  const url = `${prefix}/${x}/pic-${y}.png`;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Range: 'bytes=0-23' },
        redirect: 'manual',
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if ([302, 404, 410].includes(response.status)) return null;
        throw new Error(`HTTP ${response.status}`);
      }
      const header = Buffer.from(await response.arrayBuffer());
      if (
        header.length < 24 ||
        header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452'
      ) {
        throw new Error('PNG 文件头无效');
      }
      return `${header.readUInt32BE(16)}x${header.readUInt32BE(20)}`;
    } catch (error) {
      if (attempt >= 3) throw new Error(`${url} ${error.message}`, { cause: error });
      await sleep(500 * 2 ** attempt);
    }
  }
}

async function batch(ids, work) {
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length) await work(ids[cursor++]);
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
}

export async function scan(read, gap = 32, progress = () => {}) {
  if (!Number.isSafeInteger(gap) || gap < 1) throw new Error('连续空 ID 数须为正整数');
  const bases = new Map();
  let maxX = 0;
  async function exists(x) {
    if (!bases.has(x)) bases.set(x, await read(x, 0));
    if (bases.get(x)) maxX = Math.max(maxX, x);
    return Boolean(bases.get(x));
  }

  let low = 0;
  let high = 1;
  while (await exists(high)) {
    low = high;
    high *= 2;
    if (!Number.isSafeInteger(high)) throw new Error('无法确定 ID 上界');
    progress(`扩展范围 x=${high}`);
  }
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    progress(`二分定位 ${low}..${high}  x=${mid}`);
    if (await exists(mid)) low = mid;
    else high = mid;
  }

  // 目录有缺号。补查二分结果之后的区间，每次命中都延长检查范围。
  let end = low;
  while (end < maxX + gap) {
    const start = end + 1;
    end = maxX + gap;
    progress(`核对尾部 ${start}..${end}`);
    await batch(
      Array.from({ length: end - start + 1 }, (_, i) => start + i),
      exists,
    );
  }

  const items = [];
  const missingX = [];
  let mixed = 0;
  await batch(
    Array.from({ length: maxX }, (_, i) => i + 1),
    async (x) => {
      if (await exists(x)) {
        const segments = [{ from: 0, to: 0, size: bases.get(x) }];
        // 允许中间缺一张，连续两张不存在才结束。
        for (let y = 1; y <= segments.at(-1).to + 2; y++) {
          const size = await read(x, y);
          if (!size) continue;
          const last = segments.at(-1);
          if (last.size === size) last.to = y;
          else segments.push({ from: y, to: y, size });
        }
        const suspectedMixed = segments.length > 1;
        if (suspectedMixed) mixed++;
        items.push({
          x,
          y: segments.at(-1).to,
          primaryY: segments[0].to,
          suspectedMixed,
          segments,
        });
      } else {
        missingX.push(x);
      }
      const done = items.length + missingX.length;
      const n = Math.floor((done * 20) / maxX);
      progress(
        `[${'='.repeat(n)}${' '.repeat(20 - n)}] ${done}/${maxX}  x=${x}  缺号 ${missingX.length}  疑似混用 ${mixed}`,
        done === maxX,
      );
    },
  );
  items.sort((a, b) => a.x - b.x);
  missingX.sort((a, b) => a - b);
  return { maxX, missingX, items };
}

async function main() {
  const [, , output = 'resources/lucky-words.json', gap = '32'] = process.argv;
  let next = 0;
  const result = await scan(probe, Number(gap), (line, final) => {
    const tty = process.stderr.isTTY;
    if (!final && Date.now() < next) return;
    next = Date.now() + (tty ? 100 : 5000);
    process.stderr.write(tty ? `\r\x1b[2K${line}` : `${line}\n`);
  });
  if (!result.maxX) throw new Error('未找到幸运字符，保留已有结果');
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
  console.error(`\n最大 x=${result.maxX}，已写入 ${result.items.length} 条到 ${output}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error('\n探测失败', error);
    process.exitCode = 1;
  });
}
