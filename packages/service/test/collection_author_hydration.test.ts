import type { AccountSession } from '@weq/account';
import type { CollectionItem } from '@weq/db';
import { describe, expect, it, vi } from 'vitest';
import { CollectionService } from '../src/account/collection';

function makeItem(
  cid: string,
  author: CollectionItem['author'],
  text = `收藏正文 ${cid}`,
): CollectionItem {
  return {
    cid,
    type: 1,
    kind: 'text',
    createTime: 100,
    modifyTime: 100,
    collectTime: 100,
    author,
    summary: { textSummary: { text } },
  };
}

describe('CollectionService 作者昵称批量补全', () => {
  it('按 remark > nick > groupCard > strId > numId 优先级批量补全并覆盖列表、详情与本地搜索', async () => {
    const items: CollectionItem[] = [
      makeItem('c-remark', { uid: 'u_remark', numId: 10001n, strId: 'qid_remark' }),
      makeItem('c-nick', { numId: 10002n, strId: '' }),
      makeItem('c-group', { uid: 'u_group', numId: 10003n, groupId: 88888n, groupName: '测试群' }),
      makeItem('c-strid', { numId: 10004n, strId: '公众号来源' }),
      makeItem('c-numid', { numId: 10005n, strId: '' }),
      makeItem('c-empty', null),
    ];

    const memberNamesByUids = vi.fn(async () => [
      { uid: 'u_remark', nick: '原昵称', remark: '好友备注' },
    ]);
    const namesByUins = vi.fn(async () => ({
      '10001': { uid: 'u_remark', nick: '原昵称', remark: '好友备注' },
      '10002': { uid: 'u_nick', nick: '仅资料昵称', remark: '' },
    }));
    const getMembersByUids = vi.fn(async () => [
      { groupCode: 88888n, uid: 'u_group', uin: 10003n, card: '群名片称呼', nick: '群成员昵称' },
    ]);
    const getMembersByUins = vi.fn(async () => []);

    const session = {
      context: { uin: '99999' },
      collection: {
        listAll: vi.fn(async (limit: number, offset: number) =>
          items.slice(offset, offset + limit),
        ),
        getByCid: vi.fn(async (cid: string) => items.find((it) => it.cid === cid) ?? null),
        cachedContentByCids: vi.fn(async () => new Map()),
        hasLocalList: vi.fn(async () => true),
      },
      profileInfo: { memberNamesByUids, namesByUins },
      groupMembers: { getMembersByUids, getMembersByUins },
    } as unknown as AccountSession;

    const service = new CollectionService(
      {} as ConstructorParameters<typeof CollectionService>[0],
      session,
      () => 0,
    );

    const page = await service.listCollectionsFromDb(50, 0);
    expect(page.items.map((it) => [it.cid, it.author?.name ?? ''])).toEqual([
      ['c-remark', '好友备注'],
      ['c-nick', '仅资料昵称'],
      ['c-group', '群名片称呼'],
      ['c-strid', '公众号来源'],
      ['c-numid', '10005'],
      ['c-empty', ''],
    ]);
    // 批量各只查询一次，且不因已命中 profileInfo 的条目多查群成员
    expect(memberNamesByUids).toHaveBeenCalledOnce();
    expect(namesByUins).toHaveBeenCalledOnce();
    expect(getMembersByUids).toHaveBeenCalledWith(88888n, ['u_group']);
    expect(getMembersByUins).not.toHaveBeenCalled();

    // 详情读取也补全作者名
    const detail = await service.readCachedDetail('c-nick');
    expect(detail?.author?.name).toBe('仅资料昵称');
    const localItem = await service.readLocalItem('c-group');
    expect(localItem?.author?.name).toBe('群名片称呼');

    // 本地搜索可直接按补全后的备注/昵称/群名片命中
    const byRemark = await service.searchLocal('好友备注', 10, 0);
    expect(byRemark.items.map((hit) => hit.cid)).toEqual(['c-remark']);
    expect(byRemark.items[0]?.sourceName).toBe('好友备注');

    const byGroupCard = await service.searchLocal('群名片称呼', 10, 0);
    expect(byGroupCard.items.map((hit) => hit.cid)).toEqual(['c-group']);
    expect(byGroupCard.items[0]?.sourceName).toBe('群名片称呼 / 测试群');
  });

  it('资料库或群成员表查询报错时不阻塞收藏主链路，平稳回退到 strId 或 numId', async () => {
    const items: CollectionItem[] = [
      makeItem('c-1', { uid: 'u_1', numId: 20001n, groupId: 77777n, strId: '原始来源' }),
      makeItem('c-2', { numId: 20002n, strId: '' }),
    ];
    const session = {
      context: { uin: '99999' },
      collection: {
        listAll: vi.fn(async () => items),
        cachedContentByCids: vi.fn(async () => new Map()),
      },
      profileInfo: {
        memberNamesByUids: vi.fn(async () => {
          throw new Error('profile_info unavailable');
        }),
        namesByUins: vi.fn(async () => {
          throw new Error('profile_info unavailable');
        }),
      },
      groupMembers: {
        getMembersByUids: vi.fn(async () => {
          throw new Error('group_member unavailable');
        }),
        getMembersByUins: vi.fn(async () => {
          throw new Error('group_member unavailable');
        }),
      },
    } as unknown as AccountSession;

    const service = new CollectionService(
      {} as ConstructorParameters<typeof CollectionService>[0],
      session,
      () => 0,
    );

    const page = await service.listCollectionsFromDb(10, 0);
    expect(page.items.map((it) => it.author?.name)).toEqual(['原始来源', '20002']);
  });
});
