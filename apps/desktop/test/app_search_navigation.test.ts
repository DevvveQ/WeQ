// @vitest-environment node
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript-ast';
import { describe, expect, it, vi } from 'vitest';
import {
  searchAppEntries,
  type AppSearchEntry,
} from '../src/renderer/src/components/search/appSearchCatalog';
import type { ExportMode } from '../src/renderer/src/views/export/types';
import { resolveWorkspaceFeature } from '../src/renderer/src/lib/workspaceFeature';
import { scopedQzoneRequest } from '../src/renderer/src/lib/qzoneNavigation';

// 执行真实处理器，避免只验证目录目标而漏掉页面状态切换。
function sourceHandler<T>(relative: string, name: string, context: Record<string, unknown>): T {
  const file = new URL(relative, import.meta.url);
  const source = ts.createSourceFile(
    file.pathname,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let handler: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
      handler = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!handler) throw new Error('未找到全局搜索点击处理器');
  const compiled = ts.transpileModule(`export default ${handler.getText(source)}`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports: { default?: T } = {};
  // 处理器闭包引用的页面状态很多（还散落在 useCallback 依赖数组里），
  // 用例只给需要断言的键，其余标识符用空实现兜住，避免逐项追着源码补。
  const sandbox: Record<string | symbol, unknown> = { ...context, exports };
  runInNewContext(
    compiled.outputText,
    new Proxy(sandbox, {
      has: (target, key) => (typeof key === 'string' ? true : key in target),
      get: (target, key) => {
        if (key in target) return target[key as string];
        if (typeof key === 'string' && key in globalThis)
          return (globalThis as unknown as Record<string, unknown>)[key];
        return vi.fn();
      },
      set: (target, key, value) => {
        target[key as string] = value;
        return true;
      },
    }),
  );
  if (!exports.default) throw new Error('未导出全局搜索点击处理器');
  return exports.default;
}

function searchHandler(context: Record<string, unknown>) {
  const openAppSearchEntryNow = sourceHandler<(entry: AppSearchEntry) => void>(
    '../src/renderer/src/views/MainView.tsx',
    'openAppSearchEntryNow',
    context,
  );
  return sourceHandler<(entry: AppSearchEntry) => void>(
    '../src/renderer/src/views/MainView.tsx',
    'openAppSearchEntry',
    {
      settingsNavigation: { navigate: (action: () => void) => action() },
      ...context,
      openAppSearchEntryNow,
    },
  );
}

function navigationContext() {
  return {
    setSearchDismissed: vi.fn(),
    setSearchFocused: vi.fn(),
    setSettingsSearchTarget: vi.fn(),
    setMaintenanceTool: vi.fn(),
    shell: { view: 'home', openPage: vi.fn() },
    developmentDressTools: true,
  };
}

describe('功能搜索实际导航', () => {
  it('群相册可按名称、拼音和稳定 ID 查找并沿用群资源入口', () => {
    for (const query of ['群相册', 'qxc', 'groups.albums']) {
      expect(searchAppEntries(query)[0]).toMatchObject({
        id: 'groups.albums',
        target: { kind: 'group-albums' },
      });
    }
  });

  it('全拼和首字母命中功能与具体设置，命中仍指向现有导航目标', () => {
    for (const keyword of ['sgrl', 'shi guang ri li', 'hhrl', 'hui hua ri li']) {
      expect(searchAppEntries(keyword)).toContainEqual(
        expect.objectContaining({ title: '时光日历', target: { kind: 'view', view: 'calendar' } }),
      );
    }
    expect(searchAppEntries('xgbq')).toContainEqual(
      expect.objectContaining({
        title: '斜杠表情快捷输入',
        target: expect.objectContaining({ kind: 'setting' }),
      }),
    );
  });

  it.each([
    ['当前任务', 'tasks'],
    ['定时任务', 'schedules'],
  ] as const)('按 %s 打开指定任务标签，定时导出继续进入配置', (query, tab) => {
    const messageScope = '10001:source-a';
    const context = {
      ...navigationContext(),
      messageScope,
      messageScopeRef: { current: messageScope },
      setToolSearchRequest: vi.fn(),
    };
    const entry = searchAppEntries(query)[0]!;
    expect(entry.target).toEqual({ kind: 'task-tab', tab });
    searchHandler(context)(entry);
    const update = context.setToolSearchRequest.mock.calls[0]![0];
    expect(update(undefined)).toEqual({
      scope: messageScope,
      tool: 'tasks',
      taskTab: tab,
      revision: 1,
    });
    expect(searchAppEntries('定时导出')[0]?.target).toEqual({
      kind: 'tool',
      tool: 'export',
      exportMode: 'scheduled',
    });
  });
  it.each([
    ['好友动态', 'feeds'],
    ['我的空间', 'posts'],
    ['与我相关', 'related'],
    ['空友爱看', 'public'],
  ] as const)('按 %s 打开空间已有栏目，请求不跨当前数据源', (query, section) => {
    const messageScope = '10001:source-a';
    const context = {
      ...navigationContext(),
      messageScope,
      messageScopeRef: { current: messageScope },
      user: { identityValue: '10001' },
      setArkFeedState: vi.fn(),
      setQzoneSpaceRequest: vi.fn(),
      shell: { switchView: vi.fn() },
    };
    const entry = searchAppEntries(query)[0]!;
    const open = searchHandler(context);
    open(entry);
    expect(context.shell.switchView).toHaveBeenCalledWith('qzone', 'open');
    const request = context.setQzoneSpaceRequest.mock.calls[0]![0];
    expect(request).toMatchObject({
      accountUin: '10001',
      uin: '10001',
      catalog: { section, source: messageScope },
    });
    expect(scopedQzoneRequest(request, messageScope)).toBe(request);
    expect(scopedQzoneRequest(request, '10001:source-b')).toBeNull();
    context.messageScopeRef.current = '10001:source-b';
    open(entry);
    expect(context.shell.switchView).toHaveBeenCalledOnce();
  });

  it('浏览我的空间相册复用原窗口，个人空间相册导出仍进入导出工具', () => {
    const entry = searchAppEntries('浏览我的相册')[0]!;
    const context = {
      ...navigationContext(),
      messageScope: '10001:source-a',
      messageScopeRef: { current: '10001:source-a' },
      setQzoneAlbumOpen: vi.fn(),
    };
    searchHandler(context)(entry);
    expect(context.setQzoneAlbumOpen).toHaveBeenCalledWith(true);
    expect(searchAppEntries('个人空间相册')[0]?.target).toEqual({
      kind: 'tool',
      tool: 'export',
      exportMode: 'qzone',
    });
  });
  it.each([
    ['好友申请', 'friend'],
    ['入群申请', 'group'],
    ['群成员重合', null],
  ] as const)('按 %s 打开对应入口并拦截旧来源结果', (query, notice) => {
    const messageScope = '10001:source-a';
    const openAnalysisWorkspacePage = vi.fn();
    const context = {
      ...navigationContext(),
      messageScope,
      messageScopeRef: { current: messageScope },
      openAnalysisWorkspacePage,
      shell: { openContactNotice: vi.fn(), switchView: vi.fn() },
    };
    const entry = searchAppEntries(query)[0]!;
    const open = searchHandler(context);
    open(entry);
    if (notice) expect(context.shell.openContactNotice).toHaveBeenCalledWith(notice);
    else expect(openAnalysisWorkspacePage).toHaveBeenCalledWith({ section: 'group-intersection' });
    context.messageScopeRef.current = '10001:source-b';
    open(entry);
    expect(context.shell.openContactNotice).toHaveBeenCalledTimes(notice ? 1 : 0);
    expect(openAnalysisWorkspacePage).toHaveBeenCalledTimes(notice ? 0 : 1);
  });

  it('聚合页二级功能（年度报告 / 社交星轨 / 表情包博物馆 / 那年今日）通过全局搜索直达对应子视图', () => {
    const messageScope = '10001:source-a';
    const openAnalysisWorkspacePage = vi.fn();
    const openOverviewCalendarPage = vi.fn();
    const context = {
      ...navigationContext(),
      messageScope,
      messageScopeRef: { current: messageScope },
      openAnalysisWorkspacePage,
      openOverviewCalendarPage,
      shell: { view: 'messages', switchView: vi.fn() },
    };
    const open = searchHandler(context);
    for (const [query, section] of [
      ['年度报告', 'annual'],
      ['社交星轨', 'star-orbit'],
      ['表情包博物馆', 'meme-museum'],
    ] as const) {
      open(searchAppEntries(query)[0]!);
      expect(openAnalysisWorkspacePage).toHaveBeenLastCalledWith({
        section,
        tab: 'create',
      });
    }
    open(searchAppEntries('那年今日')[0]!);
    expect(openOverviewCalendarPage).toHaveBeenCalledWith('', 'on-this-day', undefined);
    open(searchAppEntries('分析与洞察')[0]!);
    expect(openAnalysisWorkspacePage).toHaveBeenLastCalledWith({
      section: 'hub',
      tab: 'create',
      report: null,
    });
  });
  it.each([
    ['全部会话', 'all'],
    ['群助手', 'groupAssistant'],
    ['公众号', 'official'],
    ['服务号', 'service'],
    ['已隐藏会话', 'hidden'],
    ['已删除会话', 'deleted'],
  ] as const)('%s 走原会话视图切换，保留其导航保护', (query, view) => {
    const messageScope = '10001:source-a';
    const context = {
      ...navigationContext(),
      messageScope,
      messageScopeRef: { current: messageScope },
      mobileLayout: false,
      setSurfaceNavigation: vi.fn(),
      setMobileConversationList: vi.fn(),
      switchConversationView: vi.fn(),
      shell: { switchView: vi.fn() },
    };
    const entry = searchAppEntries(query)[0]!;
    expect(entry.target).toEqual({ kind: 'conversation-view', view });
    const open = searchHandler(context);
    open(entry);
    expect(context.switchConversationView).toHaveBeenCalledWith(view);
    expect(context.shell.switchView).toHaveBeenCalledWith('messages', 'detail');
    expect(context.setMobileConversationList).toHaveBeenCalledWith(true);
    context.messageScopeRef.current = '10001:source-b';
    open(entry);
    expect(context.switchConversationView).toHaveBeenCalledOnce();
  });

  it('会话日历打开会话日历独立主视图，入口名不会被当成会话过滤词', () => {
    const openOverviewCalendarPage = vi.fn();
    const context = {
      ...navigationContext(),
      messageScope: '10001:source-a',
      messageScopeRef: { current: '10001:source-a' },
      openOverviewCalendarPage,
      shell: { view: 'home', openPage: vi.fn(), switchView: vi.fn() },
    };
    const entry = searchAppEntries('会话总日历')[0]!;
    expect(entry.id).toBe('messages.calendar');
    expect(entry.target).toEqual({ kind: 'view', view: 'calendar' });
    searchHandler(context)(entry);
    expect(openOverviewCalendarPage).toHaveBeenCalledWith('', 'overview', undefined);
  });
  it('编辑本人资料落在真实编辑页，数据源切换后旧搜索结果不打开新账号的资料', () => {
    const user = { id: 'self:10001', identityValue: '10001', displayName: '本人' };
    const currentScope = { current: '10001:source-a' };
    const context = {
      ...navigationContext(),
      user,
      shell: { view: 'contacts', openContactDetails: vi.fn() },
      setMemberCard: vi.fn(),
      setPrivatePreview: vi.fn(),
      resolveWorkspaceFeature,
      messageScope: currentScope.current,
      messageScopeRef: currentScope,
    };
    const entry = searchAppEntries('编辑本人资料')[0]!;
    expect(entry.id).toBe('contacts.self-profile.edit');
    const open = searchHandler(context);
    open(entry);
    expect(context.shell.openContactDetails).toHaveBeenCalledWith(
      { ...user, createdAt: '' },
      'edit',
    );
    currentScope.current = '10001:source-b';
    open(entry);
    expect(context.shell.openContactDetails).toHaveBeenCalledOnce();
  });
  it.each([
    ['礼物墙', 'giftwall'],
    ['我的资料', undefined],
  ])('%s 直达本人资料，不再打开装扮商城', (query, tab) => {
    const user = { id: 'self:10001', identityValue: '10001', displayName: '本人' };
    const context = {
      ...navigationContext(),
      user,
      shell: { view: 'messages', openContactDetails: vi.fn(), openPage: vi.fn() },
      flushAllDirtyDrafts: vi.fn(),
      setMemberCard: vi.fn(),
      setPrivatePreview: vi.fn(),
    };
    const entry = searchAppEntries(query!)[0]!;
    expect(entry.target).toEqual({ kind: 'self-profile', ...(tab ? { tab } : {}) });
    searchHandler(context)(entry);
    expect(context.shell.openContactDetails).toHaveBeenCalledWith({ ...user, createdAt: '' }, tab);
    expect(context.flushAllDirtyDrafts).toHaveBeenCalledOnce();
    expect(context.shell.openPage).not.toHaveBeenCalled();
  });
  it('导航确认未放行时不切换工具或清除设置现场', () => {
    const context = {
      ...navigationContext(),
      settingsNavigation: { navigate: vi.fn() },
      setToolSearchRequest: vi.fn(),
    };
    searchHandler(context)(searchAppEntries('群文件导出')[0]!);
    expect(context.settingsNavigation.navigate).toHaveBeenCalledOnce();
    expect(context.setToolSearchRequest).not.toHaveBeenCalled();
    expect(context.shell.openPage).not.toHaveBeenCalled();
  });
  it('群搜索进入临时会话时分别保留真实群名和备注，供群名片使用', () => {
    const setTemporaryConversations = vi.fn();
    const jumpToSearchConversation = vi.fn();
    const rememberSearchGroup = sourceHandler<(group: unknown) => void>(
      '../src/renderer/src/views/MainView.tsx',
      'rememberSearchGroup',
      {
        useStableCallback: (callback: unknown) => callback,
        conversations: [],
        hiddenConversationsById: new Map(),
        deletedConversationsById: new Map(),
        setTemporaryConversations,
        groupAvatarSrc: () => null,
        fallbackPreference: {},
      },
    );
    const open = sourceHandler<(hit: unknown) => void>(
      '../src/renderer/src/views/MainView.tsx',
      'openSearchHit',
      {
        useCallback: (callback: unknown) => callback,
        setSearchDismissed: vi.fn(),
        setSearchFocused: vi.fn(),
        isContentSearchHit: () => false,
        isGeneratedSearchHit: () => false,
        rememberSearchGroup,
        jumpToSearchConversation,
        centerWindowOnSeq: vi.fn(),
        pushToast: vi.fn(),
        shell: {},
        searchQuery: '',
        user: { identityValue: '10001' },
      },
    );
    open({ category: 'group', groupCode: '20001', name: '真实群名', remark: '群备注' });
    expect(setTemporaryConversations).toHaveBeenCalledOnce();
    const update = setTemporaryConversations.mock.calls[0]![0];
    expect(update({})['20001'].conversation.group).toMatchObject({
      name: '真实群名',
      remark: '群备注',
    });
    expect(jumpToSearchConversation).toHaveBeenCalledWith(
      'group',
      '20001',
      undefined,
      undefined,
      false,
      undefined,
    );
  });

  it('导出请求直达归档与导出独立页并携带具体种类，重复点击仍有新的 revision', () => {
    const setArchiveExportRequest = vi.fn();
    const switchView = vi.fn();
    searchHandler({
      ...navigationContext(),
      shell: { view: 'home', openPage: vi.fn(), switchView },
      setArchiveExportRequest,
      messageScope: 'fixture',
    })(searchAppEntries('群文件导出')[0]!);
    expect(switchView).toHaveBeenCalledWith('export', 'open');
    const update = setArchiveExportRequest.mock.calls[0]![0];
    expect(update({ revision: 5 })).toEqual({
      tab: 'export',
      exportDraft: { mode: 'groupfile', fixedScope: false },
      revision: 6,
    });
  });
  it('搜索拉取漫游消息、导出查看器与分析报告分别直达对应独立页页签', () => {
    const setArchiveExportRequest = vi.fn();
    const openAnalysisWorkspacePage = vi.fn();
    const switchView = vi.fn();
    const open = searchHandler({
      ...navigationContext(),
      shell: { view: 'messages', openPage: vi.fn(), switchView },
      setArchiveExportRequest,
      openAnalysisWorkspacePage,
      messageScope: 'fixture',
    });

    open(searchAppEntries('拉取漫游消息')[0]!);
    expect(switchView).toHaveBeenLastCalledWith('export', 'open');
    expect(setArchiveExportRequest.mock.calls[0]![0](null)).toEqual({
      tab: 'backfill',
      roamingDraft: { targets: [], targetMode: 'select' },
      revision: 1,
    });

    open(searchAppEntries('导出查看器')[0]!);
    expect(switchView).toHaveBeenLastCalledWith('export', 'open');
    expect(setArchiveExportRequest.mock.calls[1]![0]({ revision: 1 })).toEqual({
      tab: 'viewer',
      exportDraft: null,
      revision: 2,
    });

    open(searchAppEntries('分析报告')[0]!);
    expect(openAnalysisWorkspacePage).toHaveBeenCalledWith({
      section: 'targeted',
      tab: 'reports',
    });
  });
  it('素材库提示跳转直达合成独立页并递增素材页签请求，若已弹出独立窗则聚焦独立窗', () => {
    const setMaterialTabRequest = vi.fn();
    const switchView = vi.fn();
    const popupOpen = vi.fn();
    const openInline = searchHandler({
      ...navigationContext(),
      shell: { view: 'messages', openPage: vi.fn(), switchView },
      setMaterialTabRequest,
      compositionWindow: { popup: null, open: popupOpen },
    });
    openInline({
      id: 'messages.composition',
      title: '合成',
      path: '功能',
      keywords: [],
      target: { kind: 'composition', tab: 'material' },
    });
    expect(setMaterialTabRequest).toHaveBeenCalledOnce();
    expect(switchView).toHaveBeenCalledWith('composition', 'open');
    expect(popupOpen).not.toHaveBeenCalled();

    const openPopped = searchHandler({
      ...navigationContext(),
      shell: { view: 'messages', openPage: vi.fn(), switchView: vi.fn() },
      setMaterialTabRequest: vi.fn(),
      compositionWindow: { popup: { closed: false }, open: popupOpen },
    });
    openPopped({
      id: 'messages.composition',
      title: '合成',
      path: '功能',
      keywords: [],
      target: { kind: 'composition', tab: 'material' },
    });
    expect(popupOpen).toHaveBeenCalledOnce();
  });
  it.each(['scheduled', 'groupfile', 'album', 'generated'] as const)(
    '导出工具采用搜索指定的 %s，不沿用当前聊天或旧选区',
    (mode) => {
      const openExport = vi.fn();
      const requestedSelection = { current: { old: true } as unknown };
      const select = sourceHandler<(tool: string, mode?: ExportMode) => void>(
        '../src/renderer/src/components/WorkspaceTools.tsx',
        'select',
        { closeWorkspace: vi.fn(), openExport, requestedSelection },
      );
      select('export', mode);
      expect(openExport).toHaveBeenCalledWith(null, { mode, fixed: false, tab: 'export' });
      expect(requestedSelection.current).toBeNull();
    },
  );
  it('漫游入口清除上一次的固定对象，由使用者在工具内选择', () => {
    const context = {
      closeWorkspace: vi.fn(),
      setRoamingTargets: vi.fn(),
      setRoamingSeed: vi.fn(),
      setTool: vi.fn(),
      setAssistantSettings: vi.fn(),
      setOpen: vi.fn(),
    };
    const select = sourceHandler<(tool: string) => void>(
      '../src/renderer/src/components/WorkspaceTools.tsx',
      'select',
      context,
    );
    select('backfill');
    expect(context.setRoamingTargets).toHaveBeenCalledWith([]);
    expect(context.setRoamingSeed).toHaveBeenCalledOnce();
    expect(context.setTool).toHaveBeenCalledWith('backfill');
    expect(context.setOpen).toHaveBeenCalledWith(true);
  });
  it.each([
    ['商城表情', 'emoji'],
    ['通话背景', 'callbg'],
  ] as const)('%s 重置旧表情包目标并定位 %s 页签', (query, kind) => {
    const context = {
      ...navigationContext(),
      setDressUpTarget: vi.fn(),
    };
    searchHandler(context)(searchAppEntries(query, true)[0]!);
    expect(context.setDressUpTarget).toHaveBeenCalledWith({ kind, revision: expect.any(Number) });
    expect(context.shell.openPage).toHaveBeenCalledWith('dressup');
  });
  it('普通模式下搜索直达也会打开个性装扮并定位目标页签', () => {
    const context = {
      ...navigationContext(),
      developmentDressTools: false,
      setDressUpTarget: vi.fn(),
    };
    searchHandler(context)(searchAppEntries('商城表情', false)[0]!);
    expect(context.setDressUpTarget).toHaveBeenCalledWith({
      kind: 'emoji',
      revision: expect.any(Number),
    });
    expect(context.shell.openPage).toHaveBeenCalledWith('dressup');
  });
  it('设置搜索定位具体设置并打开设置主视图', () => {
    const context = {
      ...navigationContext(),
      setSettingsSection: vi.fn(),
    };
    const entry = searchAppEntries('斜杠表情快捷输入')[0]!;
    expect(entry.target.kind).toBe('setting');
    if (entry.target.kind !== 'setting') throw new Error('未找到设置搜索目标');
    searchHandler(context)(entry);
    expect(context.setSettingsSection).toHaveBeenCalledWith(entry.target.section);
    expect(context.setSettingsSearchTarget).toHaveBeenLastCalledWith({
      section: entry.target.section,
      item: entry.target.item,
      settingId: entry.target.settingId,
      revision: expect.any(Number),
    });
    expect(context.shell.openPage).toHaveBeenCalledWith('settings');
  });
  it('频道私聊切到频道会话视图并进消息页，不沿用旧的消息定位', () => {
    const context = {
      ...navigationContext(),
      changeConversationView: vi.fn(),
      setGuildSearchTarget: vi.fn(),
      shell: { view: 'home', switchView: vi.fn() },
    };
    searchHandler(context)(searchAppEntries('频道私聊')[0]!);
    expect(context.changeConversationView).toHaveBeenCalledWith('guild');
    expect(context.shell.switchView).toHaveBeenCalledWith('messages', 'detail');
    expect(context.setGuildSearchTarget).not.toHaveBeenCalled();
  });
  it.each(['home', 'messages', 'agentlab'])('从 %s 打开克隆目录，清除旧筛选和详情', (view) => {
    const state = {
      view,
      query: '不匹配克隆的旧筛选',
    };
    const context = {
      setSearchDismissed: vi.fn(),
      setSearchFocused: vi.fn(),
      setSettingsSearchTarget: vi.fn(),
      setMaintenanceTool: vi.fn(),
      mobileLayout: false,
      flushAllDirtyDrafts: vi.fn(),
      setSurfaceNavigation: vi.fn(),
      changeConversationView: vi.fn(),
      shell: {
        get view() {
          return state.view;
        },
        setQuery: (query: string) => {
          state.query = query;
        },
        switchView: (next: string) => {
          state.view = next;
        },
      },
    };
    searchHandler(context)(searchAppEntries('克隆')[0]!);
    // 克隆目录是会话视图：清掉旧搜索词、重放页面状态，再切到克隆视图进消息页。
    expect(state).toEqual({ view: 'messages', query: '' });
    expect(context.changeConversationView).toHaveBeenCalledWith('clone');
    expect(context.setSurfaceNavigation).toHaveBeenCalledOnce();
    expect(context.flushAllDirtyDrafts).toHaveBeenCalledOnce();
    expect(context.setSearchDismissed).toHaveBeenCalledWith(true);
  });
});
