/**
 * 群大事件报纸与配图扩展 UI 回归单测：
 * 1. 8 张已选配图在杂志版与复古版中均完整渲染（1 主图 + 7 图辑 = 8 张），与标题/KPI 数字一致；
 * 2. 全页溯源按钮统一口径为「原消息」，AI 标签统一为「AI 润色」；
 * 3. `GroupEventPhotoImg` 失败态复用全站 `MediaPlaceholderBody`（`data-placeholder-state="failed"`）。
 */

import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupEventPhoto, GroupNewspaperDraft } from '@weq/service';
import { GroupNewspaperView } from '../src/renderer/src/components/groupEvents/GroupNewspaperView';
import { GroupEventPhotoImg } from '../src/renderer/src/components/groupEvents/photoUrl';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makePhoto(idx: number): GroupEventPhoto {
  return {
    id: `photo-${idx}`,
    messageKey: `msg-${idx}`,
    sendTime: 1_710_000_000 + idx * 60,
    senderName: `群友${idx}`,
    captionHint: `群内实拍 ${idx}`,
    fileName: `pic_${idx}.jpg`,
    fileToken: `tok_${idx}`,
    md5: `md5_${idx}`,
    originalUrl: `https://example.invalid/pic_${idx}.jpg`,
    thumbnailUrl: '',
  };
}

function makeDraft(photoCount: number): GroupNewspaperDraft {
  const allPhotos = Array.from({ length: photoCount }, (_, i) => makePhoto(i + 1));
  return {
    groupId: '10001',
    groupName: '测试大群',
    issueNumber: '第 12 期',
    dateLabel: '2026 年 12 月 29 日',
    rangeLabel: '近 7 天',
    mastheadTitle: '测试大群日报',
    mastheadSubtitle: '群内大事记',
    weatherTag: '热聊 / 晴',
    modeUsed: 'ai',
    headline: '群友热议年度计划',
    subheadline: '多条重要动态同步更新',
    leadArticle: {
      id: 'lead-1',
      kicker: '头版头条',
      title: '群友热议年度计划',
      timeLabel: '12-29 20:00',
      participants: ['群友1', '群友2'],
      paragraphs: ['第一段新闻正文内容。', '第二段新闻正文内容。'],
      conclusion: '大家达成了一致方案。',
      source: { messageKey: 'msg-lead', seq: '100', msgId: '100' },
    },
    columns: [
      {
        id: 'col-1',
        kicker: '快讯',
        title: '周末聚餐时间敲定',
        lead: '周六晚六点集合',
        timeLabel: '12-29 21:00',
        participants: ['群友3'],
        paragraphs: ['大家投票选定了火锅。'],
        conclusion: '',
        source: { messageKey: 'msg-col-1', seq: '108', msgId: '108' },
      },
    ],
    featuredQuotes: [
      {
        id: 'quote-1',
        text: '这波直接起飞',
        speaker: '群友1',
        note: '晚间热聊',
        source: { messageKey: 'msg-q-1', seq: '102', msgId: '102' },
      },
    ],
    photos: allPhotos.map((photo, idx) => ({
      photo,
      caption: `实拍图注 ${idx + 1}`,
      credit: `供图：${photo.senderName}`,
      featured: idx === 0,
    })),
    allPhotos,
    triviaCorner: {
      eventCount: 5,
      participantCount: 12,
      peakPeriodLabel: '20:00–22:00',
      editorNote: '本期内容由本地整理生成。',
      topSpeakers: [{ name: '群友1', count: 42 }],
    },
  };
}

describe('GroupEvents Ext UI fixes', () => {
  it('杂志版与复古版均完整渲染全部 8 张已选配图，且文案与溯源按钮口径统一', () => {
    const draft = makeDraft(8);
    const selectedIds = draft.allPhotos.map((p) => p.id);
    const onLocateSource = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      // 杂志版
      act(() => {
        root.render(
          h(GroupNewspaperView, {
            draft,
            editionStyle: 'magazine',
            showPhotos: true,
            selectedPhotoIds: selectedIds,
            onLocateSource,
          }),
        );
      });

      expect(host.querySelectorAll('.weq-ge-mag-hero-img')).toHaveLength(1);
      expect(host.querySelectorAll('.weq-ge-mag-gallery-img')).toHaveLength(7);
      expect(host.querySelector('.weq-ge-mag-tag')?.textContent?.trim()).toBe('AI 润色');
      const magSourceLabels = [...host.querySelectorAll('.weq-ge-paper-source-btn')].map((btn) =>
        btn.textContent?.trim(),
      );
      expect(magSourceLabels.length).toBeGreaterThan(0);
      expect(new Set(magSourceLabels)).toEqual(new Set(['原消息']));

      // 复古版
      act(() => {
        root.render(
          h(GroupNewspaperView, {
            draft,
            editionStyle: 'vintage',
            showPhotos: true,
            selectedPhotoIds: selectedIds,
            onLocateSource,
          }),
        );
      });

      expect(host.querySelectorAll('.weq-ge-vin-photo-img')).toHaveLength(8);
      expect(host.querySelector('.weq-ge-vin-strip-head')?.textContent).toContain('共附图 8 帧');
      expect(host.querySelector('.weq-ge-vin-ear-box small')?.textContent?.trim()).toBe('AI 润色');
      const vinSourceLabels = [...host.querySelectorAll('.weq-ge-paper-source-btn')].map((btn) =>
        btn.textContent?.trim(),
      );
      expect(vinSourceLabels.length).toBeGreaterThan(0);
      expect(new Set(vinSourceLabels)).toEqual(new Set(['原消息']));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it('GroupEventPhotoImg 图片加载失败时复用全站 MediaPlaceholder 失败占位', () => {
    const emptyPhoto: GroupEventPhoto = {
      id: 'empty-1',
      messageKey: 'msg-empty',
      sendTime: 1_710_000_000,
      senderName: '群友',
      captionHint: '缺失图片',
      fileName: '',
      fileToken: '',
      md5: '',
      originalUrl: '',
      thumbnailUrl: '',
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    try {
      act(() => {
        root.render(h(GroupEventPhotoImg, { photo: emptyPhoto, alt: '缺失图片' }));
      });
      const placeholder = host.querySelector(
        '.weq-image-placeholder[data-placeholder-state="failed"]',
      );
      expect(placeholder).not.toBeNull();
      expect(placeholder?.querySelector('.weq-mp-title')?.textContent).toBe('图片加载失败');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
