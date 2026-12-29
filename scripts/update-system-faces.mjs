// 使用 koishijs/QFace 的腾讯目录快照，仅提取元数据，不复制图片或程序代码。
// 手表 QQ 离线静态表情与名称由配套脚本 scripts/update-watch-faces.mjs 单独维护（不混入 wa.qq.com 下载目录）。
// https://github.com/koishijs/QFace/blob/f040ba23d94dd43f203ec2da75d6ee78a18b1dc4/public/assets/qq_emoji/_index.v2.json
// pnpm exec node scripts/update-system-faces.mjs /path/to/_index.v2.json
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
const source = process.argv[2];
const target = new URL('../resources/emoji/supplement.json', import.meta.url);
const { emojis } = JSON.parse(await readFile(source, 'utf8'));
const rows = [];
for (const [id, item] of Object.entries(emojis)) {
  if (!/^\d{3,4}$/.test(id) || Number(id) <= 432 || id !== item.emojiId) continue;
  const prefix = `https://wa.qq.com/qgif-web-permanent/sysemoji/v1/singleres/${id}`;
  const { baseResDownloadUrl: base, advancedResDownloadUrl: adv } = item.downloadInfo ?? {};
  const ts = adv?.match(/_adv_(\d{10})\.zip$/)?.[1];
  const baseTs = base?.match(/_base_(\d{10})\.zip$/)?.[1];
  if (
    !baseTs ||
    !ts ||
    base !== `${prefix}_base_${baseTs}.zip` ||
    adv !== `${prefix}_adv_${ts}.zip`
  )
    continue;
  const { describe, emojiType: type, aniStickerPackId: pack, aniStickerId: sticker } = item;
  if (
    !describe?.startsWith('/') ||
    ![type, pack, sticker].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new Error(`无效的系统表情定义 ${id}`);
  rows.push({ id, desc: describe, type, pack, sticker, ts, ...(baseTs !== ts ? { baseTs } : {}) });
}
if (!rows.length) throw new Error('目录为空，请检查数据来源');
const formatted = execFileSync(
  'pnpm',
  ['exec', 'biome', 'format', `--stdin-file-path=${fileURLToPath(target)}`],
  { input: JSON.stringify(rows) },
);
await writeFile(target, formatted);
console.log('已更新系统表情补充目录', rows.length);
