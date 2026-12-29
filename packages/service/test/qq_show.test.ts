import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ChatQqShowService,
  DEFAULT_QQ_SHOW_CACHE_MINUTES,
  type QqShowResolved,
} from '../src/account/qq_show';

const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let storePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weq-qqshow-'));
  storePath = join(dir, 'qqshow.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function harness(options: {
  fetchShow: (uin: string) => Promise<QqShowResolved>;
  isOnline?: () => boolean;
  now?: () => number;
  ttlMinutes?: () => number;
}) {
  return new ChatQqShowService({
    storePath,
    fetchShow: options.fetchShow,
    isOnline: options.isOnline,
    now: options.now,
    ttlMinutes: options.ttlMinutes ?? (() => DEFAULT_QQ_SHOW_CACHE_MINUTES),
  });
}

const show = (uin: string): QqShowResolved => ({
  hasShow: true,
  url: `https://images.qqshow.gtimg.com/images/${uin}/102.png`,
  displayStatus: 1,
});

describe('ChatQqShowService', () => {
  it('所有批次和个性主页共用串行队列、同一 uin 只查一次，并缓存无 QQ 秀的结果', async () => {
    let running = 0;
    let peak = 0;
    const calls: string[] = [];
    const service = harness({
      fetchShow: async (uin) => {
        calls.push(uin);
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return uin === '20002' ? { hasShow: false, url: '' } : show(uin);
      },
    });

    const batch = service.resolve([
      '10001',
      '10001',
      '10002',
      '10003',
      '10004',
      '10005',
      '20002',
      'not-a-uin',
    ]);

    await Promise.all([service.resolve(['10001', '30001']), service.resolveOne('40001')]);
    const result = await batch;
    expect(peak).toBe(1);
    expect(calls.slice().sort()).toEqual([
      '10001',
      '10002',
      '10003',
      '10004',
      '10005',
      '20002',
      '30001',
      '40001',
    ]);
    expect(result['10001']).toMatchObject(show('10001'));
    expect(result['20002']).toMatchObject({ hasShow: false, url: '' });
    expect(result['not-a-uin']).toBeUndefined();

    // 第二次全命中缓存，不再联网。
    calls.length = 0;
    const again = await service.resolve(['10001', '20002']);
    expect(calls).toEqual([]);
    expect(again['10001']).toMatchObject(show('10001'));
    expect(again['20002']).toMatchObject({ hasShow: false, url: '' });
  });

  it('映射落盘并可在新实例中读取，过期后重新查询', async () => {
    let now = Date.UTC(2026, 9, 1);
    let calls = 0;
    const first = harness({
      now: () => now,
      fetchShow: async (uin) => {
        calls += 1;
        return show(uin);
      },
    });
    expect((await first.resolve(['30001']))['30001']).toMatchObject(show('30001'));
    expect(calls).toBe(1);

    const saved = JSON.parse(readFileSync(storePath, 'utf-8')) as {
      entries: Record<string, QqShowResolved>;
    };
    expect(saved.entries['30001']).toMatchObject(show('30001'));

    const reopened = harness({
      now: () => now,
      fetchShow: async () => {
        calls += 1;
        return { hasShow: false, url: '' };
      },
    });
    expect(reopened.cached('30001')).toMatchObject(show('30001'));

    const expiresAt = now + DEFAULT_QQ_SHOW_CACHE_MINUTES * 60_000;
    expect(reopened.cached('30001')?.expiresAt).toBe(expiresAt);
    now = expiresAt - 1;
    expect(reopened.cached('30001')).not.toBeNull();
    now = expiresAt;
    expect(reopened.cached('30001')).toBeNull();

    const refreshed = await reopened.resolve(['30001']);
    expect(calls).toBe(2);
    expect(refreshed['30001']).toMatchObject({ hasShow: false, url: '' });
  });

  it('主页可读取旧缓存 URL，聊天首次在线读取时补查展示状态', async () => {
    const now = Date.UTC(2026, 9, 1);
    const url = show('30001').url;
    writeFileSync(
      storePath,
      JSON.stringify({ version: 1, entries: { '30001': { hasShow: true, url, fetchedAt: now } } }),
    );
    let online = false;
    let calls = 0;
    const service = harness({
      now: () => now,
      isOnline: () => online,
      fetchShow: async () => {
        calls += 1;
        return { hasShow: true, url, displayStatus: 2 };
      },
    });
    expect(await service.resolveOne('30001')).toMatchObject({ url });
    expect((await service.resolve(['30001']))['30001']?.displayStatus).toBeUndefined();
    expect(calls).toBe(0);

    online = true;
    expect((await service.resolve(['30001']))['30001']).toMatchObject({ url, displayStatus: 2 });
    expect((await service.resolve(['30001']))['30001']).toMatchObject({ url, displayStatus: 2 });
    expect(await service.resolveOne('30001')).toMatchObject({ url, displayStatus: 2 });
    expect(calls).toBe(1);
  });

  it('有效期按设置读取，缩短后立即生效', async () => {
    let now = Date.UTC(2026, 9, 1);
    let minutes = 14;
    const service = harness({
      now: () => now,
      ttlMinutes: () => minutes,
      fetchShow: async (uin) => show(uin),
    });
    await service.resolve(['40001']);
    now += 2 * 60_000;
    expect(service.cached('40001')).not.toBeNull();
    minutes = 1;
    expect(service.cached('40001')).toBeNull();
  });

  it('查询失败不清掉旧记录，过期记录仍可兜底', async () => {
    let now = Date.UTC(2026, 9, 1);
    let fail = false;
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      fetchShow: async (uin) => {
        if (fail) throw new Error('QQ 离线');
        return show(uin);
      },
    });
    await service.resolve(['50001']);

    now += 2 * DAY;
    fail = true;
    const stale = await service.resolve(['50001']);
    expect(stale['50001']).toMatchObject({ ...show('50001'), expiresAt: now + 30_000 });
    expect(await service.resolveOne('50001')).toMatchObject(show('50001'));

    // 未缓存过的 uin 失败后不出现在结果里，也不写坏记录。
    const missing = await service.resolve(['50002']);
    expect(missing['50002']).toBeUndefined();
    await expect(service.resolveOne('50002')).rejects.toThrow('QQ 离线');
  });

  it('批量查询失败后熔断同批剩余发包并按指数退避，恢复后立即重置', async () => {
    let now = Date.UTC(2026, 9, 1);
    let fail = false;
    const calls: string[] = [];
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      fetchShow: async (uin) => {
        calls.push(uin);
        if (fail) throw new Error('timeout');
        return show(uin);
      },
    });
    await service.resolve(['60001', '60002']);
    calls.length = 0;

    now += 2 * 60_000;
    fail = true;
    // 首个 uin 失败即熔断同批剩余项，退避 30s。
    const first = await service.resolve(['60001', '60002', '60003']);
    expect(calls).toEqual(['60001']);
    expect(first['60001']?.expiresAt).toBe(now + 30_000);
    expect(first['60002']?.expiresAt).toBe(now + 30_000);
    expect(first['60003']).toBeUndefined();

    // 冷却期内不再发包。
    now += 29_999;
    const duringCooldown = await service.resolve(['60001', '60002']);
    expect(calls).toEqual(['60001']);
    expect(duringCooldown['60001']?.expiresAt).toBe(now + 1);

    // 冷却结束第二次失败，退避翻倍至 60s。
    now += 1;
    const second = await service.resolve(['60001']);
    expect(calls).toEqual(['60001', '60001']);
    expect(second['60001']?.expiresAt).toBe(now + 60_000);

    // 恢复成功后重置连续失败计数，下次再次失败回到 30s。
    now += 60_000;
    fail = false;
    const recovered = await service.resolve(['60001']);
    expect(recovered['60001']?.expiresAt).toBe(now + 60_000);

    now += 60_000;
    fail = true;
    const afterRecovery = await service.resolve(['60001']);
    expect(afterRecovery['60001']?.expiresAt).toBe(now + 30_000);
  });

  it('明确离线时批量查询直接返回本地兜底，不发包也不累计失败退避', async () => {
    let now = Date.UTC(2026, 9, 1);
    let online = true;
    let calls = 0;
    const service = harness({
      now: () => now,
      ttlMinutes: () => 1,
      isOnline: () => online,
      fetchShow: async (uin) => {
        calls += 1;
        return show(uin);
      },
    });
    await service.resolve(['70001']);
    expect(calls).toBe(1);

    now += 2 * 60_000;
    online = false;
    const offline = await service.resolve(['70001', '70002']);
    expect(calls).toBe(1);
    expect(offline['70001']).toMatchObject({ ...show('70001'), expiresAt: now + 60_000 });
    expect(offline['70002']).toBeUndefined();

    online = true;
    const backOnline = await service.resolve(['70001']);
    expect(calls).toBe(2);
    expect(backOnline['70001']?.expiresAt).toBe(now + 60_000);
  });

  it('resolveOne 传入 force 时跳过未过期缓存直接回源', async () => {
    let now = Date.UTC(2026, 9, 1);
    let revision = 1;
    const service = harness({
      now: () => now,
      ttlMinutes: () => 5,
      fetchShow: async (uin) => ({
        hasShow: true,
        url: `https://example.invalid/${uin}-v${revision++}.png`,
        displayStatus: 1,
        chatDisplayStatus: 1,
      }),
    });

    const first = await service.resolveOne('80001');
    expect(first.url).toBe('https://example.invalid/80001-v1.png');

    now += 30_000;
    const cached = await service.resolveOne('80001');
    expect(cached.url).toBe('https://example.invalid/80001-v1.png');

    const forced = await service.resolveOne('80001', { force: true });
    expect(forced.url).toBe('https://example.invalid/80001-v2.png');
  });
});

it('QQ 秀拒绝在共用队列出队前生效，覆盖并行批次、资料页、强制读取及同账号重建', async () => {
  let now = Date.UTC(2026, 9, 1);
  const calls: string[] = [];
  const make = (accountUin: string) =>
    new ChatQqShowService({
      accountUin,
      ttlMinutes: () => 5,
      now: () => now,
      fetchShow: async (uin) => {
        calls.push(uin);
        if (calls.length === 1) throw { status: 429, retryAfterMs: 120_000 };
        return show(uin);
      },
    });
  const first = make('72001');
  await Promise.all([
    first.resolve(['50001', '50002']),
    first.resolve(['50003', '50004']),
    first.resolveOne('50005').catch(() => null),
  ]);
  expect(calls).toEqual(['50001']);
  const reopened = make('72001');
  await expect(reopened.resolveOne('50006', { force: true })).rejects.toThrow('120 秒');
  await make('72002').resolve(['50006']);
  expect(calls).toEqual(['50001', '50006']);
  now += 119_999;
  await reopened.resolve(['50007']);
  expect(calls).toHaveLength(2);
  now++;
  await reopened.resolve(['50007']);
  expect(calls).toEqual(['50001', '50006', '50007']);
});

it('QQ 秀资料页先收到拒绝后，头像和同目标资料都遵守等待，已有成功缓存仍能显示', async () => {
  let now = Date.UTC(2026, 9, 1);
  const calls: string[] = [];
  const service = new ChatQqShowService({
    accountUin: '72003',
    ttlMinutes: () => 5,
    now: () => now,
    fetchShow: async (uin) => {
      calls.push(uin);
      if (uin === '50002') throw { kind: 'rate-limit', retryAfterMs: 160_000 };
      return show(uin);
    },
  });
  await service.resolveOne('50001');
  await expect(service.resolveOne('50002')).rejects.toMatchObject({ kind: 'rate-limit' });
  expect((await service.resolve(['50001', '50003']))['50001']).toMatchObject(show('50001'));
  now += 90_000;
  await expect(service.resolveOne('50002')).rejects.toThrow('70 秒');
  expect(calls).toEqual(['50001', '50002']);
});

it('关闭期间撤回已排队的头像请求，再次打开不恢复旧队列；主动资料不依赖头像开关', async () => {
  const pending = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  let enabled = true;
  const service = new ChatQqShowService({
    chatEnabled: () => enabled,
    ttlMinutes: () => 5,
    fetchShow: async (uin) => {
      calls.push(uin);
      return uin === '50001' ? pending.promise : show(uin);
    },
  });
  const batches = Promise.all([service.resolve(['50001', '50002']), service.resolve(['50003'])]);
  await Promise.resolve();
  expect(calls).toEqual(['50001']);
  enabled = false;
  service.cancelChatReads();
  await service.resolve(['50004']);
  const profile = service.resolveOne('50005');
  enabled = true;
  pending.resolve(show('50001'));
  await batches;
  await profile;
  expect(calls).toEqual(['50001', '50005']);
  expect(service.cached('50001')).toBeNull();
  await service.resolve(['50003']);
  expect(calls).toEqual(['50001', '50005', '50003']);
});

it('重开同一账号时排到旧队列之后，迟到的明确拒绝可阻止资料页和其他批次', async () => {
  const gate = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  let generation = 1;
  const open = () =>
    new ChatQqShowService({
      accountUin: '72006',
      generation: () => generation,
      now: () => 1_800_000_000_000,
      ttlMinutes: () => 5,
      fetchShow: async (uin) => {
        calls.push(uin);
        return gate.promise;
      },
    });
  const old = open();
  const request = old.resolve(['50001', '50002']);
  await Promise.resolve();
  generation++;
  const fresh = open();
  const queued = fresh.resolve(['50003', '50004'], { includeWait: true });
  const card = fresh.resolveOne('50005', { force: true });
  await Promise.resolve();
  expect(calls).toEqual(['50001']);
  gate.reject({ status: 429, retryAfterMs: 120_000 });
  await expect(request).resolves.toEqual({});
  await expect(queued).resolves.toMatchObject({
    '50003': { retryAfterMs: 120_000 },
    '50004': { retryAfterMs: 120_000 },
  });
  await expect(card).rejects.toThrow('120 秒');
  expect(calls).toEqual(['50001']);
  expect(fresh.cached('50003')).toBeNull();
});

it('当前批次更换在线会话后不缓存旧结果，不再发出该批剩余查询', async () => {
  let generation = 1;
  const calls: string[] = [];
  const service = new ChatQqShowService({
    generation: () => generation,
    ttlMinutes: () => 5,
    fetchShow: async (uin) => {
      calls.push(uin);
      generation++;
      return show(uin);
    },
  });
  await expect(service.resolve(['50001', '50002'])).resolves.toEqual({});
  expect(calls).toEqual(['50001']);
  expect(service.cached('50001')).toBeNull();
});

it.each(['toggle', 'generation'])('同一目标的已取消队列不拦截新一轮读取 %s', async (change) => {
  let generation = 1;
  const active = Promise.withResolvers<QqShowResolved>();
  const replacement = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  const service = new ChatQqShowService({
    generation: () => generation,
    ttlMinutes: () => 5,
    fetchShow: async (uin) => {
      calls.push(uin);
      if (uin === '50001') return active.promise;
      return replacement.promise;
    },
  });
  const a = service.resolve(['50001']);
  const b = service.resolve(['50002']);
  await Promise.resolve();
  if (change === 'toggle') service.cancelChatReads();
  else generation++;
  const next = service.resolve(['50002']);
  active.resolve(show('50001'));
  await Promise.all([a, b]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual(['50001', '50002']);
  const card = service.resolveOne('50002');
  replacement.resolve(show('50002'));
  expect((await next)['50002']).toMatchObject(show('50002'));
  await expect(card).resolves.toMatchObject(show('50002'));
  expect(calls).toEqual(['50001', '50002']);
});

it('主动资料与离屏头像共享等待时，最后一个头像撤回仍保留资料页请求', async () => {
  const block = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  const service = new ChatQqShowService({
    ttlMinutes: () => 5,
    fetchShow: async (uin) => {
      calls.push(uin);
      return uin === '50001' ? block.promise : show(uin);
    },
  });
  const blocker = service.resolveOne('50001');
  const windowA = new AbortController();
  const windowB = new AbortController();
  const first = service.resolve(['50002'], { signal: windowA.signal });
  const second = service.resolve(['50002'], { signal: windowB.signal });
  const card = service.resolveOne('50002');
  const other = service.resolve(['50003'], { signal: windowA.signal });
  await Promise.resolve();
  windowA.abort();
  windowB.abort();
  block.resolve(show('50001'));
  await blocker;
  await expect(Promise.all([first, second, other])).resolves.toEqual([{}, {}, {}]);
  await expect(card).resolves.toMatchObject(show('50002'));
  expect(calls).toEqual(['50001', '50002']);
});

it('已发出的头像被撤回后仍遵守迟到的等待，不给重新滚入的头像增加读取', async () => {
  const pending = Promise.withResolvers<QqShowResolved>();
  const calls: string[] = [];
  const service = new ChatQqShowService({
    accountUin: '72008',
    ttlMinutes: () => 5,
    now: () => 1_800_000_000_000,
    fetchShow: async (uin) => {
      calls.push(uin);
      return pending.promise;
    },
  });
  const controller = new AbortController();
  const request = service.resolve(['50001', '50002'], { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  const again = service.resolve(['50001', '50002'], { includeWait: true });
  pending.reject({ status: 429, retryAfterMs: 120_000 });
  await expect(request).resolves.toEqual({});
  await expect(again).resolves.toMatchObject({
    '50001': { retryAfterMs: 120_000, visibleInChat: false },
    '50002': { retryAfterMs: 120_000, visibleInChat: false },
  });
  expect(calls).toEqual(['50001']);
});

it('chatQqShows 返回结果包含语义字段 visibleInChat 并兼容保留原始状态码字段', async () => {
  const service = harness({
    fetchShow: async (uin) => {
      if (uin === '90001')
        return {
          hasShow: true,
          url: 'https://images.qqshow.gtimg.com/images/90001/1.png',
          displayStatus: 1,
          chatDisplayStatus: 1,
        };
      if (uin === '90002')
        return {
          hasShow: true,
          url: 'https://images.qqshow.gtimg.com/images/90002/1.png',
          displayStatus: 1,
          chatDisplayStatus: 2,
        };
      if (uin === '90003')
        return {
          hasShow: true,
          url: 'https://images.qqshow.gtimg.com/images/90003/1.png',
          displayStatus: 0,
          chatDisplayStatus: 1,
        };
      return { hasShow: false, url: '', displayStatus: 1, chatDisplayStatus: 1 };
    },
  });
  const result = await service.resolve(['90001', '90002', '90003', '90004']);
  expect(result['90001']).toMatchObject({
    displayStatus: 1,
    chatDisplayStatus: 1,
    visibleInChat: true,
  });
  expect(result['90002']).toMatchObject({
    displayStatus: 1,
    chatDisplayStatus: 2,
    visibleInChat: false,
  });
  expect(result['90003']).toMatchObject({
    displayStatus: 0,
    chatDisplayStatus: 1,
    visibleInChat: false,
  });
  expect(result['90004']).toMatchObject({
    hasShow: false,
    visibleInChat: false,
  });
});
