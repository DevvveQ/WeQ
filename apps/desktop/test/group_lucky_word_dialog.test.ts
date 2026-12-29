// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupLuckyWordDialog } from '../src/renderer/src/components/GroupLuckyWordDialog';
import { useDialog } from '../src/renderer/src/components/Dialog.shared';

const rpc = vi.hoisted(() => ({
  list: vi.fn(),
  equip: vi.fn(),
  draw: vi.fn(),
  setting: vi.fn(),
  invalidate: vi.fn(),
  toastPush: vi.fn(),
}));

vi.mock('../src/renderer/src/hooks/useQQWriteSession', () => ({
  useQQWriteSession: () => ({
    binding: { expectedAccountUin: '10001', expectedAccountConfigId: 'cfg-1' },
    available: true,
    availabilityPending: false,
  }),
}));

const toastApi = { push: rpc.toastPush };
vi.mock('../src/renderer/src/components/Toast.shared', () => ({
  useToastApi: () => toastApi,
}));

vi.mock('../src/renderer/src/components/ProfileDetailSurface', () => ({
  ProfileDetailSurface: ({ children }: { children: ReactNode }) => h('div', null, children),
}));

vi.mock('../src/renderer/src/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      account: { qqActions: { luckyWordList: { invalidate: rpc.invalidate } } },
    }),
  },
  client: {
    account: {
      qqActions: {
        luckyWordList: { query: rpc.list },
        luckyWordEquip: { mutate: rpc.equip },
        luckyWordDraw: { mutate: rpc.draw },
        luckyWordSetting: { mutate: rpc.setting },
      },
    },
  },
}));

const sampleWords = [
  {
    word: { wordId: '101', wording: '万事胜意', desc: '顺心如意', charCount: 4 },
    lightUp: { litCharCount: 2 },
  },
  {
    word: { wordId: '102', wording: '一路生花', desc: '美好随行', charCount: 4 },
    lightUp: { litCharCount: 4 },
  },
];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useDialog.getState().close();
  rpc.list.mockReset();
  rpc.equip.mockReset();
  rpc.draw.mockReset();
  rpc.setting.mockReset();
  rpc.invalidate.mockReset();
  rpc.toastPush.mockReset();
});

afterEach(() => {
  useDialog.getState().close();
  vi.unstubAllGlobals();
});

async function mountDialog() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      h(GroupLuckyWordDialog, {
        groupCode: '12345',
        groupName: '测试群',
        onClose: vi.fn(),
      }),
    );
  });
  return {
    host,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('GroupLuckyWordDialog 权限与标准控件交互（拍板 3A）', () => {
  it('普通成员置灰「设为群默认幸运字符」与「关闭群幸运字符」并明确标注仅群主或管理员可修改', async () => {
    rpc.list.mockResolvedValue({
      equipped: {
        ...sampleWords[0]!,
        chosenNick: '群友',
        chosenUin: '20001',
        chosenTime: 1730000000,
      },
      words: sampleWords,
      closed: false,
      memberPrivilege: 0,
      canManage: false,
      nextPos: 0,
    });
    const view = await mountDialog();
    try {
      const secondRow = [
        ...view.host.querySelectorAll<HTMLButtonElement>('.weq-lucky-word-row'),
      ][1]!;
      await act(async () => secondRow.click());

      const equipBtn = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '设为群默认幸运字符',
      )!;
      const disableBtn = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '关闭群幸运字符',
      )!;
      expect(equipBtn.disabled).toBe(true);
      expect(equipBtn.className).toContain('weq-set-btn-primary');
      expect(disableBtn.disabled).toBe(true);
      expect(disableBtn.className).toContain('weq-set-btn');
      const hints = view.host.querySelectorAll('.weq-lucky-word-perm-hint');
      expect(hints).toHaveLength(1);
      expect(hints[0]?.textContent).toBe('仅群主或管理员可修改');
    } finally {
      view.close();
    }
  });

  it('未启用态普通成员置灰「启用群幸运字符」并展示权限提示', async () => {
    rpc.list.mockResolvedValue({
      equipped: null,
      words: [],
      closed: true,
      memberPrivilege: 0,
      canManage: false,
      nextPos: 0,
    });
    const view = await mountDialog();
    try {
      const enableBtn = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '启用群幸运字符',
      )!;
      expect(enableBtn.disabled).toBe(true);
      expect(enableBtn.className).toContain('weq-set-btn-primary');
      expect(view.host.textContent).toContain('仅群主或管理员可修改');
    } finally {
      view.close();
    }
  });

  it('角色刚变动导致服务端返回 FORBIDDEN 时，走标准 useDialog.showInfo 而不弹出自定义抽卡遮罩', async () => {
    rpc.list.mockResolvedValue({
      equipped: {
        ...sampleWords[0]!,
        chosenNick: '群友',
        chosenUin: '20001',
        chosenTime: 1730000000,
      },
      words: sampleWords,
      closed: false,
      memberPrivilege: 2,
      canManage: true,
      nextPos: 0,
    });
    rpc.equip.mockRejectedValueOnce(
      Object.assign(new Error('只有群主或管理员才能修改群幸运字符'), {
        data: { code: 'FORBIDDEN' },
      }),
    );
    const view = await mountDialog();
    try {
      const secondRow = [
        ...view.host.querySelectorAll<HTMLButtonElement>('.weq-lucky-word-row'),
      ][1]!;
      await act(async () => secondRow.click());
      const equipBtn = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '设为群默认幸运字符',
      )!;
      expect(equipBtn.disabled).toBe(false);

      await act(async () => equipBtn.click());
      expect(view.host.querySelector('.weq-lucky-word-draw-overlay')).toBeNull();
      expect(useDialog.getState().current).toMatchObject({
        tone: 'info',
        title: '无法修改群幸运字符',
        message: '只有群主或管理员才能修改群幸运字符',
      });
    } finally {
      view.close();
    }
  });
});
