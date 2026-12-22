import { TimeLabel } from './TimeLabel';
import { clockFormatter, formatDateTime, timeDate } from '@weq/time';
import { useContext, type ReactNode, type Ref } from 'react';
import { beijingDay } from '../lib/messageCalendar';
import { useOutgoingMetadataMotion } from '../hooks/useOutgoingMetadataMotion';
import type { Message } from '../im-template/template/types';
import {
  deviceSourceInferredKind,
  resolveDeviceSourcePresentation,
} from '../../../shared/message_device_source';
import '../styles/message-metadata.css';
import { CopyButton } from './CopyButton';
import { MessageDeviceIcon } from './MessageDeviceIcon';
import {
  MessageDeviceDirectoryContext,
  ShowMessageDateContext,
  ShowMessageDeviceContext,
  ShowMessageRoamingContext,
  ShowMessageSeqContext,
  ShowMessageTimeContext,
  messageSequence,
  showsRoamingSource,
  type MessageProvenanceSource,
} from './MessageProvenance.shared';

type MessageMetadataSource = Partial<
  Pick<Message, 'msgSeq' | 'createdAt' | 'sourceFormat' | 'sentFromWeq' | 'localSent'> &
    MessageProvenanceSource
>;

export function MessageSequenceLabel({
  seq,
  ref,
  inMenu = false,
}: {
  seq: string;
  ref?: Ref<HTMLSpanElement>;
  inMenu?: boolean;
}) {
  const label = `seq ${seq}`;
  return (
    <span ref={ref} className="weq-message-seq">
      <CopyButton
        text={label}
        className="weq-message-seq-copy"
        title="复制消息序号"
        aria-label={`复制消息序号 ${seq}`}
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
  children,
  alwaysShowTime = false,
  alwaysShowDate = false,
  showMetadata = false,
}: {
  message: MessageMetadataSource;
  children?: ReactNode;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showMetadata?: boolean;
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
        system={!showMetadata}
        placement="heading"
        alwaysShowTime={alwaysShowTime}
        alwaysShowDate={alwaysShowDate}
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
  system = false,
  precision = 'second',
  animate = false,
  showSequence = true,
  allowHoverFade = true,
  onOpenDeviceDetails,
}: {
  action?: ReactNode;
  message: MessageMetadataSource;
  system?: boolean;
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  showSequence?: boolean;
  allowHoverFade?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  const provenance = useMessageProvenanceNode({
    message,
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
  system?: boolean;
  /** 主聊天流默认置入气泡外侧留白列；独立窗口与系统灰条使用 heading。 */
  placement?: 'side' | 'heading';
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  /** 结果与选区中的消息需要可独立识别，不附加漫游与设备来源。 */
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showSequence?: boolean;
  allowHoverFade?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  return useMessageProvenanceNode(props);
}

function useMessageProvenanceNode({
  message,
  system = false,
  placement = 'side',
  precision = 'second',
  animate = false,
  alwaysShowTime = false,
  alwaysShowDate = false,
  showSequence = true,
  allowHoverFade = true,
  onOpenDeviceDetails,
}: {
  message: MessageMetadataSource;
  system?: boolean;
  placement?: 'side' | 'heading';
  precision?: 'second' | 'millisecond';
  animate?: boolean;
  alwaysShowTime?: boolean;
  alwaysShowDate?: boolean;
  showSequence?: boolean;
  allowHoverFade?: boolean;
  onOpenDeviceDetails?: () => void;
}) {
  const seqMode = useContext(ShowMessageSeqContext);
  const dateMode = useContext(ShowMessageDateContext);
  const timeMode = useContext(ShowMessageTimeContext);
  const roamingMode = useContext(ShowMessageRoamingContext);
  const deviceMode = useContext(ShowMessageDeviceContext);
  const deviceDirectory = useContext(MessageDeviceDirectoryContext);

  const standalone = alwaysShowTime || alwaysShowDate;
  const effectiveSeqMode =
    !system && showSequence
      ? allowHoverFade
        ? seqMode
        : seqMode === 'always'
          ? 'always'
          : 'off'
      : 'off';
  const effectiveDateMode = alwaysShowDate
    ? 'always'
    : !system || alwaysShowTime
      ? allowHoverFade
        ? dateMode
        : dateMode === 'always'
          ? 'always'
          : 'off'
      : 'off';
  const effectiveTimeMode = alwaysShowTime
    ? 'always'
    : !system
      ? allowHoverFade
        ? timeMode
        : timeMode === 'always'
          ? 'always'
          : 'off'
      : 'off';
  const effectiveRoamingMode =
    !standalone && showsRoamingSource(message)
      ? allowHoverFade
        ? roamingMode
        : roamingMode === 'always'
          ? 'always'
          : 'off'
      : 'off';
  const isSentFromWeq = Boolean(
    message.sentFromWeq || message.localSent || message.deviceSource?.sentFromWeq,
  );
  const devicePresentation =
    !standalone &&
    !system &&
    deviceMode !== 'off' &&
    (message.deviceSource ||
      message.offlineDeviceCluster ||
      isSentFromWeq ||
      message.sendType === '1')
      ? resolveDeviceSourcePresentation(
          message.deviceSource,
          deviceDirectory.catalog,
          deviceDirectory.overrides,
          message.offlineDeviceCluster ?? null,
          { isSentFromWeq, sendType: message.sendType },
        )
      : null;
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
    push(effectiveSeqMode, <MessageSequenceLabel key="seq" seq={seqValue} ref={seqRef} />);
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
