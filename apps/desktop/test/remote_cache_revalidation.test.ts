// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  bindContentVersion,
  comparableMessages,
  compareMessageWindow,
  contentDigest,
  contentVersion,
  getBoundContentVersion,
} from '../src/shared/content_version';
import {
  evaluateDirectoryCache,
  evaluateMessageWindowCache,
  resetRemoteCacheRevisions,
} from '../src/main/remote_cache_revisions';
import { chatImageResponse } from '../src/main/chat_image_response';

vi.mock('../src/main/image_processor', () => ({
  imageThumbnail: async (bytes: Uint8Array) => Buffer.from(bytes),
}));

it('命中同一账号和规格的缩图版本时返回空 304，文件换版后重新交付', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weq-preview-'));
  const path = join(root, 'photo');
  try {
    await writeFile(path, 'first');
    const url = 'http://example.test/_media/pic';
    const first = await chatImageResponse(
      path,
      new Request(url),
      undefined,
      false,
      'account',
      true,
    );
    const etag = first.headers.get('etag')!;
    expect(first.headers.get('cache-control')).toBe('private, max-age=300');
    const request = new Request(url, { headers: { 'if-none-match': etag } });
    const cached = await chatImageResponse(path, request, undefined, false, 'account', true);
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe('');
    expect((await chatImageResponse(path, request, undefined, false, 'other', true)).status).toBe(
      200,
    );
    expect((await chatImageResponse(path, request, undefined, true, 'account', true)).status).toBe(
      200,
    );
    await writeFile(path, 'replacement');
    const changed = await chatImageResponse(path, request, undefined, false, 'account', true);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(await changed.text()).toBe('replacement');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it('只在完整前缀一致时缩减消息回包；同序号插入、撤回和删除必须更新旧行', () => {
  const row = (msgId: string, msgSeq: string) => ({
    msgId,
    msgSeq,
    senderUid: 'friend',
    senderUin: '123',
    sendTime: '1',
    elements: [{ text: msgId }],
  });
  const older = row('old', '1'),
    latest = row('latest', '2'),
    next = row('next', '3');
  const known = { count: 2, version: contentVersion(comparableMessages([older, latest])) };
  const compare = (rows: Array<typeof older & { recall?: object }>, limit = 500) =>
    compareMessageWindow(rows, known, limit, comparableMessages);
  expect(compare([{ ...older }, { ...latest }])).toEqual({ kind: 'unchanged' });
  expect(compare([older, latest, next])).toEqual({ kind: 'append', rows: [next] });
  expect(compare([older, latest, next], 3).kind).toBe('replace');
  expect(compare([{ ...older, recall: { time: 123 } }, latest, next]).kind).toBe('replace');
  expect(compare([latest, next]).kind).toBe('replace');
  expect(compare([older, row('gray', '1'), latest]).kind).toBe('replace');
});

it('宿主维护单调修订令牌：冷摘要与已绑定令牌均可命中 unchanged，任何变更立刻递增失效', () => {
  resetRemoteCacheRevisions();
  const slot = JSON.stringify(['10001', 'cfg-a', 'listBuddies', null, null]);
  const initial = { items: [{ uid: 'u_1', nick: 'Alice' }], total: 1 };

  // 1. 首次冷缓存发送结构摘要，命中 unchanged 并返回单调修订令牌
  const coldDigest = contentDigest(initial);
  expect(coldDigest).toMatch(/^[a-f0-9]{32}$/);
  const first = evaluateDirectoryCache(
    slot,
    { items: [{ uid: 'u_1', nick: 'Alice' }], total: 1 },
    coldDigest,
  );
  expect(first.unchanged).toBe(true);
  expect(first.version).toMatch(/^r:[1-9]\d*:[a-f0-9]{16}$/);

  // 2. 绑定服务端令牌后，contentVersion 直接 O(1) 返回令牌，再次校验仍命中 unchanged
  bindContentVersion(initial, first.version);
  expect(getBoundContentVersion(initial)).toBe(first.version);
  expect(contentVersion(initial)).toBe(first.version);
  const second = evaluateDirectoryCache(
    slot,
    { items: [{ uid: 'u_1', nick: 'Alice' }], total: 1 },
    contentVersion(initial),
  );
  expect(second).toEqual({ unchanged: true, version: first.version });

  // 3. 哪怕只改一个字段，修订令牌递增且返回新数据
  const updatedPayload = { items: [{ uid: 'u_1', nick: 'Alice2' }], total: 1 };
  const third = evaluateDirectoryCache(slot, updatedPayload, first.version);
  expect(third.unchanged).toBe(false);
  if (!third.unchanged) {
    expect(third.data).toEqual(updatedPayload);
    expect(third.version).not.toBe(first.version);
  }

  // 4. 旧版 64-hex SHA-256 令牌安全降级为 cache miss 刷新，不误判 unchanged
  const legacyMiss = evaluateDirectoryCache(slot, updatedPayload, 'a'.repeat(64));
  expect(legacyMiss.unchanged).toBe(false);

  // 5. 消息窗口修订令牌：unchanged -> append -> recall 触发 replace
  const row = (msgId: string, msgSeq: string) => ({
    msgId,
    msgSeq,
    senderUid: 'friend',
    senderUin: '123',
    sendTime: '1',
    elements: [{ text: msgId }],
  });
  const m1 = row('m1', '1'),
    m2 = row('m2', '2'),
    m3 = row('m3', '3');
  const winSlot = JSON.stringify(['10001', 'cfg-a', 'c2c', 'friend', '1']);
  const winDigest = contentDigest(comparableMessages([m1, m2]));
  const w1 = evaluateMessageWindowCache(winSlot, [m1, m2], { count: 2, version: winDigest }, 500);
  expect(w1.kind).toBe('unchanged');
  const w2 = evaluateMessageWindowCache(
    winSlot,
    [m1, m2, m3],
    { count: 2, version: w1.version },
    500,
  );
  expect(w2.kind).toBe('append');
  if (w2.kind === 'append') {
    expect(w2.rows).toEqual([m3]);
    expect(w2.version).not.toBe(w1.version);
  }
  const w3 = evaluateMessageWindowCache(
    winSlot,
    [{ ...m1, recall: { time: 9 } }, m2, m3],
    { count: 3, version: w2.version },
    500,
  );
  expect(w3.kind).toBe('replace');
});
