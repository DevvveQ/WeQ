/**
 * 群聊事件时间筛选、整理范围与状态显示纯函数单测。
 */
import { describe, expect, it } from 'vitest';
import type { GroupEvent, GroupEventsJobSnapshot } from '@weq/service';
import {
  enclosingMinuteInputs,
  eventOverlapsRange,
  formatAutoStatusLine,
  formatCompletedJobSummary,
  formatEventTimePill,
  formatFailureLabel,
  groupEventsByDay,
  resolveComicRequestRange,
  resolveFilterRange,
  resolveOrganizeRange,
  resolveSidebarGroupEventsDisplay,
  sortEventsNewestFirst,
} from '../src/renderer/src/components/GroupEventsDialog.shared';

function makeEvent(id: string, startSec: number, endSec: number): GroupEvent {
  const times = startSec === endSec ? [startSec] : [startSec, endSec];
  return {
    id,
    title: `事件 ${id}`,
    startTime: startSec,
    endTime: endSec,
    progress: '进展',
    conclusion: '',
    participants: [{ uid: 'u1', name: '小艾' }],
    evidence: times.map((time, idx) => ({
      id: `${id}-${idx}`,
      seq: String(idx + 1),
      msgId: String(idx + 1),
      time,
      senderUid: 'u1',
    })),
    segments: [],
    createdAt: startSec * 1000,
    updatedAt: endSec * 1000,
  };
}

// 2026-12-19 05:47:42 北京时间
const NOW_MS = Date.parse('2026-12-19T05:47:42+08:00');
const NOW_SEC = Math.floor(NOW_MS / 1000);
const MIDNIGHT_MS = Date.parse('2026-12-19T00:00:00+08:00');
const MIDNIGHT_SEC = Math.floor(MIDNIGHT_MS / 1000);
const EMPTY = { fromText: '', toText: '' };

describe('浏览筛选与整理范围（北京时间）', () => {
  it('默认全部无边界；今天/昨天按自然日划分，午夜禁止整理今天', () => {
    expect(resolveFilterRange('all', EMPTY, NOW_MS)).toEqual({ kind: 'all' });
    expect(resolveOrganizeRange('24h', EMPTY, NOW_MS)).toMatchObject({
      kind: 'bounded',
      from: NOW_SEC - 86_400,
      to: NOW_SEC,
    });
    expect(resolveOrganizeRange('yesterday', EMPTY, NOW_MS)).toMatchObject({
      kind: 'bounded',
      from: MIDNIGHT_SEC - 86_400,
      to: MIDNIGHT_SEC,
    });
    expect(resolveOrganizeRange('today', EMPTY, MIDNIGHT_MS)).toMatchObject({
      kind: 'invalid',
      error: '今天刚开始，暂无可整理时段',
    });
  });

  it('自定义拒绝空值、起止倒置与未来开始，并截断未来结束与提示超 7 天', () => {
    expect(
      resolveFilterRange('custom', { fromText: '', toText: '2026-12-19T05:00' }, NOW_MS),
    ).toMatchObject({ kind: 'invalid' });
    expect(
      resolveFilterRange(
        'custom',
        { fromText: '2026-12-19T05:00', toText: '2026-12-19T04:00' },
        NOW_MS,
      ),
    ).toMatchObject({ kind: 'invalid', error: '结束时间必须晚于开始时间' });
    expect(
      resolveOrganizeRange(
        'custom',
        { fromText: '2026-12-19T06:00', toText: '2026-12-19T07:00' },
        NOW_MS,
      ),
    ).toMatchObject({ kind: 'invalid', error: '开始时间不能晚于当前时间' });
    expect(
      resolveOrganizeRange(
        'custom',
        { fromText: '2026-12-19T00:00', toText: '2026-12-19T23:59' },
        NOW_MS,
      ),
    ).toMatchObject({ kind: 'bounded', from: MIDNIGHT_SEC, to: NOW_SEC, clampedToNow: true });
    expect(
      resolveOrganizeRange(
        'custom',
        { fromText: '2026-12-01T00:00', toText: '2026-12-15T00:00' },
        NOW_MS,
      ),
    ).toMatchObject({ kind: 'bounded', longSpan: true });
  });

  it('待补缺口按分钟外扩避免丢秒；漫画在全部模式下仅包裹选中事件', () => {
    expect(
      enclosingMinuteInputs(
        Date.parse('2026-12-10T05:12:34+08:00') / 1000,
        Date.parse('2026-12-12T06:18:12+08:00') / 1000,
      ),
    ).toEqual({ fromText: '2026-12-10T05:12', toText: '2026-12-12T06:19' });

    const e1 = makeEvent('a', 1000, 1020);
    const e2 = makeEvent('b', 2000, 2000);
    expect(resolveComicRequestRange({ kind: 'all' }, [e1, e2])).toEqual({ from: 1000, to: 2001 });
    expect(resolveComicRequestRange({ kind: 'all' }, [])).toBeNull();
    expect(resolveComicRequestRange({ kind: 'invalid', error: 'err' }, [e1])).toBeNull();

    const emptyEv: GroupEvent = { ...makeEvent('c', 500, 600), evidence: [] };
    expect(eventOverlapsRange(emptyEv, 550, 700)).toBe(true);
    expect(eventOverlapsRange(emptyEv, 600, 700)).toBe(true);
    expect(eventOverlapsRange(emptyEv, 601, 700)).toBe(false);
  });
});

describe('时间线分组与状态文案', () => {
  it('按 endTime 倒序分组，跨年显示年份，跨天显示起止月日', () => {
    const todayEvt = makeEvent('t', MIDNIGHT_SEC + 3600, MIDNIGHT_SEC + 7200);
    const yestEvt = makeEvent('y', MIDNIGHT_SEC - 7200, MIDNIGHT_SEC - 3600);
    const oldYearEvt = makeEvent(
      'old',
      Date.parse('2025-12-30T20:00:00+08:00') / 1000,
      Date.parse('2025-12-30T21:00:00+08:00') / 1000,
    );
    const spanEvt = makeEvent(
      's',
      Date.parse('2026-12-17T20:00:00+08:00') / 1000,
      Date.parse('2026-12-19T05:10:00+08:00') / 1000,
    );
    const sorted = sortEventsNewestFirst([oldYearEvt, yestEvt, todayEvt]);
    expect(sorted.map((e) => e.id)).toEqual(['t', 'y', 'old']);
    expect(groupEventsByDay(sorted, NOW_MS).map((g) => g.label)).toEqual([
      '今天',
      '昨天',
      '2025 年 12 月 30 日',
    ]);
    expect(formatEventTimePill(todayEvt, NOW_MS)).toBe('01:00–02:00');
    expect(formatEventTimePill(spanEvt, NOW_MS)).toBe('12-17 20:00 — 12-19 05:10');
  });

  it('完成、自动检查、失败与侧栏状态文案准确区分边界情况', () => {
    const baseJob: GroupEventsJobSnapshot = {
      groupId: '1',
      kind: 'auto',
      status: 'completed',
      phase: 'saving',
      totalBatches: 1,
      completedBatches: 1,
      partial: false,
      from: NOW_SEC - 3600,
      to: NOW_SEC,
      truncated: false,
      startedAt: NOW_MS - 1000,
      updatedAt: NOW_MS,
    };
    expect(formatCompletedJobSummary({ ...baseJob, messageCount: 0 }, NOW_MS)).toContain(
      '没有消息',
    );
    expect(
      formatCompletedJobSummary(
        { ...baseJob, messageCount: 20, createdCount: 0, updatedCount: 0 },
        NOW_MS,
      ),
    ).toContain('未发现新事件');
    expect(
      formatCompletedJobSummary(
        {
          ...baseJob,
          messageCount: 20,
          createdCount: 2,
          updatedCount: 1,
          comicSkippedReason: 'unconfigured',
        },
        NOW_MS,
      ),
    ).toContain('新增 2 条、更新 1 条');

    expect(
      formatAutoStatusLine(
        {
          enabled: true,
          autoAnalyze: false,
          textConfigured: true,
          nextAutoCheckAt: null,
          lastSuccessfulCheckAt: null,
        },
        NOW_MS,
      ).text,
    ).toBe('仅手动整理');
    expect(
      formatAutoStatusLine(
        {
          enabled: true,
          autoAnalyze: false,
          textConfigured: true,
          analysisMode: 'manual',
          nextAutoCheckAt: null,
          lastSuccessfulCheckAt: null,
        },
        NOW_MS,
      ),
    ).toEqual({ text: '仅手动整理', title: '全局默认手动，可仅开启本群自动整理' });
    expect(
      formatAutoStatusLine(
        {
          enabled: true,
          autoAnalyze: true,
          textConfigured: true,
          analysisMode: 'manual',
          nextAutoCheckAt: null,
          lastSuccessfulCheckAt: null,
        },
        NOW_MS,
      ),
    ).toEqual({ text: '自动整理已开启', title: '仅本群自动整理（全局默认手动）' });
    expect(
      formatAutoStatusLine(
        {
          enabled: true,
          autoAnalyze: true,
          textConfigured: true,
          nextAutoCheckAt: NOW_MS - 1000,
          lastSuccessfulCheckAt: NOW_MS - 86_400_000,
        },
        NOW_MS,
      ).text,
    ).toBe('自动整理已到期');
    expect(
      formatAutoStatusLine(
        {
          enabled: true,
          autoAnalyze: true,
          textConfigured: true,
          nextAutoCheckAt: NOW_MS + 23 * 3600 * 1000,
          lastSuccessfulCheckAt: NOW_MS - 3600 * 1000,
        },
        NOW_MS,
      ).text,
    ).toBe('下次自动整理 明天 04:47');
    expect(
      resolveOrganizeRange('gap', EMPTY, NOW_MS, { from: MIDNIGHT_SEC - 86_400, to: MIDNIGHT_SEC }),
    ).toMatchObject({ kind: 'bounded', from: MIDNIGHT_SEC - 86_400, to: MIDNIGHT_SEC });
    expect(
      formatFailureLabel(
        { kind: 'manual', from: NOW_SEC - 3600, to: NOW_SEC, error: '超时', at: NOW_MS },
        NOW_MS,
      ),
    ).toContain('手动整理失败');

    const base = {
      loaded: true,
      queryError: false,
      textConfigured: true,
      imageConfigured: true,
      enabled: true,
      autoAnalyze: true,
      autoComic: false,
      summary: {
        eventCount: 0,
        comicCount: 0,
        lastSuccessfulCheckAt: null,
        runningPhase: null,
        failed: false,
        queued: false,
        hasPendingGap: false,
        failedKind: null,
        failedComicCount: 0,
        pendingComicCount: 0,
      },
      livePhase: null,
      liveQueued: false,
      nowMs: NOW_MS,
    };
    expect(resolveSidebarGroupEventsDisplay({ ...base, queryError: true }).text).toBe('读取失败');
    expect(
      resolveSidebarGroupEventsDisplay({ ...base, livePhase: 'reading', liveQueued: true }).text,
    ).toBe('排队中…');
    expect(
      resolveSidebarGroupEventsDisplay({
        ...base,
        enabled: false,
        summary: { ...base.summary, eventCount: 5 },
      }).text,
    ).toBe('未开启 · 5 条');
    expect(
      resolveSidebarGroupEventsDisplay({
        ...base,
        summary: { ...base.summary, eventCount: 3, failed: true, failedKind: 'auto' },
      }),
    ).toMatchObject({ text: '3 条 · 失败', tone: 'danger' });
    expect(
      resolveSidebarGroupEventsDisplay({
        ...base,
        summary: { ...base.summary, failedComicCount: 1 },
      }),
    ).toMatchObject({ text: '漫画失败', tone: 'warn' });
    expect(
      resolveSidebarGroupEventsDisplay({
        ...base,
        summary: { ...base.summary, eventCount: 5, hasPendingGap: true },
      }).text,
    ).toBe('5 条 · 待补');
    expect(
      resolveSidebarGroupEventsDisplay({ ...base, analysisMode: 'manual', autoAnalyze: false }),
    ).toMatchObject({
      text: '手动整理',
      title: expect.stringContaining('全局默认手动'),
    });
    expect(
      resolveSidebarGroupEventsDisplay({ ...base, analysisMode: 'manual', autoAnalyze: true }),
    ).toMatchObject({
      text: '待整理',
      title: expect.stringContaining('自动整理已开启（仅本群，全局默认手动）'),
    });
    expect(
      formatCompletedJobSummary(
        {
          groupId: '10001',
          kind: 'auto',
          status: 'completed',
          phase: 'saving',
          totalBatches: 1,
          completedBatches: 1,
          partial: false,
          from: NOW_SEC - 3600,
          to: NOW_SEC,
          truncated: false,
          messageCount: 12,
          createdCount: 5,
          updatedCount: 0,
          comicSkippedReason: 'too-many-events',
          startedAt: NOW_MS - 1000,
          updatedAt: NOW_MS,
        },
        NOW_MS,
        4,
      ),
    ).toContain('新事件超过 4 个');
  });
});
