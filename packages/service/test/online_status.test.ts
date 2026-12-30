import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  encode,
  message,
  GetContactOnlineStatus,
  GetContactOnlineStatusList,
  GetUserOnlineStatus,
  GetUserStep,
  resolveSign,
} from '@weqbot/protocol';
import { OnlineStatusService } from '../src/account/online_status';
import {
  AutoOnlineCircuitBreaker,
  currentOnlineRequestOrigin,
  wrapNativeWithAutoCircuitBreaker,
} from '../src/common/auto_online_circuit_breaker';
import { AutoOnlineCooldownStore } from '../src/common/auto_online_cooldown';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'weq-online-status-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { type: 10, subType: 2000, expected: '在线 - 测试状态' },
  { type: 10, subType: 1018, expected: '在线 - 学习中' },
  { type: 50, subType: 2000, expected: '忙碌' },
])('基础状态 $type／扩展状态 $subType 的展示文案不混用', async ({ type, subType, expected }) => {
  const service = new OnlineStatusService({
    misc: {
      getUserOnlineStatus: async () => ({
        uid: 'u_fixture',
        uin: '10001',
        type,
        subType,
        statusName: '',
        customStatus: { faceId: 0, faceType: 1, text: '测试状态' },
      }),
    },
  });
  expect((await service.getOnlineStatus('u_fixture'))?.displayStatus).toBe(expected);
});

it('本人下线覆盖本地旧状态，重新上线恢复扩展状态，不影响他人记录', async () => {
  let online = false;
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: uid === 'u_self' ? '10001' : '10002',
          type: 10,
          subType: 2000,
          statusName: '在线',
          customStatus: { faceId: 0, faceType: 1, text: '测试状态' },
        }),
      },
    },
    undefined,
    { uid: 'u_self', uin: '10001', isOnline: () => online },
  );
  expect(await service.getOnlineStatus('u_self')).toMatchObject({
    uid: 'u_self',
    uin: '10001',
    type: 0,
    typeName: '离线',
    subType: 0,
    subTypeName: '',
    displayStatus: '离线',
  });
  expect((await service.getOnlineStatus('u_self'))?.customStatus).toBeUndefined();
  expect((await service.getOnlineStatus('u_peer'))?.displayStatus).toBe('在线 - 测试状态');
  online = true;
  expect((await service.getOnlineStatus('u_self'))?.displayStatus).toBe('在线 - 测试状态');
});

it('本人缺少本地状态记录时仍显示已确认的离线，不推测在线账号和他人的状态', async () => {
  let online = false;
  const service = new OnlineStatusService(
    { misc: { getUserOnlineStatus: async () => null } },
    undefined,
    { uid: 'u_self', uin: '10001', isOnline: () => online },
  );
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(0);
  expect(await service.getOnlineStatus('u_peer')).toBeNull();
  online = true;
  expect(await service.getOnlineStatus('u_self')).toBeNull();
});

it('本地状态未刷新时，精确匹配的线上读回立即供所有本人状态入口读取', async () => {
  let local = {
    uid: 'u_self',
    uin: '10001',
    type: 30,
    subType: 0,
    statusName: '',
  };
  // 真实 0x116c_1 主状态为 11；样本用合成 UID、文字和默认表情 ID 0。
  const sendOidbPacket = vi.fn(async () =>
    Buffer.from('0a06755f73656c66100b50d00f720712036e65771801', 'hex'),
  );
  const service = new OnlineStatusService(
    { misc: { getUserOnlineStatus: async (uid) => ({ ...local, uid }) } },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 1 },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  const custom = { wording: 'new', faceId: 0, faceType: 1 };
  const desired = { status: 10, extStatus: 2000, custom };
  for (const patch of [{ wording: 'old' }, { faceId: 14 }, { faceType: 2 }]) {
    expect(await service.confirmSelfStatus({ ...desired, custom: { ...custom, ...patch } })).toBe(
      false,
    );
  }
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(30);
  expect(await service.confirmSelfStatus(desired)).toBe(true);
  const statusSign = resolveSign('OidbSvcTrpcTcp.0x116c_1');
  expect(sendOidbPacket).toHaveBeenLastCalledWith(
    1,
    0x116c,
    1,
    Buffer.from('0a06755f73656c6610011a0020013000', 'hex'),
    false,
    statusSign.needSign,
    statusSign.mode,
  );
  expect(await service.getOnlineStatus('u_self')).toMatchObject({
    type: 10,
    subType: 2000,
    displayStatus: '在线 - new',
    customStatus: { text: 'new', faceId: 0, faceType: 1 },
  });
  expect((await service.getOnlineStatus('u_peer'))?.type).toBe(30);
  local = { ...local, type: 10, subType: 1018 };
  expect((await service.getOnlineStatus('u_self'))?.displayStatus).toBe('在线 - 学习中');
  expect(sendOidbPacket).toHaveBeenCalledTimes(4);
});

it('忽略其他账号或已退出的 QQ 进程返回的在线状态，本地更新后不必发包', async () => {
  let pid = 1;
  let type = 10;
  const sendOidbPacket = vi
    .fn()
    .mockResolvedValueOnce(Buffer.from('0a06755f70656572101e', 'hex'))
    .mockImplementationOnce(async () => {
      pid = 2;
      return Buffer.from('0a06755f73656c66101e', 'hex');
    });
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '10001',
          type,
          subType: 0,
          statusName: '',
        }),
      },
    },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => pid },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  expect(await service.confirmSelfStatus({ status: 30 })).toBe(false);
  expect(await service.confirmSelfStatus({ status: 30 })).toBe(false);
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(10);
  type = 30;
  expect(await service.confirmSelfStatus({ status: 30 })).toBe(true);
  expect(sendOidbPacket).toHaveBeenCalledTimes(2);
});

it('文字缺图标时保留文字，脏占位符不显示空分隔符', async () => {
  let text = ' \ufffc\u200b ';
  const service = new OnlineStatusService({
    misc: {
      getUserOnlineStatus: async (uid) => ({
        uid,
        uin: '1',
        type: 11,
        subType: 2000,
        statusName: '在线 - ',
        customStatus: { faceId: 0, faceType: 0, text },
      }),
    },
  });
  expect((await service.getOnlineStatus('u_peer'))?.displayStatus).toBe('在线');
  text = '  摸鱼🎣 ';
  expect((await service.getOnlineStatus('u_peer'))?.displayStatus).toBe('在线 - 摸鱼🎣');
});

it('好友缺失正文时合并同一在线查询，接受省略 faceType 的回复', async () => {
  const sendOidbPacket = vi.fn(async () =>
    Buffer.from('0a06755f70656572100b50d00f720512036e6577', 'hex'),
  );
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '2',
          type: 10,
          subType: 2000,
          statusName: '在线 -',
        }),
      },
    },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 2 },
    { uid: 'u_self', uin: '1', isOnline: () => true },
  );
  const rows = await Promise.all([
    service.getOnlineStatus('u_peer'),
    service.getOnlineStatus('u_peer'),
  ]);
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);
  for (const row of rows) expect(row?.displayStatus).toBe('在线 - new');
});

const WEATHER_DETAILS = message([
  { name: 'condition', tag: 1, type: 'string' },
  { name: 'conditionCode', tag: 2, type: 'string' },
  { name: 'regionCode', tag: 3, type: 'uint32' },
  { name: 'observedAt', tag: 4, type: 'uint32' },
  { name: 'city', tag: 5, type: 'string' },
  { name: 'district', tag: 6, type: 'string' },
  { name: 'temperature', tag: 7, type: 'string' },
  { name: 'tip', tag: 9, type: 'string' },
]);

it('库内天气与电量详情进入展示文案并保留解析字段', async () => {
  const statuses = {
    u_weather: {
      uid: 'u_weather',
      uin: '10001',
      type: 10,
      subType: 1030,
      statusName: '',
      weather: {
        condition: '霾',
        conditionCode: '208',
        regionCode: 510781,
        observedAt: 1797954228,
        city: '绵阳',
        district: '江油',
        temperature: 2,
        tip: '明天天空晴朗光线足，天凉秋裤要加身。',
      },
    },
    u_battery: {
      uid: 'u_battery',
      uin: '10002',
      type: 10,
      subType: 1000,
      statusName: '',
      battery: { percent: 40, charging: false },
    },
  };
  const service = new OnlineStatusService({
    misc: { getUserOnlineStatus: async (uid) => statuses[uid as keyof typeof statuses] ?? null },
  });
  await expect(service.getOnlineStatus('u_weather')).resolves.toMatchObject({
    subTypeName: '今日天气',
    statusDetail: '今日天气 霾 绵阳江油 2°C',
    displayStatus: '在线 - 今日天气 霾 绵阳江油 2°C',
    weather: {
      condition: '霾',
      city: '绵阳',
      district: '江油',
      temperature: 2,
      tip: '明天天空晴朗光线足，天凉秋裤要加身。',
    },
  });
  await expect(service.getOnlineStatus('u_battery')).resolves.toMatchObject({
    subTypeName: '我的电量',
    statusDetail: '我的电量 40%',
    displayStatus: '在线 - 我的电量 40%',
    battery: { percent: 40, charging: false },
  });
});

it('协议读回的天气与电量详情也能解析并覆盖本地缓存', async () => {
  const details = encode(WEATHER_DETAILS, {
    condition: '霾',
    conditionCode: '208',
    regionCode: 510781,
    observedAt: 1797954228,
    city: '绵阳',
    district: '江油',
    temperature: '2',
    tip: '明天天空晴朗光线足，天凉秋裤要加身。',
  });
  const weatherReply = encode(GetContactOnlineStatus.respSchema, {
    uid: 'u_self',
    status: 11,
    extStatus: 1030,
    details,
    effectiveStatus: 11,
  });
  const weatherService = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '10001',
          type: 10,
          subType: 1018,
          statusName: '',
        }),
      },
    },
    {
      nt: { sendOidbPacket: vi.fn(async () => Buffer.from(weatherReply)), sendPacket: vi.fn() },
      resolvePid: () => 1,
    },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  expect(await weatherService.confirmSelfStatus({ status: 10, extStatus: 1030 })).toBe(true);
  await expect(weatherService.getOnlineStatus('u_self')).resolves.toMatchObject({
    displayStatus: '在线 - 今日天气 霾 绵阳江油 2°C',
    weather: { condition: '霾', city: '绵阳', district: '江油', temperature: 2 },
  });

  const batteryReply = encode(GetContactOnlineStatus.respSchema, {
    uid: 'u_self',
    status: 11,
    extStatus: 1000,
    batteryStatus: 0x80 | 40,
    effectiveStatus: 11,
  });
  const batteryService = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '10001',
          type: 10,
          subType: 1018,
          statusName: '',
        }),
      },
    },
    {
      nt: { sendOidbPacket: vi.fn(async () => Buffer.from(batteryReply)), sendPacket: vi.fn() },
      resolvePid: () => 1,
    },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  expect(await batteryService.confirmSelfStatus({ status: 10, extStatus: 1000 })).toBe(true);
  await expect(batteryService.getOnlineStatus('u_self')).resolves.toMatchObject({
    displayStatus: '在线 - 我的电量 40%（充电中）',
    battery: { percent: 40, charging: true },
  });
});

it('仅协议读回的今日步数补查步数，数据库缓存的今日步数不补查', async () => {
  const stepReply = encode(GetUserStep.respSchema, {
    info: { uin: 10001, steps: 12927, wording: '日行万里12927步' },
  });
  const sendPacket = vi.fn(async () => stepReply);
  const protocolReply = encode(GetContactOnlineStatus.respSchema, {
    uid: 'u_self',
    status: 11,
    extStatus: 2017,
    effectiveStatus: 11,
  });
  const protocolService = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '10001',
          type: 10,
          subType: 1018,
          statusName: '',
        }),
      },
    },
    {
      nt: { sendOidbPacket: vi.fn(async () => Buffer.from(protocolReply)), sendPacket },
      resolvePid: () => 1,
    },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  expect(await protocolService.confirmSelfStatus({ status: 10, extStatus: 2017 })).toBe(true);
  await protocolService.getOnlineStatus('u_self', { localOnly: true });
  expect(sendPacket).not.toHaveBeenCalled();
  await expect(protocolService.getOnlineStatus('u_self')).resolves.toMatchObject({
    displayStatus: '在线 - 日行万里12927步',
    statusDetail: '日行万里12927步',
    steps: { count: 12927, wording: '日行万里12927步' },
  });
  expect(sendPacket).toHaveBeenCalledTimes(1);
  expect(sendPacket.mock.calls[0]?.[1]).toBe(GetUserStep.cmd);

  const dbSendPacket = vi.fn(async () => stepReply);
  const dbService = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '10001',
          type: 10,
          subType: 2017,
          statusName: '',
        }),
      },
    },
    {
      nt: { sendOidbPacket: vi.fn(), sendPacket: dbSendPacket },
      resolvePid: () => 1,
    },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );
  const local = await dbService.getOnlineStatus('u_self');
  expect(dbSendPacket).not.toHaveBeenCalled();
  expect(local).toMatchObject({ subTypeName: '今日步数', displayStatus: '在线 - 今日步数' });
  expect(local?.steps).toBeUndefined();
});

it('批量在线状态：上线查询一次，协议快照优先并透出同屏/状态更新时间元数据', async () => {
  const reply = encode(GetContactOnlineStatusList.respSchema, {
    uid: 'u_self',
    field2: 30,
    field3: 1,
    entries: [
      {
        uid: 'u_peer',
        status: 11,
        statusText: '手机在线',
        statusUpdate: { timestamp: 100 },
        sameScreenOnline: 1,
        lastOnlineAt: 200,
      },
      { uid: 'u_off', status: 20, field22: 1 },
    ],
    field100: 1,
    field101: 400,
  });
  const sendOidbPacket = vi.fn(async () => Buffer.from(reply));
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async () => null,
        listUserOnlineStatuses: async () => [
          {
            uid: 'u_db',
            uin: '10002',
            type: 10,
            subType: 0,
            statusName: '电脑在线',
          },
        ],
      },
    },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 1 },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
  );

  await Promise.all([service.primeOnlineStatusList(), service.primeOnlineStatusList()]);
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);
  expect(sendOidbPacket.mock.calls[0]?.slice(0, 3)).toEqual([1, 0x116d, 1]);

  const overview = await service.getOnlineStatusOverview();
  expect(overview).toMatchObject({
    source: 'protocol',
    queriedAt: expect.any(Number),
    entries: [
      {
        uid: 'u_peer',
        status: 10,
        statusLabel: '在线',
        statusText: '手机在线',
        statusUpdatedAt: 100,
        lastOnlineAt: 200,
        sameScreenOnline: true,
      },
      { uid: 'u_off', status: 20, statusLabel: '离线', sameScreenOnline: false },
    ],
  });
  await expect(service.getContactOnlineStatusMeta('u_peer')).resolves.toEqual({
    sameScreenOnline: true,
    statusUpdatedAt: 100,
    lastOnlineAt: 200,
    queriedAt: overview.queriedAt,
  });
  await expect(service.getContactOnlineStatusMeta('u_off')).resolves.toMatchObject({
    sameScreenOnline: false,
    queriedAt: overview.queriedAt,
  });
  await expect(service.getContactOnlineStatusMeta('u_missing')).resolves.toBeNull();

  // 同 pid 冷却期内再次 prime 直接复用内存快照，不重复发 0x116D_1。
  await service.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);

  // 显式手动刷新不受冷却限制，正常触发 0x116D_1。
  await service.refreshOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(2);
});

it('批量在线状态：离线或无有效快照时整表回退 misc.db，不合并协议记录', async () => {
  let online = false;
  let pid = 1;
  const reply = encode(GetContactOnlineStatusList.respSchema, {
    uid: 'u_self',
    entries: [{ uid: 'u_peer', status: 10, statusText: '手机在线', sameScreenOnline: 1 }],
  });
  const sendOidbPacket = vi.fn(async () => Buffer.from(reply));
  const dbRows = [
    { uid: 'u_db', uin: '10002', type: 11, subType: 0, statusName: '手机在线' },
    { uid: 'u_db2', uin: '10003', type: 20, subType: 0, statusName: '' },
  ];
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async () => null,
        listUserOnlineStatuses: async () => dbRows,
      },
    },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => pid },
    { uid: 'u_self', uin: '10001', isOnline: () => online },
  );

  await expect(service.getOnlineStatusOverview()).resolves.toEqual({
    source: 'database',
    entries: [
      { uid: 'u_db', uin: '10002', status: 10, statusLabel: '在线', statusText: '手机在线' },
      { uid: 'u_db2', uin: '10003', status: 20, statusLabel: '离线' },
    ],
  });
  await expect(service.primeOnlineStatusList()).resolves.toBeUndefined();
  expect(sendOidbPacket).not.toHaveBeenCalled();

  online = true;
  const protocol = await service.refreshOnlineStatusList();
  expect(protocol.source).toBe('protocol');
  expect(protocol.entries.map((entry) => entry.uid)).toEqual(['u_peer']);
  await expect(service.getOnlineStatusOverview()).resolves.toEqual(protocol);

  pid = 2;
  const fallback = await service.getOnlineStatusOverview();
  expect(fallback.source).toBe('database');
  expect(fallback.entries.map((entry) => entry.uid)).toEqual(['u_db', 'u_db2']);
  await expect(service.getContactOnlineStatusMeta('u_peer')).resolves.toBeNull();
});

it('好友自定义状态补查缓存 15 分钟且换 PID 失效，localOnly 跳过线上 0x116c_1', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-12-29T06:00:00Z'));
    let pid = 2;
    const sendOidbPacket = vi.fn(async () =>
      Buffer.from('0a06755f70656572100b50d00f720512036e6577', 'hex'),
    );
    const service = new OnlineStatusService(
      {
        misc: {
          getUserOnlineStatus: async (uid) => ({
            uid,
            uin: '2',
            type: 10,
            subType: 2000,
            statusName: '在线 -',
          }),
        },
      },
      { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => pid },
      { uid: 'u_self', uin: '1', isOnline: () => true },
    );

    const localOnly = await service.getOnlineStatus('u_peer', { localOnly: true });
    expect(localOnly?.displayStatus).toBe('在线');
    expect(sendOidbPacket).not.toHaveBeenCalled();

    const first = await service.getOnlineStatus('u_peer');
    expect(first?.displayStatus).toBe('在线 - new');
    expect(sendOidbPacket).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(14 * 60_000 + 59_000);
    await service.getOnlineStatus('u_peer');
    expect(sendOidbPacket).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    await service.getOnlineStatus('u_peer');
    expect(sendOidbPacket).toHaveBeenCalledTimes(2);

    pid = 3;
    await service.getOnlineStatus('u_peer');
    expect(sendOidbPacket).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it('批量在线状态：同 pid 磁盘快照在冷却期内跨重启复用，换 pid 或超期后重拉，仅落非敏感字段', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-11T00:00:00Z'));
  const dir = makeTempDir();
  const cacheFilePath = join(dir, 'online-status.json');
  const cooldownStore = new AutoOnlineCooldownStore({ uin: '10001', now: () => Date.now() });

  const reply = encode(GetContactOnlineStatusList.respSchema, {
    uid: 'u_self',
    entries: [
      {
        uid: 'u_peer',
        status: 11,
        statusText: '手机在线',
        statusUpdate: { timestamp: 100 },
        sameScreenOnline: 1,
        lastOnlineAt: 200,
      },
    ],
  });
  let observedOrigin: string | null = null;
  const sendOidbPacket = vi.fn(async () => {
    observedOrigin = currentOnlineRequestOrigin();
    return Buffer.from(reply);
  });

  const makeService = (pid: number) =>
    new OnlineStatusService(
      {
        misc: {
          getUserOnlineStatus: async () => null,
          listUserOnlineStatuses: async () => [],
        },
      },
      { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => pid },
      { uid: 'u_self', uin: '10001', isOnline: () => true },
      undefined,
      { cacheFilePath, cooldownStore, primeCooldownMs: 15 * 60 * 1000 },
    );

  const first = makeService(42);
  await first.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);
  expect(observedOrigin).toBe('auto');
  expect(cooldownStore.isCoolingDown(42, 'online-status-prime', 15 * 60 * 1000)).toBe(true);

  const persisted = JSON.parse(readFileSync(cacheFilePath, 'utf-8')) as Record<string, unknown>;
  expect(Object.keys(persisted).sort()).toEqual(['fetchedAt', 'items', 'pid', 'uin', 'version']);
  expect(persisted).toMatchObject({ version: 1, uin: '10001', pid: 42 });

  // 重启新建实例、同 pid 且在 15 分钟内：直接从磁盘回填内存，0 次 0x116D_1
  vi.setSystemTime(Date.now() + 5 * 60 * 1000);
  const restarted = makeService(42);
  await restarted.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);
  const overview = await restarted.getOnlineStatusOverview();
  expect(overview.source).toBe('protocol');
  expect(overview.entries[0]?.uid).toBe('u_peer');

  // 换 pid 后不复用旧快照，重新拉取
  const newPidService = makeService(99);
  await newPidService.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(2);

  // 超出冷却期且磁盘快照损坏时容错重拉
  vi.setSystemTime(Date.now() + 16 * 60 * 1000);
  writeFileSync(cacheFilePath, '{corrupt', 'utf-8');
  const afterExpiry = makeService(99);
  await afterExpiry.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(3);
});

it('批量在线状态：prime 命中冷却或熔断静默降级，显式 refresh 按 user 穿透并更新磁盘快照', async () => {
  const dir = makeTempDir();
  const cacheFilePath = join(dir, 'online-status.json');
  const now = 10_000_000;
  const cooldownStore = new AutoOnlineCooldownStore({ uin: '10001', now: () => now });
  const breaker = new AutoOnlineCircuitBreaker({ uin: '10001', maxEvents: 0, now: () => now });

  const reply = encode(GetContactOnlineStatusList.respSchema, {
    uid: 'u_self',
    entries: [{ uid: 'u_peer', status: 10, statusText: '电脑在线', sameScreenOnline: 1 }],
  });
  let observedOrigin: string | null = null;
  const rawNt = {
    sendOidbPacket: vi.fn(async () => {
      observedOrigin = currentOnlineRequestOrigin();
      return Buffer.from(reply);
    }),
    sendPacket: vi.fn(),
  };
  const wrappedNt = wrapNativeWithAutoCircuitBreaker(rawNt, breaker, () => 42);
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async () => null,
        listUserOnlineStatuses: async () => [
          { uid: 'u_db', uin: '10002', type: 10, subType: 0, statusName: '本地在线' },
        ],
      },
    },
    { nt: wrappedNt, resolvePid: () => 42 },
    { uid: 'u_self', uin: '10001', isOnline: () => true },
    undefined,
    { cacheFilePath, cooldownStore, primeCooldownMs: 15 * 60 * 1000 },
  );

  // 1) 冷却命中直接跳过
  cooldownStore.record(42, 'online-status-prime');
  await expect(service.primeOnlineStatusList()).resolves.toBeUndefined();
  expect(rawNt.sendOidbPacket).not.toHaveBeenCalled();

  // 2) 清掉冷却后命中熔断：prime 静默降级，总览回退本地库
  cooldownStore.clear();
  await expect(service.primeOnlineStatusList()).resolves.toBeUndefined();
  expect(rawNt.sendOidbPacket).not.toHaveBeenCalled();
  expect((await service.getOnlineStatusOverview()).source).toBe('database');

  // 3) 两个手动刷新同时等到预热熔断，只发一次 user 请求，双方都拿到结果。
  const [, refreshed, joined] = await Promise.all([
    service.primeOnlineStatusList(),
    service.refreshOnlineStatusList(),
    service.refreshOnlineStatusList(),
  ]);
  expect(joined).toEqual(refreshed);
  expect(rawNt.sendOidbPacket).toHaveBeenCalledTimes(1);
  expect(observedOrigin).toBe('user');
  expect(refreshed.source).toBe('protocol');
  expect(JSON.parse(readFileSync(cacheFilePath, 'utf-8'))).toMatchObject({
    version: 1,
    uin: '10001',
    pid: 42,
  });
});

it('同轮上线合并预热，手动刷新仍可用，复用 PID 时拒收旧轮迟到结果', async () => {
  let generation = 1;
  const reply = (uid: string) =>
    Buffer.from(
      encode(GetContactOnlineStatusList.respSchema, {
        uid: 'u_self',
        entries: [{ uid, status: 10, statusText: '在线' }],
      }),
    );
  const sendOidbPacket = vi.fn(async () => reply('u_first'));
  const service = new OnlineStatusService(
    { misc: { getUserOnlineStatus: async () => null } },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 1 },
    { uid: 'u_self', uin: '10001', isOnline: () => true, generation: () => generation },
  );
  await service.primeOnlineStatusList();
  await service.primeOnlineStatusList();
  expect(sendOidbPacket).toHaveBeenCalledTimes(1);
  const late = Promise.withResolvers<Buffer<ArrayBuffer>>();
  sendOidbPacket.mockImplementationOnce(() => late.promise);
  const refresh = service.refreshOnlineStatusList();
  generation++;
  expect((await service.getOnlineStatusOverview()).source).toBe('database');
  sendOidbPacket.mockResolvedValueOnce(reply('u_new'));
  await service.primeOnlineStatusList();
  late.resolve(reply('u_old'));
  await expect(refresh).rejects.toThrow('丢弃');
  expect(sendOidbPacket).toHaveBeenCalledTimes(3);
  expect((await service.getOnlineStatusOverview()).entries.map((item) => item.uid)).toEqual([
    'u_new',
  ]);
});

it('自定义状态补查受限后尊重 Retry-After，同账号换一个好友也不重试', async () => {
  const sendOidbPacket = vi
    .fn()
    .mockRejectedValueOnce({ kind: 'rate-limit', retryAfterMs: 120000 })
    .mockResolvedValue(Buffer.from('0a06755f70656572100b50d00f720512036e6577', 'hex'));
  const service = new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '2',
          type: 10,
          subType: 2000,
          statusName: '在线 -',
        }),
      },
    },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 2 },
    { uid: 'u_self', uin: '1', isOnline: () => true },
  );
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  try {
    expect((await service.getOnlineStatus('u_other'))?.displayStatus).toBe('在线');
    now.mockReturnValue(70_001);
    expect((await service.getOnlineStatus('u_peer'))?.displayStatus).toBe('在线');
    expect(sendOidbPacket).toHaveBeenCalledTimes(1);
    now.mockReturnValue(130_002);
    expect((await service.getOnlineStatus('u_peer'))?.displayStatus).toBe('在线 - new');
    expect(sendOidbPacket).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it('本人状态的读回与缓存均绑定在线周期，即使进程号不变也丢弃旧结果', async () => {
  let generation = 1;
  const reply = Buffer.from('0a06755f73656c66101e', 'hex');
  const sendOidbPacket = vi
    .fn()
    .mockImplementationOnce(async () => {
      generation++;
      return reply;
    })
    .mockResolvedValue(reply);
  const local = vi.fn(async (uid: string) => ({
    uid,
    uin: '1',
    type: 10,
    subType: 0,
    statusName: '',
  }));
  const service = new OnlineStatusService(
    { misc: { getUserOnlineStatus: local } },
    { nt: { sendOidbPacket, sendPacket: vi.fn() }, resolvePid: () => 2 },
    { uid: 'u_self', uin: '1', isOnline: () => true, generation: () => generation },
  );
  expect(await service.confirmSelfStatus({ status: 30 })).toBe(false);
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(10);
  expect(await service.confirmSelfStatus({ status: 30 })).toBe(true);
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(30);
  generation++;
  local.mockRejectedValueOnce(new Error('local offline'));
  await expect(service.getOnlineStatus('u_self')).rejects.toThrow('local offline');
  expect((await service.getOnlineStatus('u_self'))?.type).toBe(10);
  expect(sendOidbPacket).toHaveBeenCalledTimes(2);
});

function optionalContactStatus(uin: string, statusName: string, generation = () => 1) {
  return new OnlineStatusService(
    {
      misc: {
        getUserOnlineStatus: async (uid) => ({
          uid,
          uin: '20002',
          type: 10,
          subType: 2000,
          statusName,
        }),
      },
    },
    { nt: { sendOidbPacket: vi.fn(), sendPacket: vi.fn() }, resolvePid: () => 42 },
    { uid: 'self-' + uin, uin, isOnline: () => true, generation },
  );
}

it('实时状态查询合并同轮并发，并与好友列表共享服务器等待时间', async () => {
  const service = optionalContactStatus('71008', '在线');
  const live = vi.spyOn(GetUserOnlineStatus, 'invoke').mockResolvedValue(null);
  try {
    await Promise.all([service.fetchOnlineStatus(71008), service.fetchOnlineStatus(71008)]);
    expect(live).toHaveBeenCalledOnce();
    live.mockRejectedValueOnce({ status: 429, retryAfterMs: 120000 });
    await expect(service.fetchOnlineStatus(71008)).rejects.toMatchObject({ status: 429 });
    await expect(service.refreshOnlineStatusList()).rejects.toMatchObject({ kind: 'rate-limit' });
    await expect(service.confirmSelfStatus({ status: 30 })).rejects.toMatchObject({
      kind: 'rate-limit',
    });
  } finally {
    live.mockRestore();
  }
});

it('联系人已有可用状态名时整页均不补查，保留本地正文', async () => {
  const detail = vi.spyOn(GetContactOnlineStatus, 'invoke').mockResolvedValue(null);
  try {
    const service = optionalContactStatus('71001', '在线 - 读书');
    const rows = await Promise.all(
      Array.from({ length: 300 }, (_, i) => service.getOnlineStatus('friend-' + i)),
    );
    expect(rows.every((row) => row?.displayStatus === '在线 - 读书')).toBe(true);
    expect(detail).not.toHaveBeenCalled();
  } finally {
    detail.mockRestore();
  }
});

it('自定义状态复用同账号同轮新鲜的汇总正文，过期或重新上线后不复用', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  let generation = 1;
  const service = optionalContactStatus('71002', '在线 -', () => generation);
  const list = vi.spyOn(GetContactOnlineStatusList, 'invoke').mockResolvedValue([
    {
      uid: 'friend',
      status: 10,
      sameScreenOnline: false,
      customStatus: { text: '汇总文字', faceId: 0, faceType: 0 },
    },
  ]);
  const detail = vi.spyOn(GetContactOnlineStatus, 'invoke').mockResolvedValue(null);
  try {
    await service.primeOnlineStatusList();
    expect((await service.getOnlineStatus('friend'))?.customStatus?.text).toBe('汇总文字');
    expect(detail).not.toHaveBeenCalled();
    now.mockReturnValue(1_800_000_060_000);
    await service.getOnlineStatus('friend');
    expect(detail).toHaveBeenCalledOnce();
    await service.refreshOnlineStatusList();
    generation++;
    await service.getOnlineStatus('friend');
    expect(detail).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    list.mockRestore();
    detail.mockRestore();
  }
});

it('账号内批量状态明确拒绝后单项补查也暂停，重建服务不提前恢复，其他账号独立', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const list = vi
    .spyOn(GetContactOnlineStatusList, 'invoke')
    .mockRejectedValue({ status: 429, retryAfterMs: 120_000 });
  const detail = vi.spyOn(GetContactOnlineStatus, 'invoke').mockResolvedValue(null);
  try {
    const first = optionalContactStatus('71003', '在线 -');
    await expect(first.primeOnlineStatusList()).rejects.toMatchObject({ status: 429 });
    await first.getOnlineStatus('peer-1');
    const reopened = optionalContactStatus('71003', '在线 -');
    await reopened.getOnlineStatus('peer-2');
    expect(detail).not.toHaveBeenCalled();
    await optionalContactStatus('71004', '在线 -').getOnlineStatus('peer-2');
    expect(detail).toHaveBeenCalledOnce();
    now.mockReturnValue(1_800_000_119_999);
    await reopened.getOnlineStatus('peer-3');
    expect(detail).toHaveBeenCalledOnce();
    now.mockReturnValue(1_800_000_120_000);
    await reopened.getOnlineStatus('peer-3');
    expect(detail).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    list.mockRestore();
    detail.mockRestore();
  }
});

it('联系人等待正在读取的汇总，只使用同一目标且在线、有正文的自定义状态', async () => {
  const batch =
    Promise.withResolvers<Awaited<ReturnType<typeof GetContactOnlineStatusList.invoke>>>();
  const list = vi.spyOn(GetContactOnlineStatusList, 'invoke').mockReturnValue(batch.promise);
  const detail = vi.spyOn(GetContactOnlineStatus, 'invoke').mockResolvedValue(null);
  const service = optionalContactStatus('71005', '在线 -');
  const row = (uid: string, status: number, text: string) => ({
    uid,
    status,
    sameScreenOnline: false,
    customStatus: { text, faceType: 0, faceId: 0 },
  });
  try {
    const pending = service.primeOnlineStatusList();
    const hit = service.getOnlineStatus('friend');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(detail).not.toHaveBeenCalled();
    batch.resolve([
      row('friend', 10, '汇总'),
      row('offline', 20, '旧文字'),
      row('placeholder', 10, '\u200b\ufffc'),
    ]);
    await pending;
    expect((await hit)?.customStatus?.text).toBe('汇总');
    expect(detail).not.toHaveBeenCalled();
    for (const uid of ['absent', 'offline', 'placeholder']) await service.getOnlineStatus(uid);
    expect(detail.mock.calls.map((args) => args[2])).toEqual(['absent', 'offline', 'placeholder']);
    expect(list).toHaveBeenCalledOnce();
  } finally {
    list.mockRestore();
    detail.mockRestore();
  }
});
