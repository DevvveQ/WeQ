import type {
  ChatTheaterConvKind,
  ChatTheaterHighlightClip,
  ChatTheaterRangePreset,
  DetectHighlightsResult,
  TheaterDecorationMeta,
  TheaterMessageItem,
  TheaterPacket,
  TheaterParticipant,
  TheaterReaction,
  TheaterRecallMeta,
  TheaterReplyPreview,
} from '@weq/service';
import type { ForwardAnonymizeWarning } from '../mergeForward/anonymize';

export type {
  ChatTheaterConvKind,
  ChatTheaterHighlightClip,
  ChatTheaterRangePreset,
  DetectHighlightsResult,
  TheaterDecorationMeta,
  TheaterMessageItem,
  TheaterPacket,
  TheaterParticipant,
  TheaterReaction,
  TheaterRecallMeta,
  TheaterReplyPreview,
};

/** 实况剧场隐私脱敏三态：默认 `'original'` 原样回放。 */
export type TheaterPrivacyMode = 'original' | 'alias' | 'anonymous';

export type TheaterViewMode = 'highlights' | 'stage';

export type TheaterPlaybackSpeed = 0.5 | 1 | 1.5 | 2 | 3;

export const THEATER_SPEED_OPTIONS: readonly TheaterPlaybackSpeed[] = [0.5, 1, 1.5, 2, 3];

export const THEATER_COLD_GAP_PRESETS: ReadonlyArray<{ label: string; sec: number }> = [
  { label: '30 秒', sec: 30 },
  { label: '1 分钟', sec: 60 },
  { label: '2 分钟', sec: 120 },
  { label: '5 分钟', sec: 300 },
];

export const THEATER_RANGE_PRESETS: ReadonlyArray<{
  id: Exclude<ChatTheaterRangePreset, 'custom'>;
  label: string;
  windowDays: number;
}> = [
  { id: '7d', label: '近 7 天', windowDays: 7 },
  { id: '30d', label: '近 30 天', windowDays: 30 },
  { id: '90d', label: '近 90 天', windowDays: 90 },
  { id: '365d', label: '近 1 年', windowDays: 365 },
  { id: 'all', label: '全历史', windowDays: 0 },
];

export type TheaterExportKind = 'webm' | 'html' | 'png';

export interface TheaterAnonymizedView {
  mode: TheaterPrivacyMode;
  packet: TheaterPacket;
  warnings: ForwardAnonymizeWarning[];
  participantCount: number;
  textNameMatchCount: number;
}
