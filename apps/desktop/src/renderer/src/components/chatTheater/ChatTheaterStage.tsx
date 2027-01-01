import {
  AlertTriangle,
  ArrowDown,
  Camera,
  ChevronLeft,
  Eye,
  EyeOff,
  FileCode2,
  Film,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  Timer,
  UserRound,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatClock as formatBeijingClock } from '@weq/time';
import type { Conversation, User } from '../../im-template/template/types';
import { cn } from '../../im-template/template/classNames';
import { cachedAvatarUrl } from '../../lib/avatarCache';
import { resolveAvatar } from '../../lib/avatarResolver';
import { useMessageRowDress } from '../../hooks/useMessageRowDress';
import { EmptyState } from '../EmptyState';
import { LoadingSpinner } from '../LoadingIndicator';
import { SenderAvatar } from '../SenderAvatar';
import { SetEmojiReactions } from '../SetEmojiReactions';
import { FaceEmoji } from '../FaceEmoji';
import { useToastApi } from '../Toast.shared';
import { trpc } from '../../trpc/client';
import { anonymizeTheaterPacket, privacyModeLabel } from './anonymizeTheater';
import { buildTheaterSchedule, DEFAULT_COLD_GAP_THRESHOLD_SEC } from './coldGap';
import { buildOfflineTheaterHtml, inlineParticipantAvatars } from './exportOfflineHtml';
import { checkWebmExportSupport, recordTheaterWebm, renderTheaterStagePng } from './exportWebm';
import {
  THEATER_COLD_GAP_PRESETS,
  THEATER_SPEED_OPTIONS,
  type TheaterExportKind,
  type TheaterMessageItem,
  type TheaterPacket,
  type TheaterPlaybackSpeed,
  type TheaterPrivacyMode,
} from './types';

export function formatTheaterClock(sec: number): string {
  if (!sec) return '--:--';
  return formatBeijingClock(sec * 1000, 'second') || '--:--';
}

function resolveAvatarForSender(
  msg: TheaterMessageItem,
  privacyMode: TheaterPrivacyMode,
  conversation: Conversation,
  user: User,
): string | null {
  if (privacyMode !== 'original') return null;
  if (msg.avatarUrl) return msg.avatarUrl;
  if (msg.isSelf && user.avatarUrl) return user.avatarUrl;
  if (conversation.type === 'group') {
    const member = conversation.members?.find(
      (m) =>
        (msg.senderUid && m.id === msg.senderUid) ||
        (msg.senderUin && (m.uin === msg.senderUin || m.identityValue === msg.senderUin)),
    );
    if (member?.avatarUrl) return member.avatarUrl;
  } else if (conversation.type === 'direct' && !msg.isSelf && conversation.otherUser.avatarUrl) {
    return conversation.otherUser.avatarUrl;
  }
  const uin = msg.senderUin && /^\d{5,12}$/.test(msg.senderUin) ? msg.senderUin : null;
  const resolved = resolveAvatar({ uin, size: 100 });
  return resolved ? cachedAvatarUrl(resolved, 'small') : null;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取导出数据失败'));
    reader.readAsDataURL(blob);
  });
}

function triggerBrowserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 脱敏模式下渲染对比度舒适的语义代号/匿名头像，避免深色主题下默认空头像刺眼发白。 */
function AnonymizedAvatar({
  name,
  mode,
}: {
  name: string;
  mode: Exclude<TheaterPrivacyMode, 'original'>;
}) {
  if (mode === 'anonymous') {
    return (
      <span className="weq-ct-anon-avatar is-anonymous" aria-hidden="true">
        <UserRound size={17} />
      </span>
    );
  }
  const match = /^参与者\s+([A-Z0-9]+)$/.exec(name.trim());
  const glyph = match ? match[1]!.slice(0, 2) : name.trim().slice(0, 1) || '友';
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const tone = hash % 5;
  return (
    <span className="weq-ct-anon-avatar" data-tone={tone} aria-hidden="true">
      {glyph}
    </span>
  );
}

/** 渲染消息内部富文本（支持文字、@、小黄脸系统表情、多媒体摘要标签）。 */
function TheaterMessageBody({ msg }: { msg: TheaterMessageItem }) {
  if (!msg.elements || msg.elements.length === 0) {
    return <div className="weq-ct-text">{msg.plainText || '[消息]'}</div>;
  }
  const visible = msg.elements.filter((el) => el.type !== 'reply');
  if (visible.length === 0) {
    return <div className="weq-ct-text">{msg.plainText || '[消息]'}</div>;
  }

  return (
    <div className="weq-ct-text">
      {visible.map((el, idx) => {
        const data = (el.data ?? {}) as Record<string, unknown>;
        const elemKey = `${msg.id}:${el.type}:${String(data.elementId ?? idx)}`;
        if (el.type === 'text') {
          return <span key={elemKey}>{String(data.textContent ?? '')}</span>;
        }
        if (el.type === 'at') {
          return (
            <span key={elemKey} className="weq-ct-mention">
              {String(data.textContent ?? '@成员')}
            </span>
          );
        }
        if (el.type === 'face') {
          const faceId = Number(data.faceId ?? -1);
          if (Number.isInteger(faceId) && faceId >= 0) {
            return (
              <span key={elemKey} className="weq-ct-inline-face">
                <FaceEmoji
                  element={{
                    faceId,
                    faceText: typeof data.faceText === 'string' ? data.faceText : undefined,
                  }}
                  size={20}
                />
              </span>
            );
          }
          return <span key={elemKey}>{String(data.faceText ?? '[表情]')}</span>;
        }
        if (el.type === 'pic') {
          return (
            <span key={elemKey} className="weq-ct-media-pill">
              [图片]
            </span>
          );
        }
        if (el.type === 'mface') {
          return (
            <span key={elemKey} className="weq-ct-media-pill">
              [{String(data.faceName ?? '商城表情')}]
            </span>
          );
        }
        if (el.type === 'video' || el.type === 'bubbleVideo') {
          return (
            <span key={elemKey} className="weq-ct-media-pill">
              [视频]
            </span>
          );
        }
        if (el.type === 'ptt') {
          const dur = Number(data.duration ?? 0);
          return (
            <span key={elemKey} className="weq-ct-media-pill">
              [语音{dur > 0 ? ` ${dur}"` : ''}]
            </span>
          );
        }
        if (el.type === 'file' || el.type === 'onlineFile') {
          return (
            <span key={elemKey} className="weq-ct-media-pill">
              [文件 {String(data.fileName ?? '')}]
            </span>
          );
        }
        if (el.type === 'markdown') {
          return (
            <span key={elemKey}>
              {String(data.markdownContent ?? data.content ?? data.summary ?? '[Markdown]')}
            </span>
          );
        }
        return (
          <span key={elemKey} className="weq-ct-media-pill">
            [{el.type === 'multiMsg' ? '聊天记录' : el.type === 'ark' ? '卡片' : '消息'}]
          </span>
        );
      })}
    </div>
  );
}

/** 单条舞台气泡：复用 WeQ 真实 QQ 气泡样式、装扮（气泡/字体/挂件）、贴表情弹出与防撤回彩蛋。 */
const TheaterStageRow = memo(function TheaterStageRow({
  msg,
  privacyMode,
  avatarUrl,
  antiRecallEasterEgg,
  instant,
}: {
  msg: TheaterMessageItem;
  privacyMode: TheaterPrivacyMode;
  avatarUrl: string | null;
  antiRecallEasterEgg: boolean;
  instant: boolean;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const hasRecallOriginal = Boolean(msg.recall?.hasOriginal);
  const shouldPlayEasterEgg = hasRecallOriginal && antiRecallEasterEgg && !instant;

  // 防撤回彩蛋三阶段：preview (1.2s 原文闪烁) → morphing (柔和淡出) → recalled (经典灰条)
  const [recallPhase, setRecallPhase] = useState<'preview' | 'morphing' | 'recalled'>(() => {
    if (!msg.recall) return 'preview';
    if (!antiRecallEasterEgg || !hasRecallOriginal || instant) return 'recalled';
    return 'preview';
  });
  const [peekOriginal, setPeekOriginal] = useState(false);

  useEffect(() => {
    setPeekOriginal(false);
    if (!msg.recall) {
      setRecallPhase('preview');
      return;
    }
    if (!antiRecallEasterEgg || !hasRecallOriginal || instant) {
      setRecallPhase('recalled');
      return;
    }
    setRecallPhase('preview');
    const t1 = window.setTimeout(() => setRecallPhase('morphing'), 1200);
    const t2 = window.setTimeout(() => setRecallPhase('recalled'), 1560);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [msg.id, msg.recall, antiRecallEasterEgg, hasRecallOriginal, instant]);

  // 仅原样模式下应用真实个性装扮（脱敏模式已在 anonymizeTheaterPacket 清空 decoration）。
  const rowDecoration =
    privacyMode === 'original' && msg.decoration
      ? {
          bubbleId: msg.decoration.bubbleId ?? 0,
          fontId: msg.decoration.fontId ?? 0,
          widgetId: msg.decoration.widgetId ?? 0,
          ...(msg.decoration.fontId1Raw !== undefined
            ? { fontId1Raw: msg.decoration.fontId1Raw }
            : {}),
          ...(msg.decoration.fontId2Raw !== undefined
            ? { fontId2Raw: msg.decoration.fontId2Raw }
            : {}),
          ...(msg.decoration.fontSizeRaw !== undefined
            ? { fontSizeRaw: msg.decoration.fontSizeRaw }
            : {}),
        }
      : undefined;
  const dress = useMessageRowDress(rowDecoration, rowRef, { mine: msg.isSelf });

  const grayTipLabel =
    msg.grayTipText ||
    (msg.recall
      ? msg.recall.sameSender
        ? `${msg.senderName} 撤回了一条消息`
        : `${msg.recall.revokeName} 撤回了 ${msg.senderName} 的一条消息`
      : msg.plainText || '系统提示');

  if (msg.isGrayTip || (msg.recall && recallPhase === 'recalled' && !peekOriginal)) {
    return (
      <div className="weq-ct-gray-tip-row">
        <span className="weq-ct-gray-tip">{grayTipLabel}</span>
        {msg.recall && hasRecallOriginal && antiRecallEasterEgg ? (
          <button type="button" className="weq-ct-peek-btn" onClick={() => setPeekOriginal(true)}>
            <Eye size={12} />
            偷看原文
          </button>
        ) : null}
      </div>
    );
  }

  const seed =
    privacyMode === 'original' ? msg.senderUid || msg.senderUin || msg.senderName : msg.senderName;

  return (
    <div
      ref={rowRef}
      className={cn(
        'message-line weq-ct-msg-line',
        msg.isSelf ? 'mine' : 'theirs',
        !instant && 'is-entering',
        recallPhase === 'preview' && shouldPlayEasterEgg && 'is-recall-preview',
        recallPhase === 'morphing' && 'is-recall-morphing',
      )}
      {...dress.attributes}
    >
      {!msg.isSelf ? (
        <div className="weq-ct-avatar-wrap">
          {privacyMode === 'original' ? (
            <SenderAvatar
              name={msg.senderName}
              uin={msg.senderUin}
              avatarUrl={avatarUrl}
              seed={seed}
              widget={dress.widget}
              enableQqShow={false}
            />
          ) : (
            <AnonymizedAvatar name={msg.senderName} mode={privacyMode} />
          )}
        </div>
      ) : null}

      <div className="message-bubble weq-ct-bubble-wrap">
        <div className="weq-ct-sender-head">
          <span className="weq-ct-sender-name">{msg.senderName}</span>
          {privacyMode === 'original' && msg.senderRole === 'owner' ? (
            <span className="weq-ct-role-badge is-owner">群主</span>
          ) : privacyMode === 'original' && msg.senderRole === 'admin' ? (
            <span className="weq-ct-role-badge is-admin">管理员</span>
          ) : null}
          {privacyMode === 'original' && msg.senderTitle ? (
            <span className="weq-ct-title-badge">{msg.senderTitle}</span>
          ) : null}
          <span className="weq-ct-msg-time weq-number">{formatTheaterClock(msg.sendTime)}</span>
        </div>

        <div
          className={cn(
            'message-content weq-ct-bubble-box',
            msg.reply && 'qq-has-reply',
            dress.dressed && 'is-dressed',
          )}
        >
          {msg.reply ? (
            <div className="weq-ct-reply-quote">
              {msg.reply.origSenderName ? (
                <span className="weq-ct-reply-sender">{msg.reply.origSenderName}：</span>
              ) : null}
              <span className="weq-ct-reply-text">{msg.reply.summary}</span>
            </div>
          ) : null}
          <TheaterMessageBody msg={msg} />
          {msg.recall && hasRecallOriginal ? (
            <div className="weq-ct-recall-egg-bar">
              <RotateCcw size={12} />
              <span>{peekOriginal ? '防撤回留存原文' : '撤回前原文（1.2 秒后变为撤回提示）'}</span>
              {peekOriginal ? (
                <button
                  type="button"
                  className="weq-ct-peek-btn"
                  onClick={() => setPeekOriginal(false)}
                >
                  <EyeOff size={12} />
                  收起为灰条
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {msg.reactions.length > 0 ? (
          <div className={cn('weq-ct-reactions-pop', !instant && 'is-popping')}>
            <SetEmojiReactions
              list={msg.reactions.map((r) => ({
                emojiId: r.emojiId,
                emojiType: r.emojiType ?? 1,
                setNum: r.count,
                isSelfSet: Boolean(r.isSelfSet),
              }))}
            />
          </div>
        ) : null}
      </div>

      {msg.isSelf ? (
        <div className="weq-ct-avatar-wrap">
          {privacyMode === 'original' ? (
            <SenderAvatar
              name={msg.senderName}
              uin={msg.senderUin}
              avatarUrl={avatarUrl}
              seed={seed}
              widget={dress.widget}
              enableQqShow={false}
            />
          ) : (
            <AnonymizedAvatar name={msg.senderName} mode={privacyMode} />
          )}
        </div>
      ) : null}
    </div>
  );
});

export function ChatTheaterStage({
  packet,
  conversation,
  user,
  privacyMode,
  onChangePrivacyMode,
  antiRecallEasterEgg,
  onChangeAntiRecallEasterEgg,
  canBackToHighlights,
  onBackToHighlights,
}: {
  packet: TheaterPacket;
  conversation: Conversation;
  user: User;
  privacyMode: TheaterPrivacyMode;
  onChangePrivacyMode: (mode: TheaterPrivacyMode) => void;
  antiRecallEasterEgg: boolean;
  onChangeAntiRecallEasterEgg: (enabled: boolean) => void;
  canBackToHighlights: boolean;
  onBackToHighlights: () => void;
}) {
  const saveExportMutation = trpc.account.chatTheater?.saveExport?.useMutation?.();
  const toast = useToastApi();

  // 实时脱敏视图（复用 mergeForward/anonymize.ts；同时服务于舞台重播、WebM、离线 HTML 与 PNG）
  const anonView = useMemo(
    () => anonymizeTheaterPacket(packet, privacyMode),
    [packet, privacyMode],
  );
  const activePacket = anonView.packet;
  const total = activePacket.messages.length;

  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<TheaterPlaybackSpeed>(1);
  const [compressColdGaps, setCompressColdGaps] = useState(true);
  const [coldGapThresholdSec, setColdGapThresholdSec] = useState(DEFAULT_COLD_GAP_THRESHOLD_SEC);
  const [visibleCount, setVisibleCount] = useState(() => (total > 0 ? 1 : 0));
  const [instantThrough, setInstantThrough] = useState(0);
  const [userScrolledUp, setUserScrolledUp] = useState(false);

  const pushColdGapToast = useCallback(
    (label: string) => {
      toast.push({
        key: 'chat-theater-cold-gap',
        tone: 'info',
        title: label,
        ttl: 1900,
      });
    },
    [toast],
  );

  // 导出前隐私确认 & 导出状态
  const [pendingExport, setPendingExport] = useState<TheaterExportKind | null>(null);
  const [exportState, setExportState] = useState<{
    kind: TheaterExportKind;
    busy: boolean;
    percent: number;
    message: string;
    error?: string;
    donePath?: string;
  } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const webmSupport = useMemo(() => checkWebmExportSupport(), []);

  const schedule = useMemo(
    () =>
      buildTheaterSchedule(activePacket.messages, {
        compressColdGaps,
        thresholdSec: coldGapThresholdSec,
      }),
    [activePacket.messages, compressColdGaps, coldGapThresholdSec],
  );

  // 切换数据源包时从第 1 条自动开播
  useEffect(() => {
    setVisibleCount(total > 0 ? 1 : 0);
    setInstantThrough(0);
    setPlaying(total > 1);
    setUserScrolledUp(false);
  }, [packet.conv, packet.startTime, packet.endTime, packet.sourceMode, total]);

  // 播控定时器
  useEffect(() => {
    if (!playing || visibleCount >= total) {
      if (visibleCount >= total && playing) setPlaying(false);
      return;
    }
    const nextStep = schedule[visibleCount];
    if (!nextStep) return;
    const waitMs = Math.max(120, Math.round(nextStep.delayMs / speed));
    const timer = window.setTimeout(() => {
      if (nextStep.coldGap) {
        pushColdGapToast(nextStep.coldGap.label);
      }
      setVisibleCount((c) => Math.min(total, c + 1));
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [playing, visibleCount, total, schedule, speed, pushColdGapToast]);

  // 平滑跟随滚动到底部（尊重系统减少动态效果偏好）
  useEffect(() => {
    if (userScrolledUp) return;
    const el = stageRef.current;
    if (!el) return;
    const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }, [visibleCount, userScrolledUp]);

  const handleStageScroll = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setUserScrolledUp(distFromBottom > 96);
  }, []);

  const scrollToLatest = useCallback(() => {
    setUserScrolledUp(false);
    const el = stageRef.current;
    if (!el) return;
    const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  const handleScrub = useCallback(
    (nextCount: number) => {
      const clamped = Math.max(0, Math.min(total, nextCount));
      setInstantThrough(clamped);
      setVisibleCount(clamped);
    },
    [total],
  );

  const handleRestart = useCallback(() => {
    setInstantThrough(0);
    setVisibleCount(total > 0 ? 1 : 0);
    setPlaying(total > 1);
    setUserScrolledUp(false);
  }, [total]);

  const handleStepForward = useCallback(() => {
    setPlaying(false);
    setVisibleCount((c) => {
      const next = Math.min(total, c + 1);
      const step = schedule[c];
      if (step?.coldGap) pushColdGapToast(step.coldGap.label);
      return next;
    });
  }, [total, schedule, pushColdGapToast]);

  const persistExportBlob = useCallback(
    async (
      blob: Blob,
      suggestedName: string,
      extension: 'html' | 'webm' | 'png',
      encoding: 'utf8' | 'base64',
    ): Promise<string> => {
      const filename = `${suggestedName}.${extension}`;
      if (saveExportMutation?.mutateAsync) {
        try {
          const content = encoding === 'utf8' ? await blob.text() : await blobToBase64(blob);
          const res = await saveExportMutation.mutateAsync({
            suggestedName,
            extension,
            encoding,
            content,
          });
          if (res.saved && 'filePath' in res && res.filePath) {
            return `已保存至 ${res.filePath}`;
          }
          if ('cancelled' in res && res.cancelled) {
            return '已取消保存';
          }
        } catch {
          // 桌面另存失败或 Web 端走浏览器下载兜底
        }
      }
      triggerBrowserDownload(blob, filename);
      return `已触发下载 ${filename}`;
    },
    [saveExportMutation],
  );

  const runExportWithMode = useCallback(
    async (kind: TheaterExportKind, modeForExport: TheaterPrivacyMode) => {
      setPendingExport(null);
      if (modeForExport !== privacyMode) {
        onChangePrivacyMode(modeForExport);
      }
      const targetView =
        modeForExport === privacyMode ? anonView : anonymizeTheaterPacket(packet, modeForExport);
      const targetPacket = targetView.packet;
      const modeSuffix =
        modeForExport === 'original' ? '原样' : modeForExport === 'alias' ? '代号脱敏' : '彻底匿名';
      const baseTitle =
        modeForExport === 'original' ? targetPacket.title || '聊天实况剧场' : '聊天实况剧场';
      const suggestedName = `${baseTitle}-${modeSuffix}`;

      const avatarEntries =
        modeForExport === 'original'
          ? targetPacket.messages.map((m) => ({
              key: m.senderUid || m.senderUin || m.senderName,
              url: resolveAvatarForSender(m, 'original', conversation, user),
            }))
          : [];

      if (kind === 'html') {
        setExportState({
          kind: 'html',
          busy: true,
          percent: 35,
          message: '正在打包离线互动 HTML…',
        });
        try {
          const inlinedAvatars =
            modeForExport === 'original'
              ? await inlineParticipantAvatars(avatarEntries)
              : undefined;
          const isDark =
            document.documentElement.getAttribute('data-theme') === 'dark' ||
            document.documentElement.classList.contains('dark');
          const html = buildOfflineTheaterHtml(targetPacket, {
            privacyMode: modeForExport,
            antiRecallEasterEgg,
            compressColdGaps,
            coldGapThresholdSec,
            initialTheme: isDark ? 'dark' : 'light',
            inlinedAvatars,
          });
          const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
          const doneMsg = await persistExportBlob(blob, suggestedName, 'html', 'utf8');
          setExportState({
            kind: 'html',
            busy: false,
            percent: 100,
            message: doneMsg,
            donePath: doneMsg,
          });
        } catch (err) {
          setExportState({
            kind: 'html',
            busy: false,
            percent: 0,
            message: '',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (kind === 'png') {
        setExportState({
          kind: 'png',
          busy: true,
          percent: 45,
          message: '正在渲染舞台高清 PNG 截图…',
        });
        try {
          const blob = await renderTheaterStagePng({
            packet: targetPacket,
            privacyMode: modeForExport,
            antiRecallEasterEgg,
            compressColdGaps,
            coldGapThresholdSec,
            visibleCount: Math.max(1, visibleCount),
            avatarEntries,
          });
          const doneMsg = await persistExportBlob(blob, suggestedName, 'png', 'base64');
          setExportState({
            kind: 'png',
            busy: false,
            percent: 100,
            message: doneMsg,
            donePath: doneMsg,
          });
        } catch (err) {
          setExportState({
            kind: 'png',
            busy: false,
            percent: 0,
            message: '',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // WebM 视频导出
      if (!webmSupport.supported) {
        setExportState({
          kind: 'webm',
          busy: false,
          percent: 0,
          message: '',
          error:
            webmSupport.reason ||
            '当前环境不支持 WebM 录制，请使用「导出离线 HTML」或「舞台 PNG 截图」。',
        });
        return;
      }

      const ac = new AbortController();
      exportAbortRef.current = ac;
      setExportState({
        kind: 'webm',
        busy: true,
        percent: 0,
        message: '正在录制高清舞台 WebM 视频…',
      });
      try {
        const blob = await recordTheaterWebm({
          packet: targetPacket,
          privacyMode: modeForExport,
          speed,
          antiRecallEasterEgg,
          compressColdGaps,
          coldGapThresholdSec,
          avatarEntries,
          signal: ac.signal,
          onProgress: ({ percent, current, total: tot }) => {
            setExportState({
              kind: 'webm',
              busy: true,
              percent,
              message: `正在录制舞台视频（${current}/${tot} 条，${percent}%）…`,
            });
          },
        });
        const doneMsg = await persistExportBlob(blob, suggestedName, 'webm', 'base64');
        setExportState({
          kind: 'webm',
          busy: false,
          percent: 100,
          message: doneMsg,
          donePath: doneMsg,
        });
      } catch (err) {
        const aborted = err instanceof DOMException && err.name === 'AbortError';
        setExportState({
          kind: 'webm',
          busy: false,
          percent: 0,
          message: aborted ? '已取消视频录制' : '',
          ...(aborted ? {} : { error: err instanceof Error ? err.message : String(err) }),
        });
      } finally {
        exportAbortRef.current = null;
      }
    },
    [
      privacyMode,
      onChangePrivacyMode,
      anonView,
      packet,
      conversation,
      user,
      antiRecallEasterEgg,
      compressColdGaps,
      coldGapThresholdSec,
      persistExportBlob,
      visibleCount,
      webmSupport,
      speed,
    ],
  );

  // 卸载时中止可能仍在跑的录制任务
  useEffect(() => () => exportAbortRef.current?.abort(), []);

  const currentMessage = activePacket.messages[Math.max(0, visibleCount - 1)];
  const finished = total > 0 && visibleCount >= total;
  const exportLabel =
    pendingExport === 'webm'
      ? 'WebM 视频'
      : pendingExport === 'html'
        ? '离线互动 HTML'
        : '舞台 PNG 截图';

  return (
    <div className="weq-ct-stage-shell">
      {/* 剧场顶栏：返回 / 统计摘要 / 脱敏三态切换 / 防撤回彩蛋 / 导出入口 */}
      <div className="weq-ct-stage-toolbar">
        <div className="weq-ct-stage-left">
          {canBackToHighlights ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm weq-ct-btn-ghost"
              onClick={onBackToHighlights}
            >
              <ChevronLeft size={15} aria-hidden />
              片段列表
            </button>
          ) : null}
          <span className="weq-ct-stage-sub weq-number">
            <span>{activePacket.stats.totalMessages} 条消息</span>
            <span>{activePacket.stats.participantCount} 人参与</span>
            {activePacket.stats.recallCount > 0 ? (
              <span>{activePacket.stats.recallCount} 撤回</span>
            ) : null}
          </span>
        </div>

        <div className="weq-ct-stage-actions">
          {/* 隐私脱敏三态切换（默认原样回放） */}
          <div className="weq-ct-privacy-switch" role="group" aria-label="隐私脱敏模式">
            {(
              [
                { id: 'original', label: '原样', icon: Shield },
                { id: 'alias', label: '代号脱敏', icon: ShieldCheck },
                { id: 'anonymous', label: '彻底匿名', icon: ShieldAlert },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                className={privacyMode === id ? 'weq-ct-seg is-active' : 'weq-ct-seg'}
                aria-pressed={privacyMode === id}
                onClick={() => onChangePrivacyMode(id)}
              >
                <Icon size={13} aria-hidden />
                {label}
              </button>
            ))}
          </div>

          {/* 防撤回彩蛋开关（默认开启） */}
          <button
            type="button"
            className={antiRecallEasterEgg ? 'weq-ct-toggle-btn is-active' : 'weq-ct-toggle-btn'}
            aria-pressed={antiRecallEasterEgg}
            onClick={() => onChangeAntiRecallEasterEgg(!antiRecallEasterEgg)}
            title="开启后，有防撤回留存原文的消息会先闪烁展示约 1.2 秒再淡出变为撤回灰条"
          >
            <RotateCcw size={13} aria-hidden />
            防撤回彩蛋
          </button>

          {/* 导出按钮组（次级工具按钮，避免与播控主按钮争抢视觉重心） */}
          <div className="weq-ct-export-group">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm"
              disabled={Boolean(exportState?.busy) || total === 0}
              onClick={() => setPendingExport('webm')}
              title={
                webmSupport.supported ? undefined : webmSupport.reason || '当前环境不支持 WebM 录制'
              }
            >
              <Film size={14} aria-hidden />
              导出 WebM
            </button>
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm"
              disabled={Boolean(exportState?.busy) || total === 0}
              onClick={() => setPendingExport('html')}
            >
              <FileCode2 size={14} aria-hidden />
              离线 HTML
            </button>
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm weq-ct-btn-icon"
              disabled={Boolean(exportState?.busy) || total === 0}
              onClick={() => setPendingExport('png')}
              title="导出当前舞台 PNG 截图"
              aria-label="导出舞台 PNG 截图"
            >
              <Camera size={14} aria-hidden />
            </button>
          </div>
        </div>
      </div>

      {/* 脱敏风险提示（来自 mergeForward/anonymize.ts） */}
      {privacyMode !== 'original' && anonView.warnings.length > 0 ? (
        <div className="weq-ct-notice-bar" role="status">
          <AlertTriangle size={14} aria-hidden />
          <span>
            已启用「{privacyModeLabel(privacyMode)}」（
            {anonView.warnings.map((w) => w.message).join('；')}）
          </span>
        </div>
      ) : null}

      {/* 导出前脱敏状态确认条（不阻塞用户决定） */}
      {pendingExport ? (
        <div className="weq-ct-export-confirm" role="dialog" aria-label="导出前脱敏状态确认">
          <div className="weq-ct-export-confirm-body">
            <div className="weq-ct-export-confirm-title">
              {privacyMode === 'original' ? (
                <ShieldAlert size={16} aria-hidden />
              ) : (
                <ShieldCheck size={16} aria-hidden />
              )}
              <strong>
                导出{exportLabel}（当前：{privacyModeLabel(privacyMode)}）
              </strong>
            </div>
            {pendingExport === 'webm' && !webmSupport.supported ? (
              <p className="weq-ct-export-confirm-desc">
                {webmSupport.reason}。你可以直接改用「离线互动 HTML」或「舞台 PNG 截图」。
              </p>
            ) : privacyMode === 'original' ? (
              <p className="weq-ct-export-confirm-desc">
                当前为原样回放，导出物会保留真实昵称、头像与正文。是否先切换脱敏再导出？也可以直接按原样继续。
              </p>
            ) : (
              <p className="weq-ct-export-confirm-desc">
                导出文件将严格按「{privacyModeLabel(privacyMode)}
                」生成，不包含真实昵称、头像、群号与装扮。
              </p>
            )}
          </div>
          <div className="weq-ct-export-confirm-actions">
            {pendingExport === 'webm' && !webmSupport.supported ? (
              <>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                  onClick={() => void runExportWithMode('html', privacyMode)}
                >
                  <FileCode2 size={14} aria-hidden />
                  改导离线 HTML
                </button>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-sm"
                  onClick={() => void runExportWithMode('png', privacyMode)}
                >
                  <Camera size={14} aria-hidden />
                  改导 PNG 截图
                </button>
              </>
            ) : privacyMode === 'original' ? (
              <>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                  onClick={() => void runExportWithMode(pendingExport, 'alias')}
                >
                  切代号脱敏并导出
                </button>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-sm"
                  onClick={() => void runExportWithMode(pendingExport, 'anonymous')}
                >
                  切彻底匿名并导出
                </button>
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-sm weq-ct-btn-ghost"
                  onClick={() => void runExportWithMode(pendingExport, 'original')}
                >
                  仍按原样导出
                </button>
              </>
            ) : (
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                onClick={() => void runExportWithMode(pendingExport, privacyMode)}
              >
                确认导出{exportLabel}
              </button>
            )}
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm weq-ct-btn-icon"
              onClick={() => setPendingExport(null)}
              aria-label="取消导出"
            >
              <X size={14} aria-hidden />
            </button>
          </div>
        </div>
      ) : null}

      {/* 导出进度 / 结果反馈条 */}
      {exportState ? (
        <div className={cn('weq-ct-export-status', exportState.error && 'is-error')} role="status">
          <div className="weq-ct-export-status-text">
            {exportState.busy ? <LoadingSpinner size="sm" /> : null}
            <span>{exportState.error || exportState.message}</span>
          </div>
          {exportState.busy ? (
            <div className="weq-ct-export-status-right">
              <div className="weq-ct-export-bar">
                <span style={{ width: `${exportState.percent}%` }} />
              </div>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-sm weq-ct-btn-ghost"
                onClick={() => exportAbortRef.current?.abort()}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm weq-ct-btn-icon"
              onClick={() => setExportState(null)}
              aria-label="关闭提示"
            >
              <X size={14} aria-hidden />
            </button>
          )}
        </div>
      ) : null}

      {/* 实况剧场主舞台 */}
      <div className="weq-ct-stage-viewport-wrap">
        <div
          ref={stageRef}
          className="weq-ct-stage-viewport"
          onScroll={handleStageScroll}
          aria-live="polite"
        >
          {total === 0 ? (
            <div className="weq-ct-state">
              <EmptyState
                compact
                title="当前片段没有可回放的消息"
                body="请返回挑选其他片段，或在聊天记录中重新选择消息。"
              />
            </div>
          ) : (
            activePacket.messages.slice(0, visibleCount).map((msg, idx) => {
              const step = schedule[idx];
              const avatarUrl = resolveAvatarForSender(msg, privacyMode, conversation, user);
              return (
                <div key={msg.id} className="weq-ct-step-group">
                  {step?.coldGap ? (
                    <div className="weq-ct-cold-gap-divider">
                      <span>{step.coldGap.label}</span>
                    </div>
                  ) : null}
                  <TheaterStageRow
                    msg={msg}
                    privacyMode={privacyMode}
                    avatarUrl={avatarUrl}
                    antiRecallEasterEgg={antiRecallEasterEgg}
                    instant={idx < instantThrough}
                  />
                </div>
              );
            })
          )}
        </div>

        {/* 手动上翻后一键回到最新出场 */}
        {userScrolledUp ? (
          <button type="button" className="weq-ct-scroll-latest" onClick={scrollToLatest}>
            <ArrowDown size={14} aria-hidden />
            回到最新出场
          </button>
        ) : null}
      </div>

      {/* 底部播控条 */}
      <div className="weq-ct-transport">
        <div className="weq-ct-scrubber-row">
          <span className="weq-ct-counter weq-number">
            {visibleCount} / {total}
          </span>
          <input
            type="range"
            className="weq-ct-scrubber"
            min={0}
            max={total}
            value={visibleCount}
            aria-label="回放进度"
            onChange={(ev) => handleScrub(Number(ev.target.value))}
          />
          <span className="weq-ct-clock weq-number">
            {currentMessage ? formatTheaterClock(currentMessage.sendTime) : '--:--'}
          </span>
        </div>

        <div className="weq-ct-controls-row">
          <div className="weq-ct-controls-group">
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
              disabled={total === 0}
              onClick={() => {
                if (finished) {
                  handleRestart();
                } else {
                  setPlaying((p) => !p);
                }
              }}
            >
              {playing ? (
                <Pause size={14} aria-hidden />
              ) : finished ? (
                <RotateCcw size={14} aria-hidden />
              ) : (
                <Play size={14} aria-hidden />
              )}
              {playing ? '暂停' : finished ? '重播' : '播放'}
            </button>
            {!finished ? (
              <button
                type="button"
                className="weq-set-btn weq-set-btn-sm"
                disabled={total === 0}
                onClick={handleRestart}
              >
                <RotateCcw size={14} aria-hidden />
                重播
              </button>
            ) : null}
            <button
              type="button"
              className="weq-set-btn weq-set-btn-sm"
              disabled={visibleCount >= total}
              onClick={handleStepForward}
            >
              <SkipForward size={14} aria-hidden />
              下一条
            </button>
          </div>

          <div className="weq-ct-controls-group">
            <div className="weq-ct-speed-group" role="group" aria-label="播放倍速">
              {THEATER_SPEED_OPTIONS.map((sp) => (
                <button
                  key={sp}
                  type="button"
                  className={speed === sp ? 'weq-ct-seg is-active' : 'weq-ct-seg'}
                  aria-pressed={speed === sp}
                  onClick={() => setSpeed(sp)}
                >
                  {sp}x
                </button>
              ))}
            </div>

            <div className="weq-ct-coldgap-control">
              <button
                type="button"
                className={compressColdGaps ? 'weq-ct-toggle-btn is-active' : 'weq-ct-toggle-btn'}
                aria-pressed={compressColdGaps}
                onClick={() => setCompressColdGaps((v) => !v)}
              >
                <Timer size={13} />
                压缩冷场
              </button>
              {compressColdGaps ? (
                <select
                  className="weq-ct-select"
                  aria-label="冷场压缩阈值"
                  value={coldGapThresholdSec}
                  onChange={(ev) => setColdGapThresholdSec(Number(ev.target.value))}
                >
                  {THEATER_COLD_GAP_PRESETS.map((opt) => (
                    <option key={opt.sec} value={opt.sec}>
                      ≥ {opt.label}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
