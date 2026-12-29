import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { GroupStatsReport } from '@weq/service';
import { GroupBotFilterSummary } from '../src/renderer/src/components/GroupBotFilterSummary';

const base: NonNullable<GroupStatsReport['botFilter']> = {
  excluded: 4,
  duplicates: 4,
  conflicts: 2,
  candidates: 1,
  bySource: { 'third-party': 1, xiaoq: 1, 'ai-agent': 1, 'official-other': 1 },
  unavailable: [],
};
function label(summary: typeof base) {
  const host = document.createElement('section');
  host.innerHTML = renderToStaticMarkup(createElement(GroupBotFilterSummary, { summary }));
  return host.textContent;
}

it('重复副本单列，未知来源和证据冲突分别说明', () => {
  const text = label({ ...base, excluded: 6, bySource: { ...base.bySource, 'unknown-bot': 2 } });
  expect(text).toContain('合并重复副本 4 条');
  expect(text).toContain(
    '排除 6 条（第三方机器人 1 条、小Q 1 条、AI 智能体 1 条、其他官方机器人 1 条、未知来源候选 2 条）',
  );
  expect(text).toContain('保留候选消息 1 条');
  expect(text).toContain('保留证据冲突的消息 2 条');
});

it('仅在有对应数据时说明身份和时间缺失', () => {
  expect(label(base)).not.toContain('当前资料');
  const text = label({
    ...base,
    unavailable: ['profile', 'group', 'message'],
    profileOnly: { excluded: 2, unknownJoinTime: 1 },
    withoutSender: 2,
    withoutTime: 1,
    beforeJoin: 3,
  });
  expect(text).toContain('本地资料、群成员身份、离线消息标记不可用');
  expect(text).toContain('仅凭当前资料排除 2 条，其中 1 条无法核对入群时间');
  expect(text).toContain('入群前或时间不明的消息 3 条');
  expect(text).toContain('2 条缺少发送者');
  expect(text).toContain('1 条缺少时间');
});
