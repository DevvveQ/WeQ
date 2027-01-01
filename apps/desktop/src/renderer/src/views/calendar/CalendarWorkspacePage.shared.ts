import { isDatalineUid } from '@weq/codec';
import type { CalendarTarget } from '@weq/service/conversation-calendar';
import type { CalendarPreviewContext } from '../../components/CalendarDayPreview.shared';
import type { QQWriteBinding } from '../../hooks/useQQWriteSession';
import { avatarFromGroupCode, avatarFromUin } from '../../lib/avatarResolver';
import type {
  CalendarNavigate,
  CalendarTaskOpening,
  PersonCalendarOpening,
} from '../../lib/calendarNavigation';
import type {
  FeatureGapPreviewTarget,
  FeatureMessageLocateTarget,
} from '../FeatureExperiencesHost.shared';
import type { ConversationView } from '../../lib/conversationViews';

export type CalendarWorkspaceMode = 'overview' | 'person' | 'group' | 'on-this-day';

export type CalendarObjectScopeKind = 'all' | 'person' | 'group';

/** 共享入口打开群消息时，只有目标确实属于当前指定的发送者才沿用旧筛选。 */
export function previewGroupModeForSharedMessage(
  sender: { senderUid?: string; senderUin?: string },
  senderFilter: { uid?: string; uin?: string } | undefined,
): 'sender' | 'all' {
  const hasTargetSender = Boolean(sender.senderUid || sender.senderUin);
  const sameSender =
    hasTargetSender &&
    (!sender.senderUid || sender.senderUid === senderFilter?.uid) &&
    (!sender.senderUin || sender.senderUin === senderFilter?.uin);
  return sameSender ? 'sender' : 'all';
}

export const CALENDAR_OBJECT_SCOPES: readonly {
  value: CalendarObjectScopeKind;
  label: string;
}[] = [
  { value: 'all', label: '全部' },
  { value: 'person', label: '指定联系人' },
  { value: 'group', label: '指定群聊' },
] as const;

/** 兼容旧引用 */
export const CALENDAR_WORKSPACE_MODES: readonly {
  value: CalendarWorkspaceMode;
  label: string;
}[] = [
  { value: 'overview', label: '全会话' },
  { value: 'person', label: '指定联系人' },
  { value: 'on-this-day', label: '那年今日' },
] as const;

export interface GroupCalendarOpening {
  groupCode: string;
  name: string;
  avatarUrl?: string | null;
  memberCount?: number;
}

export interface CalendarGroupOption {
  groupCode: string;
  name: string;
  avatarUrl?: string | null;
  memberCount?: number;
  badge?: string;
  lastMessageTime?: number;
}

export interface CalendarContactOption {
  uid?: string;
  uin?: string;
  name: string;
  avatarUrl?: string | null;
  detail?: string;
  badge?: string;
  lastMessageTime?: number;
  allowOnlineCommon?: boolean;
  knownGroupCodes?: string[];
}

export interface CalendarWorkspacePageProps {
  /** 可选的全量已知会话目标（仅用于前端补全展示名与头像，不再发往后端）。 */
  knownTargets?: CalendarTarget[];
  /** 兼容历史调用方的可选目录列表（同 knownTargets，仅用于前端展示补全）。 */
  targets?: CalendarTarget[];
  /** 已废弃的视图范围占位（日历已解耦消息页视图）。 */
  scope?: ConversationView;
  /** 兼容参数；后端驱动模式下始终可启动。 */
  ready?: boolean;
  /** 可选目录读取错误提示。 */
  directoryError?: unknown;
  /** 全会话数据源版本号，用于温和自动刷新。 */
  sourceRevision?: string;
  /** 当前账号绑定信息。 */
  binding: QQWriteBinding | null;
  /** 预览上下文（支持页内三栏消息预览）。 */
  preview?: CalendarPreviewContext;
  /** 外部初始模式（未传时若有 person 自动落 'person'，否则 'overview'）。 */
  initialMode?: CalendarWorkspaceMode;
  /** 外部请求版本号：递增时重新应用 task / person / initialMode。 */
  requestRevision?: number;
  /** 从名片等入口带入的单人日历目标；传入时自动切到「指定联系人」并选中该人。 */
  person?: PersonCalendarOpening | null;
  /** 从任务中心带入的日历统计结果任务；传入时在同页直接展示该任务回执。 */
  task?: CalendarTaskOpening | null;
  /** 可选的预加载联系人候选列表（好友或群成员），与内置目录合并去重。 */
  contacts?: CalendarContactOption[];
  /** 定位到某会话消息时的回调。 */
  onLocate: CalendarNavigate;
  /** 点击「后台进行」将当月统计转入后台后的回调。 */
  onBackgrounded?: (taskId: string) => void;
  /** 退出任务回执视图（切回全会话或指定联系人）时的通知回调。 */
  onTaskDismiss?: () => void;
  /** 选中的联系人变化时通知外层（切换到全会话时为 null）。 */
  onPersonChange?: (person: PersonCalendarOpening | null) => void;
  /** 带来源进入时顶部一键返回按钮文案（默认「返回原处」）。 */
  returnLabel?: string;
  /** 带来源进入时点击一键返回的回调；未传时不显示返回按钮。 */
  onReturn?: () => void;
  /** 「那年今日」内定位到原消息的回调。 */
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  /** 「那年今日」内打开前后文只读预览弹窗的回调。 */
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  /** 「那年今日」内直接打开对应会话的回调。 */
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  /** 点击顶部「回到这一天」进入全局时光机模式（M3 接缝）。 */
  onEnterTimeMachine?: (dateKey: string, asOfSec?: number) => void;
}

export interface PersonTargetsPayload {
  uid: string;
  uin: string;
  groups: ReadonlyArray<{ groupCode: string; name?: string }>;
}

export function calendarPersonIdentityKey(
  person: Pick<PersonCalendarOpening, 'uid' | 'uin' | 'name'> | null | undefined,
): string {
  if (!person) return '';
  const uid = person.uid?.trim();
  if (uid) return `uid:${uid}`;
  const uin = person.uin?.trim();
  if (uin) return `uin:${uin}`;
  return `name:${person.name.trim()}`;
}

export function isDirectQqSearchQuery(query: string): boolean {
  return /^[1-9]\d{4,19}$/.test(query.trim());
}

export function mergeCalendarContactOptions(
  sources: ReadonlyArray<ReadonlyArray<CalendarContactOption>>,
): CalendarContactOption[] {
  const byKey = new Map<string, CalendarContactOption>();
  const uinToKey = new Map<string, string>();
  const uidToKey = new Map<string, string>();

  for (const list of sources) {
    for (const raw of list) {
      const uid = raw.uid?.trim() || undefined;
      const uin = raw.uin?.trim() || undefined;
      const name = raw.name.trim() || uin || uid || '';
      if (!name || (!uid && !uin)) continue;

      const existingKey = (uid && uidToKey.get(uid)) || (uin && uinToKey.get(uin));
      if (existingKey) {
        const current = byKey.get(existingKey)!;
        const merged: CalendarContactOption = {
          ...current,
          uid: current.uid || uid,
          uin: current.uin || uin,
          name: current.name || name,
          avatarUrl: current.avatarUrl || raw.avatarUrl || null,
          detail: current.detail || raw.detail || uin || uid,
          badge: current.badge ?? raw.badge,
          lastMessageTime: Math.max(current.lastMessageTime ?? 0, raw.lastMessageTime ?? 0),
          allowOnlineCommon: current.allowOnlineCommon ?? raw.allowOnlineCommon,
          knownGroupCodes: current.knownGroupCodes ?? raw.knownGroupCodes,
        };
        byKey.set(existingKey, merged);
        if (merged.uid) uidToKey.set(merged.uid, existingKey);
        if (merged.uin) uinToKey.set(merged.uin, existingKey);
      } else {
        const key = uid ? `uid:${uid}` : `uin:${uin}`;
        const item: CalendarContactOption = {
          ...raw,
          uid,
          uin,
          name,
          avatarUrl: raw.avatarUrl || null,
          detail: raw.detail || uin || uid || '',
          lastMessageTime: raw.lastMessageTime ?? 0,
        };
        byKey.set(key, item);
        if (uid) uidToKey.set(uid, key);
        if (uin) uinToKey.set(uin, key);
      }
    }
  }

  return [...byKey.values()]
    .map((item) => ({
      ...item,
      avatarUrl: item.avatarUrl || (item.uin ? avatarFromUin(item.uin) : null),
    }))
    .sort((a, b) => {
      const timeDiff = (b.lastMessageTime ?? 0) - (a.lastMessageTime ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
}

export function mergeCalendarGroupOptions(
  sources: ReadonlyArray<ReadonlyArray<CalendarGroupOption>>,
): CalendarGroupOption[] {
  const byCode = new Map<string, CalendarGroupOption>();
  for (const list of sources) {
    for (const raw of list) {
      const groupCode = raw.groupCode.trim();
      if (!groupCode) continue;
      const existing = byCode.get(groupCode);
      if (existing) {
        byCode.set(groupCode, {
          ...existing,
          name: existing.name || raw.name.trim() || groupCode,
          avatarUrl: existing.avatarUrl || raw.avatarUrl || avatarFromGroupCode(groupCode) || null,
          memberCount: existing.memberCount ?? raw.memberCount,
          badge: existing.badge ?? raw.badge,
          lastMessageTime: Math.max(existing.lastMessageTime ?? 0, raw.lastMessageTime ?? 0),
        });
      } else {
        byCode.set(groupCode, {
          groupCode,
          name: raw.name.trim() || groupCode,
          avatarUrl: raw.avatarUrl || avatarFromGroupCode(groupCode) || null,
          memberCount: raw.memberCount,
          badge: raw.badge,
          lastMessageTime: raw.lastMessageTime ?? 0,
        });
      }
    }
  }
  return [...byCode.values()].sort((a, b) => {
    const timeDiff = (b.lastMessageTime ?? 0) - (a.lastMessageTime ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

export function buildPersonCalendarTargets(
  person: PersonCalendarOpening,
  data: PersonTargetsPayload,
  knownTargets: readonly CalendarTarget[],
): CalendarTarget[] {
  const knownByKindAndConv = new Map<string, CalendarTarget>();
  for (const target of knownTargets) {
    if (target.kind === 'c2c' || target.kind === 'dataline' || target.kind === 'group') {
      knownByKindAndConv.set(`${target.kind}:${target.conv}`, target);
    }
  }

  const result: CalendarTarget[] = [];
  const resolvedUid = data.uid || person.uid?.trim() || '';
  const resolvedUin = data.uin || person.uin?.trim() || '';

  if (resolvedUid) {
    const directKind = isDatalineUid(resolvedUid) ? 'dataline' : 'c2c';
    const existing =
      knownByKindAndConv.get(`${directKind}:${resolvedUid}`) ??
      knownByKindAndConv.get(`c2c:${resolvedUid}`);
    if (existing) {
      result.push(existing);
    } else {
      result.push({
        kind: directKind,
        conv: resolvedUid,
        name: person.name || resolvedUin || resolvedUid,
        avatar: person.avatarUrl ?? (resolvedUin ? avatarFromUin(resolvedUin) : null),
        ancestors: [],
      });
    }
  }

  for (const group of data.groups) {
    const existing = knownByKindAndConv.get(`group:${group.groupCode}`);
    if (existing) {
      result.push(existing);
    } else {
      result.push({
        kind: 'group',
        conv: group.groupCode,
        name: group.name?.trim() || group.groupCode,
        avatar: avatarFromGroupCode(group.groupCode) ?? null,
        ancestors: [],
      });
    }
  }

  return result;
}
