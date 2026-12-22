import { TimeLabel } from './TimeLabel';
import { clockFormatter, formatDateTime, timeDate } from '@weq/time';
import { useContext, type ReactNode, type Ref } from 'react';
import { beijingDay } from '../lib/messageCalendar';
import { useOutgoingMetadataMotion } from '../hooks/useOutgoingMetadataMotion';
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
  const provenance = useMessageProvenanceNode({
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
  if (!action && !provenance) return null;
  return (
    <div className="weq-message-side">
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
  return useMessageProvenanceNode(props);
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

  if (alwaysNodes.length === 0 && hoverNodes.length === 0) return null;

  if (placement === 'side') {
    const hoverOnly = alwaysNodes.length === 0;
    return (
      <span className={`weq-message-provenance is-side${hoverOnly ? ' is-hover-only' : ''}`}>
        {hoverNodes.length > 0 ? <span className="weq-meta-hover-group">{hoverNodes}</span> : null}
        {alwaysNodes.length > 0 ? (
          <span className="weq-meta-always-group">{alwaysNodes}</span>
        ) : null}
      </span>
    );
  }

  return (
    <span className="weq-message-provenance">
      {alwaysNodes}
      {hoverNodes.length > 0 ? <span className="weq-meta-hover-item">{hoverNodes}</span> : null}
    </span>
  );
}
