import { TimeLabel } from './TimeLabel';
import { clockFormatter, formatDateTime, timeDate } from '@weq/time';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { beijingDay } from '../lib/messageCalendar';
import { useOutgoingMetadataMotion } from '../hooks/useOutgoingMetadataMotion';
import { subscribeResponsiveLayout } from '../lib/responsiveLayout';
import type { Conversation, Message } from '../im-template/template/types';
import { deviceSourceInferredKind } from '../../../shared/message_device_source';
import '../styles/message-metadata.css';
import { CopyButton } from './CopyButton';
import { MessageDeviceIcon } from './MessageDeviceIcon';
import {
  MESSAGE_META_SURFACE_POLICY,
  MessageDeviceDirectoryContext,
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
  chooseSideMetaLayout,
  messageSequence,
  messageLocatorText,
  resolveMessageDeviceView,
  showsRoamingSource,
  type MessageDisplaySurface,
  type MessageMetaFieldPolicy,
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
  > &
    MessageProvenanceSource
>;

function effectiveMode(
  policy: MessageMetaFieldPolicy,
  contextMode: 'off' | 'hover' | 'always',
  forced: boolean,
  allowHoverFade: boolean,
): 'off' | 'hover' | 'always' {
  if (forced || policy === 'always') return 'always';
  if (policy === 'off') return 'off';
  return allowHoverFade ? contextMode : contextMode === 'always' ? 'always' : 'off';
}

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
  const actionEl = side.querySelector<HTMLElement>(
    ':scope > :is(.weq-message-repeat, .weq-message-sending)',
  );
  const actionRect = actionEl?.getBoundingClientRect();
  const actionGap = actionEl ? Number.parseFloat(getComputedStyle(side).columnGap) || 6 : 0;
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
    actionWidth: actionRect?.width ?? 0,
    actionHeight: actionRect?.height ?? 0,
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
  message,
  conversation,
  surface = 'timeline',
  system = false,
  precision = 'second',
  animate = false,
  showSequence = true,
  allowHoverFade = true,
  onOpenDeviceDetails,
}: {
  action?: ReactNode;
  message: MessageMetadataSource;
  conversation?: Conversation | null;
  surface?: MessageDisplaySurface;
  system?: boolean;
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  showSequence?: boolean;
  allowHoverFade?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  const {
    node: provenance,
    hasAlwaysMeta,
    layoutKey,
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
    onOpenDeviceDetails,
  });
  const sideRef = useRef<HTMLDivElement>(null);
  const markedParentsRef = useRef<{ row: HTMLElement | null; bubble: HTMLElement | null }>({
    row: null,
    bubble: null,
  });
  const [singleLayout, setSingleLayout] = useState(
    () =>
      typeof document !== 'undefined' && document.documentElement.dataset.weqLayout === 'single',
  );
  const hasAction = Boolean(action);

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

  if (!action && !provenance) return null;
  return (
    <div ref={sideRef} className="weq-message-side">
      {action}
      {provenance}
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
  onOpenDeviceDetails,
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
  onOpenDeviceDetails?: () => void;
}) {
  const seqMode = useContext(ShowMessageSeqContext);
  const dateMode = useContext(ShowMessageDateContext);
  const timeMode = useContext(ShowMessageTimeContext);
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
  const effectiveTimeMode = system
    ? alwaysShowTime
      ? 'always'
      : 'off'
    : effectiveMode(policy.time, timeMode, alwaysShowTime, allowHoverFade);
  const effectiveRoamingMode = showsRoamingSource(message)
    ? effectiveMode(policy.roaming, roamingMode, false, allowHoverFade)
    : 'off';

  const { presentation: devicePresentation } = resolveMessageDeviceView(
    message,
    deviceDirectory,
    !system && showDevice && policy.device !== 'off' && deviceMode !== 'off',
  );
  const effectiveDeviceMode =
    devicePresentation?.iconKind && (allowHoverFade || deviceMode === 'always')
      ? deviceMode
      : 'off';

  const date = timeDate(message.createdAt);
  const day = date && effectiveDateMode !== 'off' ? beijingDay(date) : null;
  const clock = date && effectiveTimeMode !== 'off' ? clockFormatter.format(date) : null;
  const seqValue = effectiveSeqMode !== 'off' ? messageSequence(message.msgSeq) : null;

  const sameTimeGroup = day && clock && effectiveDateMode === effectiveTimeMode;
  const combinedTimeText = sameTimeGroup ? `${day} ${clock}` : null;
  const seqRef = useOutgoingMetadataMotion<HTMLSpanElement>(seqValue, animate);
  const timeRef = useOutgoingMetadataMotion<HTMLTimeElement>(
    combinedTimeText || clock || day || null,
    animate,
  );

  const alwaysNodes: ReactNode[] = [];
  const hoverNodes: ReactNode[] = [];
  const push = (mode: 'off' | 'hover' | 'always', node: ReactNode) => {
    if (mode === 'always') alwaysNodes.push(node);
    else if (mode === 'hover') hoverNodes.push(node);
  };

  if (effectiveDeviceMode !== 'off' && devicePresentation?.iconKind) {
    push(
      effectiveDeviceMode,
      <MessageDeviceIcon
        key="device"
        kind={devicePresentation.iconKind}
        form={devicePresentation.iconForm}
        inferred={deviceSourceInferredKind(devicePresentation.matchKind)}
        label={devicePresentation.iconLabel ?? devicePresentation.platformLabel}
        onClick={
          onOpenDeviceDetails
            ? (event) => {
                event.stopPropagation();
                onOpenDeviceDetails();
              }
            : undefined
        }
      />,
    );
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
      <TimeLabel
        key="datetime"
        ref={timeRef}
        value={message.createdAt}
        precision={precision}
        tabbable={false}
      >
        {combinedTimeText}
      </TimeLabel>,
    );
  } else {
    if (day) {
      push(
        effectiveDateMode,
        <TimeLabel
          key="date"
          ref={!clock ? timeRef : undefined}
          value={message.createdAt}
          precision={precision}
          tabbable={false}
        >
          {day}
        </TimeLabel>,
      );
    }
    if (clock) {
      push(
        effectiveTimeMode,
        <TimeLabel
          key="time"
          ref={timeRef}
          value={message.createdAt}
          precision={precision}
          tabbable={false}
        >
          {clock}
        </TimeLabel>,
      );
    }
  }

  if (alwaysNodes.length === 0 && hoverNodes.length === 0) {
    return { node: null, hasAlwaysMeta: false, layoutKey: '' };
  }

  const layoutKey = `${effectiveDeviceMode === 'always' ? (devicePresentation?.iconKind ?? '') : ''}|${effectiveDeviceMode === 'always' ? (devicePresentation?.iconForm ?? '') : ''}|${effectiveRoamingMode === 'always' ? '1' : ''}|${effectiveSeqMode === 'always' ? (seqValue ?? '') : ''}|${effectiveDateMode === 'always' || effectiveTimeMode === 'always' ? (combinedTimeText ?? `${effectiveDateMode === 'always' ? (day ?? '') : ''}/${effectiveTimeMode === 'always' ? (clock ?? '') : ''}`) : ''}`;

  if (placement === 'side') {
    const hoverOnly = alwaysNodes.length === 0;
    return {
      hasAlwaysMeta: !hoverOnly,
      layoutKey,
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
    layoutKey,
    node: (
      <span className="weq-message-provenance">
        {alwaysNodes}
        {hoverNodes.length > 0 ? <span className="weq-meta-hover-item">{hoverNodes}</span> : null}
      </span>
    ),
  };
}
