// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountConfig, HostBridge, UserConfig } from '@weq/service';
import {
  DEVELOPMENT_DRESS_FLAG,
  configureDevelopmentDressTools,
  dismissDevelopmentDressCliFlag,
} from '../../../packages/service/src/common/development_dress';
import { bootstrapRouter } from '../src/main/ipc/routers/bootstrap';
import { dressupRouter } from '../src/main/ipc/routers/dressup';
import { emojiPanelRouter } from '../src/main/ipc/routers/emoji_panel';
import { marketEmojiRouter } from '../src/main/ipc/routers/market_emoji';
import { setMarketCatalogReader } from '../src/main/market_catalog';

const state = vi.hoisted(() => ({
  manifest: {
    bubbles: [],
    fonts: [],
    widgets: [],
    activeBubble: 11,
    activeFont: 22,
    activeWidget: 33,
    scope: 'all',
    background: 'custom',
    backgroundFile: '/synthetic/background.png',
    widgetId: '',
    backgroundOpacity: 0.7,
  },
  active: vi.fn(),
  scope: vi.fn(),
  installBubble: vi.fn(async () => ({ itemId: 11 })),
  installFont: vi.fn(async () => ({ itemId: 22 })),
  installWidget: vi.fn(async () => ({ itemId: 33 })),
  homeDress: undefined as AccountConfig['homeDress'],
  online: false,
  bubble: vi.fn(() => ({ itemId: 99 })),
  fetchBubble: vi.fn(),
  fetchFont: vi.fn(),
  resolvePendantAnimation: vi.fn(),
  searchDress: vi.fn(),
  resolve: vi.fn(),
  key: vi.fn(async () => ({ key: 'synthetic-key' })),
  start: vi.fn(),
  userConfig: {} as UserConfig,
  dressToolsEnabled: false,
}));
vi.mock('../src/main/context/app_context', () => {
  const services = {
    accountConfig: {
      getRecord: () => ({
        configId: 'synthetic',
        homeDress: state.homeDress,
        qqOnline: state.online,
        qqPid: state.online ? 123 : undefined,
      }),
      setHomeDress: (dress: AccountConfig['homeDress']) => {
        state.homeDress = dress;
      },
    },
    dressInstall: {
      read: () => state.manifest,
      messageBubble: () => undefined,
      indexResources: () => [],
      localBubble: state.bubble,
      fetchBubble: state.fetchBubble,
      fetchFont: state.fetchFont,
      resolvePendantAnimation: state.resolvePendantAnimation,
      installBubble: state.installBubble,
      installFont: state.installFont,
      installWidget: state.installWidget,
      setActive: state.active,
      setScope: state.scope,
    },
    webQuery: { searchDress: state.searchDress },
    msgDecoration: { resolve: state.resolve },
    emoji: {
      getMarketPackKey: state.key,
      listMarketPackages: async () => [
        {
          packId: '123',
          name: 'QQ 表情包',
          summary: '',
          addTime: 1,
          sizeInfoJson: '',
          coverHash: 'fedcba9876543210fedcba9876543210',
        },
      ],
      getMarketPackItems: async (packId: string) => ({
        packId,
        name: '商城表情包',
        summary: '',
        count: 1,
        source: 'online',
        items: [{ hash: '0123456789abcdef0123456789abcdef', name: '合成表情' }],
      }),
      getMarketFace: async (_packId: string, _hash: string, localOnly?: boolean) =>
        localOnly ? null : '/synthetic/emoji.gif',
      getMarketPackImage: async () => null,
    },
    exportManager: { startMarketPackDownload: state.start },
  };
  return {
    getAppContext: () => ({
      services,
      bootstrap: {
        userConfig: {
          read: () => state.userConfig,
          write: (patch: Partial<UserConfig>) => {
            state.userConfig = { ...state.userConfig, ...patch };
          },
          getSetting: (key: string) =>
            key === 'dressToolsEnabled' ? state.dressToolsEnabled : undefined,
          setSettings: (patch: Record<string, unknown>) => {
            if (typeof patch.dressToolsEnabled === 'boolean')
              state.dressToolsEnabled = patch.dressToolsEnabled;
            return { dressToolsEnabled: state.dressToolsEnabled };
          },
        },
      },
    }),
    requireBootstrap: () => ({
      userConfig: {
        getSetting: (key: string) =>
          key === 'dressToolsEnabled' ? state.dressToolsEnabled : undefined,
        getSharedPreference: () => ({ installedFonts: [8915] }),
        setSettings: (patch: Record<string, unknown>) => {
          if (typeof patch.dressToolsEnabled === 'boolean')
            state.dressToolsEnabled = patch.dressToolsEnabled;
          return {
            dressToolsEnabled: state.dressToolsEnabled,
            composerFont: patch.composerFont ?? { choice: 'default', size: 'none' },
          };
        },
      },
    }),
    accountEventBus: { emit: vi.fn(), on: vi.fn(), off: vi.fn() },
  };
});
const argv = process.argv;
beforeEach(() => {
  vi.clearAllMocks();
  state.homeDress = undefined;
  state.online = false;
  state.userConfig = {};
  state.dressToolsEnabled = false;
  configureDevelopmentDressTools(() => state.dressToolsEnabled);
  dismissDevelopmentDressCliFlag(false);
  vi.stubEnv('NODE_ENV', 'development');
  process.argv = [...argv, DEVELOPMENT_DRESS_FLAG];
});
afterEach(() => {
  process.argv = argv;
  configureDevelopmentDressTools(null);
  dismissDevelopmentDressCliFlag(false);
  setMarketCatalogReader(() => null);
  vi.unstubAllEnvs();
});
function callers(packaged: boolean) {
  const host = { isPackaged: () => packaged } as HostBridge;
  return {
    bootstrap: bootstrapRouter.createCaller({ host }),
    dress: dressupRouter.createCaller({ host }),
    market: marketEmojiRouter.createCaller({ host }),
    emojiPanel: emojiPanelRouter.createCaller({ host }),
  };
}

it('正式宿主未启用高级装扮工具时，放开本地换肤与目录浏览，仅拒绝下载、密钥与群字体工具', async () => {
  const { dress, market } = callers(true);
  setMarketCatalogReader(() => ({
    version: 'fixture',
    entries: [{ id: '123', name: '商城表情包', mark: '', feeType: 'free' }],
  }));

  // 本地换肤与只读目录在普通模式可用
  expect((await dress.rank({ kind: 'bubble' })).items.length).toBeGreaterThan(0);
  await dress.installBubble({ itemId: 11 });
  await dress.installFont({ itemId: 22 });
  await dress.installWidget({ itemId: 33 });
  await dress.setActive({ kind: 'bubble', itemId: 11 });
  await dress.setScope({ scope: 'all' });
  await dress.setCallBackground({ itemId: 44 });
  expect((await market.searchCatalog({ keyword: '商城' })).entries).toHaveLength(1);
  expect(state.active).toHaveBeenCalledWith('bubble', 11);

  // 下载、显式密钥查询与群字体移除受开关保护
  const blocked = [
    () => dress.removeComposerFont({ itemId: 22 }),
    () => dress.saveMsgDecoration({ bubbleId: 11 }),
    () =>
      dress.download({
        kind: 'bubble',
        items: [{ itemId: 11, name: 'synthetic' }],
      }),
    () => market.getPackKey({ packId: '123', timestamp: 123456 }),
    () => market.downloadPackToLocal({ packId: '123' }),
    () => market.startDownload({ packs: [{ id: '123', name: 'synthetic' }] }),
    () => market.downloadImage({ packId: '123', hash: 'abcdef123456', name: 'synthetic' }),
  ];
  for (const operation of blocked) await expect(operation()).rejects.toThrow('未启用');
  expect(state.key).not.toHaveBeenCalled();
  expect(state.start).not.toHaveBeenCalled();
});

it('离线精确查找装扮 ID，也能解析榜单外素材，但不启用装扮', async () => {
  const { dress } = callers(false);
  const ranked = (await dress.rank({ kind: 'bubble' })).items[0]!;
  await expect(dress.search({ kind: 'bubble', keyword: ` #${ranked.itemId} ` })).resolves.toEqual({
    items: [ranked],
    total: 1,
  });
  expect(state.fetchBubble).not.toHaveBeenCalled();

  const id = 0xff00_002a;
  state.fetchFont.mockResolvedValueOnce({ itemId: id });
  await expect(dress.search({ kind: 'font', keyword: String(id) })).resolves.toMatchObject({
    items: [{ appId: 5, itemId: id, name: '' }],
    total: 1,
  });
  expect(state.fetchFont).toHaveBeenCalledWith(id);
  await expect(dress.search({ kind: 'widget', keyword: String(id) })).resolves.toEqual({
    items: [],
    total: 0,
  });
  expect(state.resolvePendantAnimation).toHaveBeenCalledWith(id);
  await expect(dress.search({ kind: 'font', keyword: '4294967296' })).resolves.toEqual({
    items: [],
    total: 0,
  });
  expect(state.fetchFont).toHaveBeenCalledTimes(1);
  await expect(dress.search({ kind: 'font', keyword: '手写体' })).rejects.toThrow('登录');
  expect(state.active).not.toHaveBeenCalled();
  expect(state.searchDress).not.toHaveBeenCalled();
});

it('通话背景的 ID 搜索只接受同类别、同 ID 且有素材的结果', async () => {
  const { dress } = callers(false);
  state.online = true;
  const id = 0xff00_002a;
  const videoUrl = 'https://example.test/background.mp4';
  state.searchDress.mockResolvedValueOnce({
    items: [
      { appId: 17, itemId: id + 1, videoUrl },
      { appId: 4, itemId: id, videoUrl },
      { appId: 17, itemId: id },
    ],
    total: 3,
  });
  await expect(dress.search({ kind: 'callbg', keyword: String(id) })).resolves.toEqual({
    items: [],
    total: 0,
  });
  const exact = { appId: 17, itemId: id, videoUrl };
  state.searchDress.mockResolvedValueOnce({ items: [exact], total: 1 });
  await expect(dress.search({ kind: 'callbg', keyword: `#${id}` })).resolves.toEqual({
    items: [exact],
    total: 1,
  });
  expect(state.searchDress).toHaveBeenLastCalledWith(17, String(id), 0);
});

it('普通模式可查目录、删除 QQ 来源的表情包并重新添加到输入框', async () => {
  const { market, emojiPanel } = callers(true);
  setMarketCatalogReader(() => ({
    version: 'fixture',
    entries: [{ id: '123', name: '商城表情包', mark: '', feeType: 'free' }],
  }));
  expect((await market.searchCatalog({ composer: true })).entries.map(({ id }) => id)).toEqual([
    '123',
  ]);
  expect(await emojiPanel.marketPackages()).toMatchObject([
    { name: 'QQ 表情包', coverHash: 'fedcba9876543210fedcba9876543210' },
  ]);
  await market.removeComposerPack({ packId: '123' });
  expect(await emojiPanel.marketPackages()).toEqual([]);
  expect(await market.listPackages()).toMatchObject([{ packId: '123', name: 'QQ 表情包' }]);

  await expect(market.addComposerPack({ packId: '123' })).resolves.toEqual({ cached: 1, total: 1 });
  expect(await emojiPanel.marketPackages()).toMatchObject([
    { name: '商城表情包', coverHash: '0123456789abcdef0123456789abcdef' },
  ]);
  expect(state.userConfig.hiddenComposerMarketPackIds).toEqual([]);
  await market.removeComposerPack({ packId: '123' });
  expect(await emojiPanel.marketPackages()).toEqual([]);
  expect(state.userConfig.composerMarketPacks).toEqual([]);
});

it('普通模式保留已生效的本地装扮与背景状态，不再强制清零', async () => {
  const { dress } = callers(true);
  const result = await dress.getState();
  expect(result.manifest).toMatchObject({
    activeBubble: 11,
    activeFont: 22,
    activeWidget: 33,
    background: 'custom',
    backgroundOpacity: 0.7,
  });
  expect(await dress.resolveMsgDecoration({ bubbleId: 99, localOnly: true })).toEqual({
    bubble: { itemId: 99 },
    font: null,
    widget: null,
  });
  expect(state.resolve).not.toHaveBeenCalled();
});

it('本机配置为 true 时正式版也放行密钥工具，关闭后立即拦截', async () => {
  const { market } = callers(true);
  await expect(market.getPackKey({ packId: '123' })).rejects.toThrow('未启用');
  state.dressToolsEnabled = true;
  expect(await market.getPackKey({ packId: '123' })).toEqual({ key: 'synthetic-key' });
  expect(state.key).toHaveBeenCalledWith('123', undefined);
  state.dressToolsEnabled = false;
  await expect(market.getPackKey({ packId: '123' })).rejects.toThrow('未启用');
});

it('开发宿主携带参数开启密钥工具，未携带且未配置时拦截', async () => {
  const { dress, market } = callers(false);
  process.argv = argv;
  await expect(market.getPackKey({ packId: '123' })).rejects.toThrow('未启用');
  process.argv = [...argv, DEVELOPMENT_DRESS_FLAG];
  expect((await dress.getState()).manifest.activeBubble).toBe(11);
  expect(await market.getPackKey({ packId: '123' })).toEqual({ key: 'synthetic-key' });
  expect(state.key).toHaveBeenCalledWith('123', undefined);
});

it('未取得 QQ 装扮快照时仍可用目录里的通话背景', async () => {
  const { dress } = callers(false);
  const imageUrl = 'https://example.test/background.jpg';
  const videoUrl = 'https://example.test/background.mp4';
  await dress.setCallBackground({ itemId: 44, name: '通话背景', imageUrl, videoUrl });
  expect(state.homeDress?.callBgCheckedAt).toBeGreaterThan(0);
  expect((await dress.getState()).own).toMatchObject({
    callBgId: 44,
    callBgName: '通话背景',
    callBgUrl: imageUrl,
    callBgVideoUrl: videoUrl,
  });
  await dress.setCallBackground({ itemId: 0 });
  expect((await dress.getState()).own).toMatchObject({
    callBgId: 0,
    callBgUrl: '',
    callBgVideoUrl: '',
  });
});

it('聚合开关在正式版只能关不能开，且同时拦截群聊任意字体与大小字', async () => {
  const { bootstrap } = callers(true);
  expect(await bootstrap.getDevelopmentFeatures()).toMatchObject({
    dressTools: false,
    dressToolsCanEnable: false,
  });
  await expect(bootstrap.setDressToolsEnabled({ enabled: true })).rejects.toThrow(
    '正式版不支持开启',
  );
  await expect(bootstrap.setComposerFont({ choice: 8915 })).rejects.toThrow('未启用');
  await expect(bootstrap.setComposerFont({ size: 'mixed' })).rejects.toThrow('未启用');

  // 本机配置已开启时，正式版放行并允许通过接口关闭
  state.dressToolsEnabled = true;
  expect(await bootstrap.getDevelopmentFeatures()).toMatchObject({
    dressTools: true,
    dressToolsCanEnable: false,
  });
  expect(await bootstrap.setComposerFont({ size: 'mixed' })).toMatchObject({ size: 'mixed' });
  expect(await bootstrap.setComposerFont({ choice: 8915 })).toMatchObject({ choice: 8915 });
  expect(await bootstrap.setDressToolsEnabled({ enabled: false })).toMatchObject({
    enabled: false,
    dressTools: false,
    dressToolsCanEnable: false,
  });
  await expect(bootstrap.setComposerFont({ size: 'mixed' })).rejects.toThrow('未启用');
});

it('开发态可自由开关高级装扮工具，显式关闭后会立即覆盖开发启动参数', async () => {
  const { bootstrap } = callers(false);
  expect(await bootstrap.getDevelopmentFeatures()).toMatchObject({
    dressTools: true,
    dressToolsCanEnable: true,
  });
  expect(await bootstrap.setDressToolsEnabled({ enabled: false })).toMatchObject({
    enabled: false,
    dressTools: false,
    dressToolsCanEnable: true,
  });
  expect(await bootstrap.setDressToolsEnabled({ enabled: true })).toMatchObject({
    enabled: true,
    dressTools: true,
    dressToolsCanEnable: true,
  });

  const remoteBootstrap = bootstrapRouter.createCaller({
    host: { isPackaged: () => false, remoteClient: true } as HostBridge,
  });
  expect(await remoteBootstrap.getDevelopmentFeatures()).toMatchObject({
    dressToolsCanEnable: false,
  });
  await expect(remoteBootstrap.setDressToolsEnabled({ enabled: false })).rejects.toThrow(
    '远程客户端不支持修改',
  );
});
