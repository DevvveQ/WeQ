import { TimeLabel } from './TimeLabel';
import { clockFormatter, formatDateTime, timeDate } from '@weq/time';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { beijingDay } from '../lib/messageCalendar';
import { useOutgoingMetadataMotion } from '../hooks/useOutgoingMetadataMotion';
import { subscribeResponsiveLayout } from '../lib/responsiveLayout';
import type { Conversation, Message } from '../im-template/template/types';
import { deviceSourceInferredKind } from '../../../shared/message_device_source';
import '../styles/message-metadata.css';
import { cn } from '../lib/utils';
import { CopyButton } from './CopyButton';
import { MessageDeviceIcon } from './MessageDeviceIcon';
import { OutgoingSendProgress, type OutgoingSendProgressState } from './OutgoingSendProgress';
import {
  MESSAGE_META_SURFACE_POLICY,
  MessageDeviceDirectoryContext,
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
  ShowMessageTimeSecondsContext,
  chooseSideMetaLayout,
  messageSequence,
  messageLocatorText,
  resolveEffectiveMetaMode,
  resolveMessageDeviceView,
  showsRoamingSource,
  type MessageDisplaySurface,
  type MessageProvenanceSource,
} from './MessageProvenance.shared';

type MessageMetadataSource = Partial<
  Pick<
    Message,
    | 'id'
    | 'msgId'
    | 'msgSeq'
    | 'createdAt'
    | 'sourceFormat'
    | 'sentFromWeq'
    | 'localSent'
    | 'forwardSnapshot'
    | 'optimistic'
    | 'optimisticRejected'
    | 'outgoingId'
  > &
    MessageProvenanceSource
>;

const DEVICE_SLOT_TRANSITION_MS = 180;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

interface SendingSlotTransitionState {
  isSending: boolean;
  transferId?: string;
  outgoingToHost: boolean;
  exitingSending: OutgoingSendProgressState | null;
  enteringDevice: boolean;
}

/**
 * 发送中转圈结束后在同一设备位原位衔接：
 * - 在渲染阶段同步转入退出态，保证 key="sending" 不经历卸载重挂，转圈相位连续不跳回 0deg；
 * - 失败、退回排队或开启减少动态效果时直接切换，不保留退出残留层。
 */
function useSendingSlotTransition(
  sendingState: OutgoingSendProgressState | null,
  hasAlwaysDevice: boolean,
  allowHandoff: boolean,
): {
  exitingSending: OutgoingSendProgressState | null;
  enteringDevice: boolean;
} {
  const isSending = Boolean(sendingState);
  const transferId = sendingState?.transferId;
  const outgoingToHost = Boolean(sendingState?.outgoingToHost);
  const [state, setState] = useState<SendingSlotTransitionState>(() => ({
    isSending,
    transferId,
    outgoingToHost,
    exitingSending: null,
    enteringDevice: false,
  }));

  if (
    isSending !== state.isSending ||
    (isSending && (transferId !== state.transferId || outgoingToHost !== state.outgoingToHost))
  ) {
    if (isSending) {
      setState({
        isSending: true,
        transferId,
        outgoingToHost,
        exitingSending: null,
        enteringDevice: false,
      });
    } else if (state.isSending && allowHandoff && !prefersReducedMotion()) {
      setState({
        isSending: false,
        transferId: undefined,
        outgoingToHost: false,
        exitingSending: {
          transferId: state.transferId,
          outgoingToHost: state.outgoingToHost,
        },
        enteringDevice: hasAlwaysDevice,
      });
    } else {
      setState({
        isSending: false,
        transferId: undefined,
        outgoingToHost: false,
        exitingSending: null,
        enteringDevice: false,
      });
    }
  }

  const transitionActive = Boolean(state.exitingSending || state.enteringDevice);
  useEffect(() => {
    if (!transitionActive) return;
    const timer = window.setTimeout(() => {
      setState((current) =>
        current.exitingSending || current.enteringDevice
          ? { ...current, exitingSending: null, enteringDevice: false }
          : current,
      );
    }, DEVICE_SLOT_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [transitionActive]);

  return {
    exitingSending: isSending ? null : state.exitingSending,
    enteringDevice: isSending ? false : state.enteringDevice,
  };
}

const effectiveMode = resolveEffectiveMetaMode;

export function MessageSequenceLabel({
  seq,
  copyText,
  ref,
  inMenu = false,
}: {
  seq: string;
  copyText?: string;
  ref?: Ref<HTMLSpanElement>;
  inMenu?: boolean;
}) {
  const label = `seq ${seq}`;
  const copied = copyText ?? label;
  const hasLocator = copied !== label;
  return (
    <span ref={ref} className="weq-message-seq">
      <CopyButton
        text={copied}
        className="weq-message-seq-copy"
        title={hasLocator ? `复制消息定位信息：${copied}` : '复制消息序号'}
        aria-label={hasLocator ? `复制消息定位信息 ${seq}` : `复制消息序号 ${seq}`}
        role={inMenu ? 'menuitem' : undefined}
        tabIndex={inMenu ? -1 : undefined}
      >
        seq <span className="weq-number weq-number-inherit">{seq}</span>
      </CopyButton>
    </span>
  );
}

/** 系统提示沿用 title + 右键菜单查看时间，不加悬停淡入。 */
export function SystemMessageContent({
  message,
  conversation,
  children,
  alwaysShowTime = false,
  alwaysShowDate = false,
  showMetadata = false,
  showDevice = true,
}: {
  message: MessageMetadataSource;
  conversation?: Conversation | null;
  children?: ReactNode;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showMetadata?: boolean;
  showDevice?: boolean;
}) {
  const showDate = useContext(ShowMessageDateContext);
  const showTime = useContext(ShowMessageTimeContext);
  const full =
    showDate !== 'off' || showTime !== 'off' || alwaysShowTime || alwaysShowDate
      ? formatDateTime(message.createdAt, 'second')
      : '';
  return (
    <div className="weq-system-message-content" title={full ? `${full}（北京时间）` : undefined}>
      {children}
      <MessageProvenance
        message={message}
        conversation={conversation}
        surface={showMetadata ? 'independent' : 'system'}
        system={!showMetadata}
        placement="heading"
        alwaysShowTime={alwaysShowTime}
        alwaysShowDate={alwaysShowDate}
        showDevice={showDevice}
        allowHoverFade={false}
      />
    </div>
  );
}

function roamingNode(message: MessageMetadataSource) {
  return (
    <span
      className="weq-message-roaming"
      title={
        message.sourceFormat === 'native'
          ? '来自原生 QQ SDK 的漫游记录；QQ 可能自行更新客户端缓存'
          : '来自 WeQ 漫游缓存，未写入 QQ 原始数据库'
      }
    >
      漫游
    </span>
  );
}

function clearSideMetaLayout(side: HTMLDivElement) {
  delete side.dataset.sideMetaLayout;
  side.style.removeProperty('--weq-side-meta-width');
}

function syncSideHoverMetaMaxWidth(side: HTMLDivElement) {
  if (document.documentElement.dataset.weqLayout === 'single') {
    side.style.removeProperty('--weq-side-hover-max-width');
    return;
  }
  const row = side.parentElement;
  const line = side.closest<HTMLElement>('.message-line');
  const content = row?.querySelector<HTMLElement>(
    ':scope > .weq-collapsible-wrap, :scope > .message-content',
  );
  if (!row || !line || !content) {
    side.style.removeProperty('--weq-side-hover-max-width');
    return;
  }
  const lineRect = line.getBoundingClientRect();
  const contentRect = content.getBoundingClientRect();
  if (lineRect.width <= 0 || contentRect.width <= 0) {
    side.style.removeProperty('--weq-side-hover-max-width');
    return;
  }
  const isMine = line.classList.contains('mine');
  const sideStyle = getComputedStyle(side);
  const sideGap =
    Number.parseFloat(isMine ? sideStyle.paddingInlineEnd : sideStyle.paddingInlineStart) || 8;
  const rawAvailable =
    (isMine ? contentRect.left - lineRect.left : lineRect.right - contentRect.right) - sideGap;
  if (rawAvailable <= 0) {
    side.style.removeProperty('--weq-side-hover-max-width');
    return;
  }
  const next = `${Math.max(48, Math.floor(rawAvailable))}px`;
  if (side.style.getPropertyValue('--weq-side-hover-max-width') !== next) {
    side.style.setProperty('--weq-side-hover-max-width', next);
  }
}

function measureAndApplySideMetaLayout(side: HTMLDivElement) {
  if (document.documentElement.dataset.weqLayout !== 'single') {
    clearSideMetaLayout(side);
    return;
  }
  const row = side.parentElement;
  const content = row?.querySelector<HTMLElement>(
    ':scope > .weq-collapsible-wrap, :scope > .message-content',
  );
  const alwaysGroup = side.querySelector<HTMLElement>(
    ':scope > .weq-message-provenance.is-side > .weq-meta-always-group',
  );
  if (!row || !content || !alwaysGroup || alwaysGroup.children.length === 0) {
    clearSideMetaLayout(side);
    return;
  }
  const rowWidth = row.clientWidth;
  if (rowWidth <= 0) {
    clearSideMetaLayout(side);
    return;
  }
  const contentRect = content.getBoundingClientRect();
  const contentStyle = getComputedStyle(content);
  const trimStart = Math.min(0, Number.parseFloat(contentStyle.marginTop) || 0);
  const trimEnd = Math.min(0, Number.parseFloat(contentStyle.marginBottom) || 0);
  const messageHeight = Math.max(0, contentRect.height + trimStart + trimEnd);
  const rowStyle = getComputedStyle(row);
  const sideGap = Number.parseFloat(rowStyle.columnGap) || 6;
  const actionEls = Array.from(
    side.querySelectorAll<HTMLElement>(':scope > :is(.weq-message-repeat, .weq-message-sending)'),
  );
  const actionGap =
    actionEls.length > 0 ? Number.parseFloat(getComputedStyle(side).columnGap) || 6 : 0;
  let actionWidth = 0;
  let actionHeight = 0;
  for (let index = 0; index < actionEls.length; index++) {
    const rect = actionEls[index]!.getBoundingClientRect();
    actionWidth += rect.width + (index > 0 ? actionGap : 0);
    actionHeight = Math.max(actionHeight, rect.height);
  }
  const groupStyle = getComputedStyle(alwaysGroup);
  const metaGapX = Number.parseFloat(groupStyle.columnGap) || 6;
  const metaGapY = Number.parseFloat(groupStyle.rowGap) || 2;
  const items = Array.from(alwaysGroup.children, (child) => {
    const rect = child.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  const result = chooseSideMetaLayout({
    availableWidth: rowWidth - contentRect.width - sideGap,
    messageHeight,
    items,
    actionWidth,
    actionHeight,
    actionGap,
    metaGapX,
    metaGapY,
    bottomInset: 2,
  });
  if (side.dataset.sideMetaLayout !== result.mode) {
    side.dataset.sideMetaLayout = result.mode;
  }
  if (result.mode === 'stacked' && result.stackedWidth !== undefined) {
    const nextWidth = `${result.stackedWidth}px`;
    if (side.style.getPropertyValue('--weq-side-meta-width') !== nextWidth) {
      side.style.setProperty('--weq-side-meta-width', nextWidth);
    }
  } else {
    side.style.removeProperty('--weq-side-meta-width');
  }
}

export function MessageSideSlot({
  action,
  hoverActions,
  sendingState,
  message,
  conversation,
  surface = 'timeline',
  system = false,
  precision = 'second',
  animate = false,
  showSequence = true,
  allowHoverFade = true,
  hideTime = false,
  hideSending = false,
  onOpenDeviceDetails,
}: {
  action?: ReactNode;
  hoverActions?: ReactNode;
  sendingState?: OutgoingSendProgressState | null;
  message: MessageMetadataSource;
  conversation?: Conversation | null;
  surface?: MessageDisplaySurface;
  system?: boolean;
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  showSequence?: boolean;
  allowHoverFade?: boolean;
  /** 气泡内时间模式接管时间时，仅隐藏侧栏时间，保留 seq/漫游/设备/+1/快捷栏。 */
  hideTime?: boolean;
  /** 气泡内时间模式接管发送中转圈时，隐藏侧栏发送中指示。 */
  hideSending?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  const sideSendingState = hideSending ? null : sendingState;
  const {
    node: provenance,
    hasAlwaysMeta,
    hasHoverMeta,
    layoutKey,
    inlineSendingActive,
  } = useMessageProvenanceNode({
    message,
    conversation,
    surface,
    system,
    placement: 'side',
    precision,
    animate,
    showSequence,
    allowHoverFade,
    hideTime,
    onOpenDeviceDetails,
    sendingState: sideSendingState,
  });
  const effectiveAction =
    sideSendingState && !inlineSendingActive ? (
      <OutgoingSendProgress
        transferId={sideSendingState.transferId}
        outgoingToHost={sideSendingState.outgoingToHost}
      />
    ) : (
      action
    );
  const sideRef = useRef<HTMLDivElement>(null);
  const markedParentsRef = useRef<{ row: HTMLElement | null; bubble: HTMLElement | null }>({
    row: null,
    bubble: null,
  });
  const [singleLayout, setSingleLayout] = useState(
    () =>
      typeof document !== 'undefined' && document.documentElement.dataset.weqLayout === 'single',
  );
  const hasAction = Boolean(effectiveAction);

  useLayoutEffect(() => {
    const side = sideRef.current;
    if (!side) return;
    const row = side.parentElement;
    const bubble = row?.parentElement ?? null;
    if (!hasAlwaysMeta) {
      delete side.dataset.hasAlwaysMeta;
      if (markedParentsRef.current.row) delete markedParentsRef.current.row.dataset.hasAlwaysMeta;
      if (markedParentsRef.current.bubble) {
        delete markedParentsRef.current.bubble.dataset.hasAlwaysMeta;
      }
      markedParentsRef.current = { row: null, bubble: null };
      if (row) delete row.dataset.hasAlwaysMeta;
      if (bubble) delete bubble.dataset.hasAlwaysMeta;
      clearSideMetaLayout(side);
      return;
    }
    const prev = markedParentsRef.current;
    if (prev.row && prev.row !== row) delete prev.row.dataset.hasAlwaysMeta;
    if (prev.bubble && prev.bubble !== bubble) delete prev.bubble.dataset.hasAlwaysMeta;
    markedParentsRef.current = { row, bubble };
    side.dataset.hasAlwaysMeta = '1';
    if (row) row.dataset.hasAlwaysMeta = '1';
    if (bubble) bubble.dataset.hasAlwaysMeta = '1';
    const update = () => {
      const nextSingle = document.documentElement.dataset.weqLayout === 'single';
      setSingleLayout((prev) => (prev === nextSingle ? prev : nextSingle));
      measureAndApplySideMetaLayout(side);
    };
    update();
    const unsubscribe = subscribeResponsiveLayout(update);
    const content = row?.querySelector<HTMLElement>(
      ':scope > .weq-collapsible-wrap, :scope > .message-content',
    );
    const observer =
      singleLayout && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (observer && row) {
      observer.observe(row);
      if (content) observer.observe(content);
    }
    return () => {
      unsubscribe();
      observer?.disconnect();
    };
  }, [hasAlwaysMeta, hasAction, layoutKey, singleLayout]);

  useLayoutEffect(
    () => () => {
      const { row, bubble } = markedParentsRef.current;
      if (row) delete row.dataset.hasAlwaysMeta;
      if (bubble) delete bubble.dataset.hasAlwaysMeta;
      markedParentsRef.current = { row: null, bubble: null };
    },
    [],
  );

  useEffect(() => {
    const side = sideRef.current;
    const row = side?.parentElement;
    if (!side || !row || !hasHoverMeta) {
      side?.style.removeProperty('--weq-side-hover-max-width');
      return;
    }
    const sync = () => syncSideHoverMetaMaxWidth(side);
    row.addEventListener('pointerenter', sync);
    row.addEventListener('focusin', sync);
    return () => {
      row.removeEventListener('pointerenter', sync);
      row.removeEventListener('focusin', sync);
    };
  }, [hasHoverMeta]);

  if (!effectiveAction && !provenance && !hoverActions) return null;
  const hoverBarOnly = Boolean(hoverActions && !effectiveAction && !provenance);
  return (
    <div ref={sideRef} className={cn('weq-message-side', hoverBarOnly && 'is-hover-bar-only')}>
      {effectiveAction}
      {provenance}
      {hoverActions}
    </div>
  );
}

export function MessageProvenance(props: {
  message: MessageMetadataSource;
  conversation?: Conversation | null;
  /** 必填布局位置，避免把侧栏元数据误塞进 heading。 */
  placement: 'side' | 'heading';
  surface?: MessageDisplaySurface;
  system?: boolean;
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showSequence?: boolean;
  showDevice?: boolean;
  allowHoverFade?: boolean;
  hideTime?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  return useMessageProvenanceNode(props).node;
}

function useMessageProvenanceNode({
  message,
  conversation,
  placement,
  surface,
  system = false,
  precision = 'second',
  animate = false,
  alwaysShowTime = false,
  alwaysShowDate = false,
  showSequence = true,
  showDevice = true,
  allowHoverFade = true,
  hideTime = false,
  onOpenDeviceDetails,
  sendingState = null,
}: {
  message: MessageMetadataSource;
  conversation?: Conversation | null;
  placement: 'side' | 'heading';
  surface?: MessageDisplaySurface;
  system?: boolean;
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showSequence?: boolean;
  showDevice?: boolean;
  allowHoverFade?: boolean;
  hideTime?: boolean;
  onOpenDeviceDetails?: () => void;
  sendingState?: OutgoingSendProgressState | null;
}) {
  const seqMode = useContext(ShowMessageSeqContext);
  const dateMode = useContext(ShowMessageDateContext);
  const timeMode = useContext(ShowMessageTimeContext);
  const showTimeSeconds = useContext(ShowMessageTimeSecondsContext);
  const roamingMode = useContext(ShowMessageRoamingContext);
  const deviceMode = useContext(ShowMessageDeviceContext);
  const deviceDirectory = useContext(MessageDeviceDirectoryContext);

  const resolvedSurface: MessageDisplaySurface =
    surface ?? (system ? 'system' : placement === 'heading' ? 'independent' : 'timeline');
  const policy = MESSAGE_META_SURFACE_POLICY[resolvedSurface];

  const effectiveSeqMode =
    !system && showSequence ? effectiveMode(policy.seq, seqMode, false, allowHoverFade) : 'off';
  const effectiveDateMode = system
    ? alwaysShowDate
      ? 'always'
      : alwaysShowTime
        ? effectiveMode('follow', dateMode, false, allowHoverFade)
        : 'off'
    : effectiveMode(policy.date, dateMode, alwaysShowDate, allowHoverFade);
  const effectiveTimeMode = hideTime
    ? 'off'
    : system
      ? alwaysShowTime
        ? 'always'
        : 'off'
      : effectiveMode(policy.time, timeMode, alwaysShowTime, allowHoverFade);
  const effectiveRoamingMode = showsRoamingSource(message)
    ? effectiveMode(policy.roaming, roamingMode, false, allowHoverFade)
    : 'off';

  const isSending = Boolean(sendingState);
  const deviceEnabled = !system && showDevice && policy.device !== 'off' && deviceMode !== 'off';
  const deviceAlwaysEnabled =
    !system && showDevice && policy.device !== 'off' && deviceMode === 'always';

  const { presentation: devicePresentation } = resolveMessageDeviceView(
    message,
    deviceDirectory,
    deviceEnabled && !isSending,
  );
  const effectiveDeviceMode =
    devicePresentation?.iconKind && (allowHoverFade || deviceMode === 'always')
      ? deviceMode
      : 'off';

  const date = timeDate(message.createdAt);
  const day = date && effectiveDateMode !== 'off' ? beijingDay(date) : null;
  const clock =
    date && effectiveTimeMode !== 'off'
      ? clockFormatter.format(date, showTimeSeconds ? 'second' : 'minute')
      : null;
  const seqValue = effectiveSeqMode !== 'off' ? messageSequence(message.msgSeq) : null;

  const sameTimeGroup = day && clock && effectiveDateMode === effectiveTimeMode;
  const combinedTimeText = sameTimeGroup ? `${day} ${clock}` : null;
  const seqRef = useOutgoingMetadataMotion<HTMLSpanElement>(seqValue, animate);

  const hasOtherAlwaysMeta = Boolean(
    effectiveRoamingMode === 'always' ||
      (seqValue && effectiveSeqMode === 'always') ||
      (combinedTimeText && effectiveTimeMode === 'always') ||
      (day && effectiveDateMode === 'always') ||
      (clock && effectiveTimeMode === 'always'),
  );
  const inlineSendingActive =
    placement === 'side' && isSending && (deviceAlwaysEnabled || hasOtherAlwaysMeta);
  const hasAlwaysDevice = effectiveDeviceMode === 'always' && Boolean(devicePresentation?.iconKind);
  const allowSendingHandoff = message.optimistic !== 'failed' && message.optimistic !== 'queued';
  const { exitingSending, enteringDevice } = useSendingSlotTransition(
    inlineSendingActive ? sendingState : null,
    hasAlwaysDevice,
    allowSendingHandoff,
  );
  const activeSending = (inlineSendingActive ? sendingState : null) ?? exitingSending;
  const sendingExiting = !inlineSendingActive && Boolean(exitingSending);

  const alwaysNodes: ReactNode[] = [];
  const hoverNodes: ReactNode[] = [];
  const push = (mode: 'off' | 'hover' | 'always', node: ReactNode) => {
    if (mode === 'always') alwaysNodes.push(node);
    else if (mode === 'hover') hoverNodes.push(node);
  };

  const deviceIconNode =
    effectiveDeviceMode !== 'off' && devicePresentation?.iconKind ? (
      <MessageDeviceIcon
        key="device"
        kind={devicePresentation.iconKind}
        form={devicePresentation.iconForm}
        inferred={deviceSourceInferredKind(devicePresentation.matchKind)}
        label={devicePresentation.iconLabel ?? devicePresentation.platformLabel}
        onClick={
          onOpenDeviceDetails && !message.optimistic
            ? (event) => {
                event.stopPropagation();
                onOpenDeviceDetails();
              }
            : undefined
        }
      />
    ) : null;

  if (placement === 'side' && (activeSending || (animate && hasAlwaysDevice))) {
    const isPadDevice =
      devicePresentation?.iconForm === 'pad' &&
      (devicePresentation.iconKind === 'android' ||
        devicePresentation.iconKind === 'ios' ||
        devicePresentation.iconKind === 'harmonyos' ||
        devicePresentation.iconKind === 'tim');
    alwaysNodes.push(
      <span
        key="device-slot"
        className={isPadDevice ? 'weq-message-device-slot is-pad' : 'weq-message-device-slot'}
      >
        {activeSending ? (
          <span
            key="sending"
            className={
              sendingExiting
                ? 'weq-message-device-slot-layer is-sending is-exiting'
                : 'weq-message-device-slot-layer is-sending'
            }
            aria-hidden={sendingExiting || undefined}
          >
            <OutgoingSendProgress
              transferId={activeSending.transferId}
              outgoingToHost={activeSending.outgoingToHost}
              inline
              exiting={sendingExiting}
            />
          </span>
        ) : null}
        {hasAlwaysDevice && deviceIconNode ? (
          <span
            key="device"
            className={
              enteringDevice
                ? 'weq-message-device-slot-layer is-device is-entering'
                : 'weq-message-device-slot-layer is-device'
            }
          >
            {deviceIconNode}
          </span>
        ) : null}
      </span>,
    );
    if (effectiveDeviceMode === 'hover' && deviceIconNode) {
      hoverNodes.push(deviceIconNode);
    }
  } else if (deviceIconNode) {
    push(effectiveDeviceMode, deviceIconNode);
  }
  if (effectiveRoamingMode !== 'off') {
    push(effectiveRoamingMode, <span key="roaming">{roamingNode(message)}</span>);
  }
  if (seqValue) {
    push(
      effectiveSeqMode,
      <MessageSequenceLabel
        key="seq"
        seq={seqValue}
        copyText={messageLocatorText(seqValue, message, conversation)}
        ref={seqRef}
      />,
    );
  }
  if (sameTimeGroup && combinedTimeText) {
    push(
      effectiveTimeMode,
      <TimeLabel key="datetime" value={message.createdAt} precision={precision} tabbable={false}>
        {combinedTimeText}
      </TimeLabel>,
    );
  } else {
    if (day) {
      push(
        effectiveDateMode,
        <TimeLabel key="date" value={message.createdAt} precision={precision} tabbable={false}>
          {day}
        </TimeLabel>,
      );
    }
    if (clock) {
      push(
        effectiveTimeMode,
        <TimeLabel key="time" value={message.createdAt} precision={precision} tabbable={false}>
          {clock}
        </TimeLabel>,
      );
    }
  }

  if (alwaysNodes.length === 0 && hoverNodes.length === 0) {
    return {
      node: null,
      hasAlwaysMeta: false,
      hasHoverMeta: false,
      layoutKey: '',
      inlineSendingActive,
    };
  }

  const layoutKey = `${activeSending ? '1' : ''}|${effectiveDeviceMode === 'always' ? (devicePresentation?.iconKind ?? '') : ''}|${effectiveDeviceMode === 'always' ? (devicePresentation?.iconForm ?? '') : ''}|${effectiveRoamingMode === 'always' ? '1' : ''}|${effectiveSeqMode === 'always' ? (seqValue ?? '') : ''}|${effectiveDateMode === 'always' || effectiveTimeMode === 'always' ? (combinedTimeText ?? `${effectiveDateMode === 'always' ? (day ?? '') : ''}/${effectiveTimeMode === 'always' ? (clock ?? '') : ''}`) : ''}`;

  if (placement === 'side') {
    const hoverOnly = alwaysNodes.length === 0;
    return {
      hasAlwaysMeta: !hoverOnly,
      hasHoverMeta: hoverNodes.length > 0,
      layoutKey,
      inlineSendingActive,
      node: (
        <span className={`weq-message-provenance is-side${hoverOnly ? ' is-hover-only' : ''}`}>
          {hoverNodes.length > 0 ? (
            <span className="weq-meta-hover-group">{hoverNodes}</span>
          ) : null}
          {alwaysNodes.length > 0 ? (
            <span className="weq-meta-always-group">{alwaysNodes}</span>
          ) : null}
        </span>
      ),
    };
  }

  return {
    hasAlwaysMeta: alwaysNodes.length > 0,
    hasHoverMeta: hoverNodes.length > 0,
    layoutKey,
    inlineSendingActive,
    node: (
      <span className="weq-message-provenance">
        {alwaysNodes}
        {hoverNodes.length > 0 ? <span className="weq-meta-hover-item">{hoverNodes}</span> : null}
      </span>
    ),
  };
}
