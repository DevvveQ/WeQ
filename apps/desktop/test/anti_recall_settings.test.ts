import { act, createElement as h, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AntiRecallDialog } from '../src/renderer/src/components/AntiRecallDialog';
import { normalizeNotificationEvents } from '@weq/service/notification-settings';
import { acceptAccountState, bindAccountState } from '../src/renderer/src/lib/clientPreferences';
import { DialogHost } from '../src/renderer/src/components/Dialog';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';
import { useAppLock } from '../src/renderer/src/state/lock';
import { useViewState } from '../src/renderer/src/state/view';
import type { AntiRecallStatus } from '@weq/service';

const fixture = vi.hoisted(() => ({
  status: {
    enabled: true,
    mode: 'selected',
    notifyEnabled: true,
    qqRunning: true,
    installed: [{ name: 'weq_anti_recall_group', table: 'group_msg_table' }],
    targets: [{ kind: 'group', id: '20001' }],
    notifyTargets: ['group:20001'],
  } as AntiRecallStatus,
  staticPc: false,
  listeners: new Set<() => void>(),
  saves: vi.fn(),
  queryOptions: new Map<string, { enabled?: boolean }>(),
  recordsError: false,
  currentSource: true,
  freshSnapshots: false,
  emptyConversations: false,
  accountRecords: {} as Record<string, Record<string, unknown>>,
  accountRevision: 1,
}));
vi.mock('../src/renderer/src/trpc/client', () => {
  const proxy = (path: string[] = []): unknown =>
    new Proxy(() => proxy(path), {
      get: (_target, key) => {
        if (key === 'useQuery')
          return (_input: unknown, options: { enabled?: boolean }) => {
            const name = path.at(-1)!;
            fixture.queryOptions.set(name, options);
            const status = useSyncExternalStore(
              (listener) => {
                fixture.listeners.add(listener);
                return () => fixture.listeners.delete(listener);
              },
              () => fixture.status,
            );
            return {
              data:
                name === 'getStatus'
                  ? fixture.freshSnapshots
                    ? {
                        ...status,
                        targets: status.targets.map((target) => ({ ...target })),
                        notifyTargets: [...status.notifyTargets],
                      }
                    : status
                  : name === 'getSettings'
                    ? { notificationEvents: normalizeNotificationEvents(undefined) }
                    : name === 'getAccountConfig'
                      ? {
                          static: fixture.staticPc,
                          mobile: false,
                          uin: 'synthetic',
                          configId: 'live',
                        }
                      : name === 'listConversations'
                        ? fixture.emptyConversations
                          ? []
                          : [
                              {
                                chatType: 'KCHATTYPEGROUP',
                                targetUid: '20001',
                                targetUin: '20001',
                                targetDisplayName: '合成群',
                              },
                            ]
                        : name === 'listRecallConversations'
                          ? fixture.recordsError
                            ? undefined
                            : [{ kind: 'group', conv: '20001', count: 2, lastTs: 1 }]
                          : undefined,
              error:
                name === 'listRecallConversations' && fixture.recordsError
                  ? new Error('合成目录读取失败')
                  : null,
              isLoading: false,
              isFetching: false,
              refetch: vi.fn(),
            };
          };
        if (key === 'useMutation')
          return () => ({
            isLoading: false,
            mutateAsync: async (input: object) => {
              const pending = fixture.saves(path.at(-1), input);
              if (pending) return pending;
              return {
                ...fixture.status,
                ...(path.at(-1) === 'setTargets'
                  ? { targets: Reflect.get(input, 'targets') }
                  : path.at(-1) === 'setNotify'
                    ? {
                        notifyTargets:
                          Reflect.get(input, 'targets') ?? fixture.status.notifyTargets,
                      }
                    : input),
              };
            },
          });
        if (key === 'mutate')
          return async (input: Record<string, unknown>) => {
            fixture.saves(path.at(-1), input);
            if (path.at(-1) === 'accountPatch') {
              const namespace = String(input.namespace);
              fixture.accountRecords[namespace] = {
                ...fixture.accountRecords[namespace],
                ...(input.values as Record<string, unknown>),
              };
              return {
                revision: ++fixture.accountRevision,
                values: {},
                records: structuredClone(fixture.accountRecords),
              };
            }
            return {};
          };
        if (key === 'setData')
          return (_input: unknown, value: typeof fixture.status) => {
            fixture.status = value;
            for (const notify of fixture.listeners) notify();
          };
        return proxy([...path, String(key)]);
      },
    });
  return { trpc: proxy(), client: proxy() };
});

beforeEach(() => {
  useViewState.setState({ openedUin: 'synthetic' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', new Storage());
  fixture.saves.mockReset();
  fixture.recordsError = false;
  fixture.staticPc = false;
  fixture.currentSource = true;
  fixture.freshSnapshots = false;
  fixture.emptyConversations = false;
  fixture.accountRecords = {};
  fixture.accountRevision = 1;
  fixture.queryOptions.clear();
  const binding = { expectedAccountUin: 'synthetic', expectedAccountConfigId: 'live' };
  bindAccountState(binding);
  acceptAccountState({ revision: 1, values: {}, records: {} }, binding);
  fixture.status = {
    enabled: true,
    mode: 'selected',
    notifyEnabled: true,
    qqRunning: true,
    installed: [{ name: 'weq_anti_recall_group', table: 'group_msg_table' }],
    databaseRules: {
      state: 'installed',
      byKind: { group: 'installed', c2c: 'none', dataline: 'none' },
    },
    targets: [{ kind: 'group', id: '20001' }],
    notifyTargets: ['group:20001'],
  };
});
afterEach(() => {
  bindAccountState(null);
  useViewState.setState({ openedUin: null });
  useAppLock.setState({ locked: false });
  useDialog.setState({ current: null });
  vi.unstubAllGlobals();
});
function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const close = vi.fn();
  function View() {
    const [details, setDetails] = useState(false);
    return h(
      'div',
      null,
      h('input', { 'aria-label': '底层设置草稿', defaultValue: '保留' }),
      h(AntiRecallDialog, {
        embedded: true,
        onClose: close,
        onOpenRecalls: () => setDetails(true),
        onCloseRecalls: () => setDetails(false),
        isCurrentSource: () => fixture.currentSource,
        recallDetails: details ? h('input', { 'aria-label': '合成撤回消息筛选' }) : null,
      }),
      h(DialogHost),
    );
  }
  const render = () => act(() => root.render(h(View)));
  render();
  return {
    host,
    close,
    render,
    dispose: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}
const click = (name: string) =>
  act(() =>
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(
        (button) =>
          button.textContent?.trim() === name || button.getAttribute('aria-label') === name,
      )!
      .click(),
  );

describe('页内防撤回摘要与按需工具', () => {
  it('同值状态更换数组引用不会反复重建选择或导致无限渲染', () => {
    fixture.freshSnapshots = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = mount();
    try {
      f.render();
      f.render();
      expect(error).not.toHaveBeenCalled();
    } finally {
      f.dispose();
      error.mockRestore();
    }
  });
  it('已保存但不在近期列表的群选择不会在保存时误写成私聊', async () => {
    fixture.emptyConversations = true;
    const f = mount();
    try {
      click('编辑启用防撤回的会话');
      await act(async () => click('保存选择'));
      expect(fixture.saves).toHaveBeenCalledWith('setTargets', {
        targets: [{ kind: 'group', id: '20001' }],
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
      });
    } finally {
      f.dispose();
    }
  });
  it('四档设置与独立范围直接可见，初始不读会话或记录目录', () => {
    const f = mount();
    try {
      expect(f.host.querySelector('[role="tablist"]')).toBeNull();
      expect(f.host.querySelector('[aria-label="防撤回保护范围"]')).not.toBeNull();
      expect(
        f.host.querySelectorAll('[aria-label="防撤回方式"] button[role="radio"]'),
      ).toHaveLength(4);
      expect(f.host.querySelector('[aria-label="撤回时通知我"]')).toBeNull();
      expect(
        f.host.querySelector('button[role="combobox"][aria-label="撤回提醒通知方式"]'),
      ).not.toBeNull();
      expect(f.host.textContent).toContain('选择提醒会话');
      expect(f.host.querySelector('.weq-set-picker')).toBeNull();
      expect(fixture.queryOptions.get('listConversations')?.enabled).toBe(false);
      expect(fixture.queryOptions.get('listRecallConversations')?.enabled).toBe(false);
      expect(f.host.textContent).toContain('数据库规则已安装');
      expect(f.host.textContent).not.toContain('重启 QQ');
    } finally {
      f.dispose();
    }
  });
  it('只读档关闭时仍显示遗留规则，不显示正在卸载', () => {
    fixture.status = {
      ...fixture.status,
      enabled: false,
      databaseReadOnly: true,
      triggerNotice: { state: 'residual', action: 'remove' },
      triggerRevision: 1,
      databaseRules: {
        state: 'residual',
        byKind: { group: 'residual', c2c: 'none', dataline: 'none' },
      },
    };
    const f = mount();
    try {
      expect(f.host.querySelector('[role="status"]')?.textContent).toContain(
        '数据库仍有防撤回规则',
      );
      expect(f.host.textContent).toContain('切换到可写档位后可移除旧规则');
      expect(f.host.textContent).not.toContain('正在卸');
      expect(
        f.host.querySelector<HTMLButtonElement>('.weq-ar-trigger-warning button')?.disabled,
      ).toBe(true);
    } finally {
      f.dispose();
    }
  });
  it.each([
    { state: 'missing', action: 'install', label: '安装触发器' },
    { state: 'residual', action: 'remove', label: '移除触发器' },
  ] as const)(
    '警告卡位于模式上方，点击 $label 才发起绑定数据源的操作',
    async ({ state, action, label }) => {
      fixture.status = {
        ...fixture.status,
        triggerNotice: { state, action } as NonNullable<AntiRecallStatus['triggerNotice']>,
        triggerRevision: 2,
      };
      const f = mount();
      try {
        const card = f.host.querySelector('.weq-ar-trigger-warning')!;
        expect(card.nextElementSibling?.querySelector('[aria-label="防撤回方式"]')).not.toBeNull();
        expect(fixture.saves).not.toHaveBeenCalled();
        fixture.saves.mockResolvedValueOnce({ ...fixture.status, triggerNotice: null });
        await act(async () => click(label));
        expect(fixture.saves).toHaveBeenCalledWith('applyTriggers', {
          action,
          expectedRevision: 2,
          expectedAccountUin: 'synthetic',
          expectedAccountConfigId: 'live',
        });
        expect(f.host.querySelector('.weq-ar-trigger-warning')).toBeNull();
      } finally {
        f.dispose();
      }
    },
  );
  it.each([true, false])('切换灰条为 %s 时立即按当前账号和版本重写触发器', async (recallTip) => {
    fixture.status = { ...fixture.status, triggerRevision: 3, recallTip: !recallTip };
    const f = mount();
    try {
      fixture.saves.mockResolvedValueOnce({ ...fixture.status, recallTip });
      await act(async () =>
        f.host.querySelector<HTMLButtonElement>('[aria-label="拦截后显示灰条"]')!.click(),
      );
      expect(fixture.saves).toHaveBeenCalledWith('applyTriggers', {
        action: 'install',
        recallTip,
        expectedRevision: 3,
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
      });
    } finally {
      f.dispose();
    }
  });
  it('数据库模式下可关闭本人自撤的拦截，切换时立即重写触发器', async () => {
    fixture.status = {
      ...fixture.status,
      method: 'database',
      triggerRevision: 7,
      exemptSelfRecall: false,
    };
    const f = mount();
    try {
      const toggle = f.host.querySelector<HTMLButtonElement>(
        '[aria-label="不拦截自己撤回的消息"]',
      )!;
      expect(toggle).not.toBeNull();
      expect(f.host.textContent).toContain('仅影响你本人撤回自己发出的消息');
      fixture.saves.mockResolvedValueOnce({ ...fixture.status, exemptSelfRecall: true });
      await act(async () => toggle.click());
      expect(fixture.saves).toHaveBeenCalledWith('applyTriggers', {
        action: 'install',
        exemptSelfRecall: true,
        expectedRevision: 7,
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
      });
    } finally {
      f.dispose();
    }
  });
  it('非数据库模式不显示「不拦截自己撤回的消息」', () => {
    fixture.status = { ...fixture.status, method: 'weq' };
    const f = mount();
    try {
      expect(f.host.querySelector('[aria-label="不拦截自己撤回的消息"]')).toBeNull();
    } finally {
      f.dispose();
    }
  });
  it('目录和详情在同一模态切换，返回保留目录，Escape 关闭后归还焦点与设置草稿', () => {
    const f = mount();
    try {
      const draft = f.host.querySelector('input')!;
      const trigger = [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === '查看撤回记录',
      )!;
      act(() => {
        draft.value = '未保存';
        trigger.focus();
        trigger.click();
      });
      const modal = document.querySelector('.weq-tool-modal');
      expect(modal).not.toBeNull();
      const directory = document.querySelector<HTMLElement>('.weq-ar-directory')!;
      act(() => {
        directory.scrollTop = 83;
        directory.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      act(() => document.querySelector<HTMLButtonElement>('.weq-ar-record')!.click());
      expect(document.querySelectorAll('.weq-tool-modal')).toHaveLength(1);
      expect(document.querySelector('.weq-tool-modal')).toBe(modal);
      expect(document.querySelector('[aria-label="合成撤回消息筛选"]')).not.toBeNull();
      expect(document.activeElement?.getAttribute('aria-label')).toBe('合成撤回消息筛选');
      click('返回会话目录');
      expect(document.querySelector('.weq-ar-record')).not.toBeNull();
      expect(directory.scrollTop).toBe(83);
      expect(document.activeElement?.className).toBe('weq-ar-record');
      act(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(document.querySelector('.weq-tool-modal')).toBeNull();
      expect(f.close).not.toHaveBeenCalled();
      expect(draft.value).toBe('未保存');
      expect(document.activeElement).toBe(trigger);
    } finally {
      f.dispose();
    }
  });
  it('页内选择保护会话后，未保存关闭必须确认', async () => {
    const f = mount();
    try {
      click('编辑启用防撤回的会话');
      click('清空');
      act(() =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      );
      expect(useDialog.getState().current?.title).toBe('放弃未保存的修改？');
      await act(async () => click('继续编辑'));
      expect(document.querySelector('.weq-tool-modal')).not.toBeNull();
      await act(async () => click('保存选择'));
      expect(fixture.saves).toHaveBeenCalledWith('setTargets', {
        targets: [],
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
      });
    } finally {
      f.dispose();
    }
  });
  it('防撤回未配置提醒范围时默认全部适用会话，点击选择提醒会话接入统一范围设置', async () => {
    fixture.status = { ...fixture.status, notifyTargets: [] };
    const f = mount();
    try {
      expect(f.host.textContent).toContain('当前提醒范围为「全部适用会话」。');
      click('选择提醒会话');
      const modal = document.querySelector('.weq-tool-modal')!;
      expect(modal).not.toBeNull();
      expect(f.close).not.toHaveBeenCalled();
      const allMode = [...modal.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (button) => button.textContent === '全部适用会话',
      )!;
      expect(allMode.getAttribute('aria-checked')).toBe('true');
      const selectedMode = [...modal.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (button) => button.textContent === '指定会话',
      )!;
      act(() => selectedMode.click());
      expect(modal.querySelector('.weq-exp-row')?.getAttribute('aria-pressed')).toBe('false');
      await act(async () => click('保存选择'));
      expect(fixture.saves).toHaveBeenCalledWith('accountPatch', {
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
        namespace: 'notifications',
        seed: false,
        values: { recall: { mode: 'selected', targets: [] } },
      });
      expect(f.host.textContent).toContain('未选择会话时不会发送撤回提醒。');
      expect(fixture.status.notifyEnabled).toBe(true);
    } finally {
      f.dispose();
    }
  });
  it('兼容旧撤回提醒名单并同步「通知与提醒」保存的范围变更', async () => {
    const f = mount();
    try {
      expect(f.host.textContent).toContain('当前账号已选择 1 个提醒会话。');
      click('选择提醒会话');
      const modal = document.querySelector('.weq-tool-modal')!;
      expect(modal.querySelector('.weq-exp-row')?.getAttribute('aria-pressed')).toBe('true');
      click('清空');
      await act(async () => click('保存选择'));
      expect(fixture.saves).toHaveBeenCalledWith('accountPatch', {
        expectedAccountUin: 'synthetic',
        expectedAccountConfigId: 'live',
        namespace: 'notifications',
        seed: false,
        values: { recall: { mode: 'selected', targets: [] } },
      });
      expect(f.host.textContent).toContain('未选择会话时不会发送撤回提醒。');
      act(() =>
        acceptAccountState(
          {
            revision: ++fixture.accountRevision,
            values: {},
            records: { notifications: { recall: { mode: 'nonMuted', targets: [] } } },
          },
          { expectedAccountUin: 'synthetic', expectedAccountConfigId: 'live' },
        ),
      );
      expect(f.host.textContent).toContain('当前提醒范围为「非免打扰会话」。');
    } finally {
      f.dispose();
    }
  });
  it('静态 PC 快照限制、读取错误和锁屏都不能误当空记录或保留敏感工具', () => {
    fixture.staticPc = true;
    fixture.recordsError = true;
    const f = mount();
    try {
      const scopeOff = f.host.querySelector<HTMLButtonElement>(
        '[aria-label="防撤回方式"] button[value="off"]',
      )!;
      const scopeSelected = [...f.host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (button) => button.textContent === '指定会话',
      )!;
      expect(scopeSelected.disabled).toBe(false);
      expect(scopeOff.disabled).toBe(false);
      expect(f.host.textContent).toContain('离线快照');
      click('查看撤回记录');
      expect(document.querySelector('.weq-tool-modal [role="alert"]')?.textContent).toContain(
        '合成目录读取失败',
      );
      act(() => useAppLock.setState({ locked: true }));
      expect(document.querySelector('.weq-tool-modal')).toBeNull();
    } finally {
      f.dispose();
    }
  });
  it('来源变化后不发起旧动作，已有操作的迟到返回也不覆盖新来源状态', async () => {
    const f = mount();
    let resolve!: (value: typeof fixture.status) => void;
    fixture.saves.mockReturnValueOnce(
      new Promise<typeof fixture.status>((yes) => {
        resolve = yes;
      }),
    );
    try {
      const original = fixture.status;
      act(() =>
        f.host
          .querySelector<HTMLButtonElement>('[aria-label="防撤回方式"] button[value="off"]')!
          .click(),
      );
      expect(fixture.saves).toHaveBeenCalledWith('setMethod', { method: 'off' });
      fixture.currentSource = false;
      await act(async () => resolve({ ...original, enabled: false, mode: 'selected' }));
      expect(fixture.status).toBe(original);
      act(() =>
        f.host
          .querySelector<HTMLButtonElement>('[aria-label="防撤回方式"] button[value="off"]')!
          .click(),
      );
      expect(fixture.saves).toHaveBeenCalledTimes(1);
    } finally {
      f.dispose();
    }
  });
});
