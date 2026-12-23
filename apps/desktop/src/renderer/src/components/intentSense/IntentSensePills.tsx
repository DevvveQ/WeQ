import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Award,
  Angry,
  CalendarCheck,
  CircleDot,
  CloudLightning,
  CornerDownRight,
  Crown,
  Eye,
  Hand,
  Heart,
  HeartCrack,
  HelpCircle,
  Info,
  Laugh,
  Drama,
  Frown,
  Hourglass,
  Meh,
  MessageCircle,
  Minus,
  Moon,
  PartyPopper,
  Search,
  Share2,
  Smile,
  Sparkles,
  Sun,
  ThumbsUp,
  Wind,
  Zap,
} from 'lucide-react';
import type { IntentAnalysis } from './context.shared';
import { createLoadingIconSequence } from './loadingIconSequence';
import { synchronizeLoadingAnimationPhase } from './loadingAnimationPhase';

const INTENT_META: Record<string, { label: string; icon: typeof HelpCircle }> = {
  question: { label: '提问', icon: HelpCircle },
  request: { label: '请求', icon: Hand },
  greeting: { label: '问候', icon: Sun },
  share: { label: '分享', icon: Share2 },
  praise: { label: '夸赞', icon: Sparkles },
  vent: { label: '吐槽', icon: CloudLightning },
  joke: { label: '玩梗', icon: Laugh },
  plan: { label: '约定', icon: CalendarCheck },
  info: { label: '通知', icon: Info },
  chat: { label: '闲聊', icon: MessageCircle },
  boast: { label: '炫耀', icon: Crown },
  flattery: { label: '吹捧', icon: Award },
  banter: { label: '调侃', icon: Smile },
  perfunctory: { label: '敷衍', icon: CornerDownRight },
  gossip: { label: '吃瓜', icon: Eye },
  coquetry: { label: '撒娇', icon: Heart },
  other: { label: '其他', icon: CircleDot },
};

const EMOTION_META: Record<string, { label: string; icon: typeof HelpCircle }> = {
  joy: { label: '开心', icon: Smile },
  excitement: { label: '兴奋', icon: PartyPopper },
  admiration: { label: '赞叹', icon: ThumbsUp },
  neutral: { label: '平静', icon: Minus },
  sadness: { label: '低落', icon: Frown },
  anger: { label: '生气', icon: Angry },
  anxiety: { label: '焦虑', icon: Wind },
  affection: { label: '亲昵', icon: Heart },
  fatigue: { label: '疲惫', icon: Moon },
  curiosity: { label: '好奇', icon: Search },
  shock: { label: '震惊', icon: Zap },
  aggrieved: { label: '委屈', icon: HeartCrack },
  irony: { label: '反讽', icon: Drama },
  anticipation: { label: '期待', icon: Hourglass },
  embarrassed: { label: '尴尬', icon: Meh },
};

function intentMeta(kind: string): { label: string; icon: typeof HelpCircle } {
  return INTENT_META[kind] ?? INTENT_META.other!;
}

function emotionLabel(kind: string): string {
  return EMOTION_META[kind]?.label ?? '平静';
}

function IntentPill({
  icon,
  label,
  emotion,
}: {
  icon: ReactNode;
  label: string;
  emotion?: string;
}) {
  return (
    <span className="weq-intent-pill" data-emotion={emotion ?? 'neutral'}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

const INTENT_LOADING_ICONS = Object.values(INTENT_META).map(({ icon }) => icon);
const EMOTION_LOADING_ICONS = Object.values(EMOTION_META).map(({ icon }) => icon);

export function IntentPillPlaceholder({ emotion = false }: { emotion?: boolean }) {
  const Icon = emotion ? Minus : HelpCircle;
  return (
    <span className="weq-intent-pill is-placeholder" aria-hidden>
      <Icon size={14} strokeWidth={1.8} />
    </span>
  );
}

/** 单轮结束后再换图标；离场末帧保持隐藏，避免循环归零时闪回。 */
export function IntentPillLoading({ emotion = false }: { emotion?: boolean }) {
  const icons = emotion ? EMOTION_LOADING_ICONS : INTENT_LOADING_ICONS;
  const reelRef = useRef<HTMLSpanElement>(null);
  const [frame, setFrame] = useState(() => ({
    order: createLoadingIconSequence(icons.length),
    index: 0,
    step: 0,
  }));
  useLayoutEffect(() => {
    const reel = reelRef.current;
    if (!reel) return;
    const synchronize = (): void => synchronizeLoadingAnimationPhase(reel);
    synchronize();
    const motion = reel.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
    motion?.addEventListener('change', synchronize);
    return () => motion?.removeEventListener('change', synchronize);
  }, [frame.step]);
  const Icon = icons[frame.order[frame.index]!]!;
  return (
    <span
      className="weq-intent-pill is-loading"
      data-loading-kind={emotion ? 'emotion' : 'intent'}
      aria-hidden
    >
      <span
        key={frame.step}
        ref={reelRef}
        className="weq-intent-loading-reel"
        onAnimationEnd={(event) => {
          if (event.target !== event.currentTarget) return;
          const index = frame.index + 1;
          setFrame({
            order:
              index === icons.length
                ? createLoadingIconSequence(icons.length, frame.order[frame.index])
                : frame.order,
            index: index % icons.length,
            step: frame.step + 1,
          });
        }}
      >
        <Icon className="weq-intent-loading-icon" size={14} strokeWidth={1.8} />
      </span>
    </span>
  );
}

/** 一对胶囊：意图 + 情绪。 */
export function IntentChips({ result }: { result: IntentAnalysis }) {
  const intent = intentMeta(result.intent);
  const IntentIcon = intent.icon;
  return (
    <>
      <IntentPill icon={<IntentIcon size={12} strokeWidth={2.2} />} label={intent.label} />
      <IntentPill
        icon={<span className="weq-intent-emotion-dot" aria-hidden />}
        label={emotionLabel(result.emotion)}
        emotion={result.emotion}
      />
    </>
  );
}

export function IntentPopoverSummary({ result }: { result: IntentAnalysis }) {
  return (
    <div className="weq-intent-popover-row">
      {intentMeta(result.intent).label} · {emotionLabel(result.emotion)}
    </div>
  );
}
