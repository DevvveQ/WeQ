import { describe, expect, it } from 'vitest';
import type { StarOrbitDataset, StarOrbitNode } from '@weq/service/star-orbit';
import {
  formatCompactCount,
  formatMonthZh,
  formatSampleTime,
  interpolateNodeAtPlayhead,
  orbitRadiusFraction,
  selectNonOverlappingLabels,
} from '../src/renderer/src/views/star-orbit/orbitMath';
import { resolveOrbitPalette } from '../src/renderer/src/views/star-orbit/orbitPalette';
import { buildStandaloneOrbitHtml } from '../src/renderer/src/views/star-orbit/exportOrbit';

const sampleNode: StarOrbitNode = {
  id: 'c2c:u_alice',
  kind: 'c2c',
  targetId: 'u_alice',
  uin: '20001',
  name: '小爱</script>',
  firstMonth: '2025-01',
  lastMonth: '2025-03',
  peakMonth: '2025-03',
  peakTotal: 120,
  lifetimeTotal: 150,
  lifetimeSent: 80,
  lifetimeReceived: 70,
  lifetimeReciprocity: 0.933,
  activeMonths: 2,
  seed: 0.42,
  months: {
    '2025-01': {
      total: 30,
      sent: 15,
      received: 15,
      reciprocity: 1,
      activeDays: 8,
      intensity: 4.5,
      orbitStrength: 0.35,
      orbitRank: 2,
      firstTime: 1735700000,
      lastTime: 1738200000,
    },
    '2025-03': {
      total: 120,
      sent: 65,
      received: 55,
      reciprocity: 0.917,
      activeDays: 22,
      intensity: 8.1,
      orbitStrength: 0.95,
      orbitRank: 1,
      firstTime: 1740800000,
      lastTime: 1743300000,
    },
  },
};

describe('社交星轨前端数学插值、防重叠标签与离线 HTML 导出', () => {
  it('按浮点时间轴平滑插值星体热度、休眠态与新星入轨标记', () => {
    const months = ['2025-01', '2025-02', '2025-03'];
    const atJan = interpolateNodeAtPlayhead(sampleNode, months, 0);
    expect(atJan.visibility).toBe(1);
    expect(atJan.orbitStrength).toBeCloseTo(0.35, 3);
    expect(atJan.isNewcomer).toBe(true);

    // 2025-02 处于认识区间但当月休眠，保持远景微弱幽灵态而非突兀消失
    const atFeb = interpolateNodeAtPlayhead(sampleNode, months, 1);
    expect(atFeb.visibility).toBeCloseTo(0.14, 2);
    expect(atFeb.orbitStrength).toBe(0);

    // 2025-02 -> 2025-03 中点平滑过渡
    const atMid = interpolateNodeAtPlayhead(sampleNode, months, 1.5);
    expect(atMid.visibility).toBeGreaterThan(0.5);
    expect(atMid.orbitStrength).toBeCloseTo(0.475, 2);

    // 热度越高的星体越靠近中心恒星
    expect(orbitRadiusFraction(0.95, 0.42)).toBeLessThan(orbitRadiusFraction(0.35, 0.42));
  });

  it('贪心防重叠算法优先保留高优先级标签并剔除碰撞项', () => {
    const kept = selectNonOverlappingLabels(
      [
        { id: 'a', x: 100, y: 100, width: 80, height: 20, priority: 900 },
        { id: 'b', x: 112, y: 104, width: 80, height: 20, priority: 400 },
        { id: 'c', x: 260, y: 100, width: 80, height: 20, priority: 300 },
      ],
      10,
    );
    expect(kept.has('a')).toBe(true);
    expect(kept.has('b')).toBe(false);
    expect(kept.has('c')).toBe(true);
  });

  it('自包含离线 HTML 动画零外部依赖并正确转义嵌入式 JSON', () => {
    const dataset: StarOrbitDataset = {
      self: { uin: '10000', uid: 'u_self', name: '船长' },
      months: ['2025-01', '2025-03'],
      monthSummaries: [
        {
          month: '2025-01',
          totalMessages: 30,
          c2cMessages: 30,
          groupMessages: 0,
          activeNodes: 1,
          activeFriends: 1,
          activeGroups: 0,
          newcomers: 1,
          topNodeId: 'c2c:u_alice',
          topNodeName: sampleNode.name,
          topNodeKind: 'c2c',
          topNodeTotal: 30,
        },
        {
          month: '2025-03',
          totalMessages: 120,
          c2cMessages: 120,
          groupMessages: 0,
          activeNodes: 1,
          activeFriends: 1,
          activeGroups: 0,
          newcomers: 0,
          topNodeId: 'c2c:u_alice',
          topNodeName: sampleNode.name,
          topNodeKind: 'c2c',
          topNodeTotal: 120,
        },
      ],
      nodes: [sampleNode],
      totalConversations: 1,
      totalMessages: 150,
      cacheStatus: 'hit',
      generatedAt: 1743400000000,
    };

    const html = buildStandaloneOrbitHtml(dataset, { accentHex: '#0099ff', isDark: true });
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('const DATA =');
    expect(html).not.toContain('小爱</script>');
    expect(html).toContain('\\u003c/script>');
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(formatMonthZh('2025-03')).toBe('2025 年 3 月');
    expect(formatCompactCount(12500)).toBe('1.3 万');
  });

  it('采样消息时间按北京时间（UTC+8）格式化，不受宿主时区影响', () => {
    // 2025-03-01 16:30:00 UTC => 北京时间 2025-03-02 00:30
    const unixSec = Date.UTC(2025, 2, 1, 16, 30, 0) / 1000;
    expect(formatSampleTime(unixSec)).toBe('03-02 00:30');
  });

  it('星盘色板读取 data-component-style 识别透光皮肤，浅色恒星避免白底白字', () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const attrs = new Map<string, string>([
      ['data-theme', 'light'],
      ['data-component-style', 'starrail'],
    ]);
    const fakeRoot = {
      getAttribute: (name: string) => attrs.get(name) ?? null,
    };
    const fakeStyle = {
      getPropertyValue: (name: string) => {
        if (name === '--weq-accent-effective') return '#0099ff';
        if (name === '--weq-chat-bg') return '#f4f7fb';
        if (name === '--weq-fg-primary') return '#162030';
        return '';
      },
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: fakeRoot, body: fakeRoot },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { getComputedStyle: () => fakeStyle },
    });
    try {
      const lightStarrail = resolveOrbitPalette();
      expect(lightStarrail.isDark).toBe(false);
      expect(lightStarrail.isGlassSkin).toBe(true);
      expect(lightStarrail.selfCoreInner).not.toBe('#ffffff');
      expect(lightStarrail.selfFallbackFg).not.toBe(lightStarrail.selfCoreInner);

      attrs.set('data-component-style', 'classic');
      const lightClassic = resolveOrbitPalette();
      expect(lightClassic.isGlassSkin).toBe(false);

      attrs.set('data-component-style', 's4u');
      attrs.set('data-theme', 'dark');
      const darkS4u = resolveOrbitPalette();
      expect(darkS4u.isDark).toBe(true);
      expect(darkS4u.isGlassSkin).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin });
    }
  });
});
