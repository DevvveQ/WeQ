import { expect, it, vi } from 'vitest';
import {
  encode,
  message,
  GetContactOnlineStatus,
  GetContactOnlineStatusList,
  GetUserStep,
  resolveSign,
} from '@weqbot/protocol';
import { OnlineStatusService } from '../src/account/online_status';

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

  await service.primeOnlineStatusList();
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
