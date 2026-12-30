/**
 * 通话底部操作栏。
 *
 * 支持两种排版：
 * - `arc`：私聊语音态的半圆弧布局 —— 功能键沿上弧环绕，挂断独立居中于圆心下方。
 * - `bar`：视频态与群通话的横排底栏 —— 压低高度，避免遮挡视频画面。
 */

import type { CSSProperties, ReactNode } from 'react';
import {
  Disc,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  RotateCcw,
  RotateCw,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react';

export interface CallControlsProps {
  /** 控件排版模式：语音主舞台用半圆弧 `arc`，视频态和群通话用横条 `bar`。 */
  layout?: 'arc' | 'bar';
  muted: boolean;
  speakerOff: boolean;
  /** 本端摄像头是否开着（屏幕共享时这个值也是 true —— 都算「在发画面」）。 */
  cameraOn: boolean;
  /** 摄像头按钮是否可用（未接通 / 已结束都不能点）。 */
  cameraEnabled: boolean;
  /**
   * 本端画面是否来自屏幕共享。
   *
   * 摄像头与共享**互斥**：共享时摄像头按钮变成「切回摄像头」。
   */
  screenSharing?: boolean;
  /** 切换屏幕共享中（正在申请采集 / 重开编码器），按钮置灰防连点。 */
  screenSharingPending?: boolean;
  /** 共享按钮是否可用（未接通 / 已结束都不能点）。 */
  screenShareEnabled?: boolean;
  /** 正在录音（按钮变成「停止」态）。 */
  recording?: boolean;
  /** 录音按钮是否可用（未接通 / 已结束 / 请求中都不能点）。 */
  recordingEnabled?: boolean;
  finished: boolean;
  hangupPending: boolean;
  onToggleMute: () => void;
  onToggleSpeaker: () => void;
  onToggleCamera: () => void;
  onToggleScreenShare?: () => void;
  onToggleRecording?: () => void;
  onHangup: () => void;
  /** 是否显示「旋转画面」按钮（对端在发视频时才需要）。 */
  canRotate?: boolean;
  /** 当前旋转角度。 */
  rotation?: 0 | 90 | 270;
  onRotate?: () => void;
  /** 额外按钮。 */
  extra?: ReactNode;
}

interface OrbitActionItem {
  key: string;
  label: string;
  disabled: boolean;
  disabledHint?: string;
  node: ReactNode;
}

/** 计算上弧各节点在单位圆上的坐标（0° 朝正上，左右对称展开）。 */
function arcUnitCoords(index: number, count: number): { x: number; y: number } {
  if (count <= 1) return { x: 0, y: -1 };
  const halfSpanDeg = count <= 3 ? 64 : count === 4 ? 74 : count === 5 ? 82 : 85;
  const deg = -halfSpanDeg + (index / (count - 1)) * (halfSpanDeg * 2);
  const rad = (deg * Math.PI) / 180;
  return { x: Math.sin(rad), y: -Math.cos(rad) };
}

export function CallControls({
  layout = 'bar',
  muted,
  speakerOff,
  cameraOn,
  cameraEnabled,
  screenSharing,
  screenSharingPending,
  screenShareEnabled,
  recording,
  recordingEnabled,
  finished,
  hangupPending,
  onToggleMute,
  onToggleSpeaker,
  onToggleCamera,
  onToggleScreenShare,
  onToggleRecording,
  onHangup,
  canRotate,
  rotation = 0,
  onRotate,
  extra,
}: CallControlsProps) {
  const cameraDisabled = finished || !cameraEnabled;
  const cameraTitle = screenSharing
    ? '关闭共享（回到摄像头）'
    : cameraOn
      ? '关闭摄像头'
      : !finished && !cameraEnabled
        ? '开启摄像头（接通后可用）'
        : '开启摄像头';
  const cameraActive = cameraOn && !screenSharing;

  const screenDisabled = finished || !screenShareEnabled || Boolean(screenSharingPending);
  const screenTitle = screenSharing
    ? '停止共享屏幕'
    : !finished && !screenShareEnabled
      ? '共享屏幕（接通后可用）'
      : '共享屏幕';

  const recordDisabled = finished || !recordingEnabled;
  const recordTitle = recording
    ? '停止录音'
    : !finished && !recordingEnabled
      ? '开始录音（接通后可用）'
      : '开始录音';

  const micButton = (
    <button
      type="button"
      className={`weq-call-btn${muted ? ' is-off' : ''}`}
      onClick={onToggleMute}
      disabled={finished}
      title={muted ? '取消静音' : '静音'}
      aria-pressed={muted}
    >
      {muted ? <MicOff size={21} /> : <Mic size={21} />}
    </button>
  );

  const cameraButton = (
    <button
      type="button"
      className={`weq-call-btn${cameraActive ? ' is-active' : ''}`}
      onClick={onToggleCamera}
      disabled={cameraDisabled}
      title={cameraTitle}
      aria-pressed={cameraOn}
      data-source={screenSharing ? 'screen' : 'camera'}
    >
      {cameraOn ? <Video size={21} /> : <VideoOff size={21} />}
    </button>
  );

  const screenButton = onToggleScreenShare ? (
    <button
      type="button"
      className={`weq-call-btn${screenSharing ? ' is-active' : ''}`}
      onClick={onToggleScreenShare}
      disabled={screenDisabled}
      title={screenTitle}
      aria-pressed={screenSharing}
    >
      <MonitorUp size={21} />
    </button>
  ) : null;

  const recordButton = onToggleRecording ? (
    <button
      type="button"
      className={`weq-call-btn weq-call-btn-record${recording ? ' is-recording' : ''}`}
      onClick={onToggleRecording}
      disabled={recordDisabled}
      title={recordTitle}
      aria-pressed={recording}
    >
      <Disc size={21} />
    </button>
  ) : null;

  // 画面方向只能由用户判断：码流里没有任何朝向信息（见 lib/callVideo.ts 的
  // PEER_ROTATE 注释），所以给一个按钮而不是自动转。
  const rotateButton = canRotate ? (
    <button
      type="button"
      className={`weq-call-btn${rotation !== 0 ? ' is-active' : ''}`}
      onClick={onRotate}
      disabled={finished}
      title={rotation === 0 ? '旋转画面' : `再转一次（当前 ${rotation}°）`}
      aria-label="旋转对方画面"
      data-rotation={rotation}
    >
      {rotation === 270 ? <RotateCcw size={21} /> : <RotateCw size={21} />}
    </button>
  ) : null;

  const hangupButton = (
    <button
      type="button"
      className="weq-call-btn is-hangup"
      onClick={onHangup}
      disabled={finished || hangupPending}
      title="挂断"
    >
      <PhoneOff size={25} />
    </button>
  );

  const speakerButton = (
    <button
      type="button"
      className={`weq-call-btn${speakerOff ? ' is-off' : ''}`}
      onClick={onToggleSpeaker}
      disabled={finished}
      title={speakerOff ? '打开声音' : '关闭声音'}
      aria-pressed={speakerOff}
    >
      {speakerOff ? <VolumeX size={21} /> : <Volume2 size={21} />}
    </button>
  );

  const wrapDisabled = (node: ReactNode, disabled: boolean, hint?: string) => (
    <span className="weq-call-btn-wrap" title={disabled && !finished ? hint : undefined}>
      {node}
    </span>
  );

  if (layout === 'arc') {
    const orbitItems: OrbitActionItem[] = [
      {
        key: 'mic',
        label: muted ? '已静音' : '麦克风',
        disabled: finished,
        node: micButton,
      },
      {
        key: 'camera',
        label: screenSharing ? '切摄像' : '摄像头',
        disabled: cameraDisabled,
        disabledHint: cameraTitle,
        node: cameraButton,
      },
      ...(screenButton
        ? [
            {
              key: 'screen',
              label: screenSharing ? '共享中' : '共享',
              disabled: screenDisabled,
              disabledHint: screenTitle,
              node: screenButton,
            },
          ]
        : []),
      ...(recordButton
        ? [
            {
              key: 'record',
              label: recording ? '录音中' : '录音',
              disabled: recordDisabled,
              disabledHint: recordTitle,
              node: recordButton,
            },
          ]
        : []),
      ...(rotateButton
        ? [
            {
              key: 'rotate',
              label: '旋转',
              disabled: finished,
              node: rotateButton,
            },
          ]
        : []),
      {
        key: 'speaker',
        label: speakerOff ? '已关声' : '扬声器',
        disabled: finished,
        node: speakerButton,
      },
    ];

    return (
      <div className="weq-call-actions" data-layout="arc">
        <div className="weq-call-arc-stage">
          <div className="weq-call-arc-track" aria-hidden="true" />
          {orbitItems.map((item, index) => {
            const { x, y } = arcUnitCoords(index, orbitItems.length);
            return (
              <div
                key={item.key}
                className="weq-call-arc-slot"
                style={
                  {
                    '--arc-x': x.toFixed(4),
                    '--arc-y': y.toFixed(4),
                  } as CSSProperties
                }
              >
                {wrapDisabled(item.node, item.disabled, item.disabledHint)}
                <span
                  className={`weq-call-btn-label${item.disabled ? ' is-disabled' : ''}`}
                  aria-hidden="true"
                >
                  {item.label}
                </span>
              </div>
            );
          })}
          <div className="weq-call-arc-center">{hangupButton}</div>
        </div>
        {extra ? <div className="weq-call-arc-extra">{extra}</div> : null}
      </div>
    );
  }

  return (
    <div className="weq-call-actions" data-layout="bar">
      {micButton}
      {wrapDisabled(cameraButton, cameraDisabled, cameraTitle)}
      {screenButton ? wrapDisabled(screenButton, screenDisabled, screenTitle) : null}
      {recordButton ? wrapDisabled(recordButton, recordDisabled, recordTitle) : null}
      {rotateButton}
      {extra}
      {hangupButton}
      {speakerButton}
    </div>
  );
}
