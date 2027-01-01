import { ChevronRight, CloudOff, ImageDown, ImageOff, RotateCw, ShieldAlert } from 'lucide-react';
import { formatBytes } from '../lib/format';
import {
  isOfflineReasonRetryable,
  type MediaOfflineReason,
  type MediaPlaceholderState,
} from '../../../shared/media_placeholder';
import '../styles/chat-image-preview.css';

export interface MediaPlaceholderCopy {
  title: string;
  action?: string;
  /** 可选附属信息（如省流量下的文件体积），紧凑方格下自动隐藏防截断。 */
  actionMeta?: string;
  affordance?: 'chevron' | 'retry';
  tooltip: string;
  interactive: boolean;
}

export interface MediaPlaceholderCopyInput {
  state: MediaPlaceholderState;
  reason?: MediaOfflineReason;
  label?: string;
  fileSize?: number;
  expired?: boolean;
  interactive?: boolean;
  /** 由调用方显式指定的操作短句（如相册/装扮的「点击加载」「点击重试」）。 */
  hint?: string;
}

export function describeMediaPlaceholder({
  state,
  reason,
  label = '图片',
  fileSize,
  expired = false,
  interactive = true,
  hint,
}: MediaPlaceholderCopyInput): MediaPlaceholderCopy {
  const sizeLabel = fileSize && fileSize > 0 ? formatBytes(fileSize) : undefined;
  switch (state) {
    case 'deferred': {
      const action = hint ?? (interactive ? '点击加载' : '暂缓加载');
      const actionMeta = !hint && interactive && sizeLabel ? ` · ${sizeLabel}` : undefined;
      return {
        title: '省流量已暂缓',
        action,
        actionMeta,
        affordance: interactive ? 'chevron' : undefined,
        tooltip: sizeLabel
          ? `${label}因省流量模式暂缓自动加载（${sizeLabel}）${interactive ? '，点击加载' : ''}`
          : `${label}因省流量模式暂缓自动加载${interactive ? '，点击加载' : ''}`,
        interactive,
      };
    }
    case 'offline': {
      const retryable = interactive && isOfflineReasonRetryable(reason);
      if (reason === 'static') {
        return {
          title: '本地未缓存',
          action: '离线无法获取',
          tooltip: `${label}未保存在当前离线备份中，无法在线获取`,
          interactive: false,
        };
      }
      if (reason === 'online-disabled') {
        return {
          title: '本地未缓存',
          action: '未启用在线',
          tooltip: `${label}不在本地缓存中，当前未启用 QQ 在线能力`,
          interactive: false,
        };
      }
      if (reason === 'no-rkey') {
        return {
          title: '本地未缓存',
          action: retryable ? '在线后可获取' : '当前无法在线获取',
          affordance: retryable ? 'retry' : undefined,
          tooltip: retryable
            ? `${label}不在本地缓存中且暂无可用在线凭据，QQ 在线或配置外部 rkey 后可获取，点击重新检查`
            : `${label}不在本地缓存中且暂无可用在线凭据`,
          interactive: retryable,
        };
      }
      return {
        title: reason === 'network' ? '网络离线' : '本地未缓存',
        action: retryable ? '点击重试' : '当前无法在线获取',
        affordance: retryable ? 'retry' : undefined,
        tooltip: retryable
          ? `${label}不在本地缓存中，当前网络离线，恢复连接后点击重试`
          : `${label}不在本地缓存中，当前无法在线获取`,
        interactive: retryable,
      };
    }
    case 'unsafe-preview': {
      return {
        title: `${label}无法安全预览`,
        action: hint ?? (interactive ? '点击查看原图' : '已拦截缩略图'),
        affordance: interactive ? 'chevron' : undefined,
        tooltip: interactive
          ? `${label}尺寸或编码超出缩略图安全范围，点击查看原图`
          : `${label}尺寸或编码超出缩略图安全范围`,
        interactive,
      };
    }
    case 'failed': {
      const title = expired ? `${label}可能已过期` : `${label}加载失败`;
      const action = hint ?? (interactive ? '点击重试' : '暂不可用');
      return {
        title,
        action,
        affordance: interactive ? 'retry' : undefined,
        tooltip: expired
          ? `${label}加载失败，服务端副本可能已过期${interactive ? '，点击重试' : ''}`
          : `${label}加载失败${interactive ? '，点击重试' : ''}`,
        interactive,
      };
    }
  }
}

export function MediaPlaceholderBody({
  state,
  reason,
  label = '图片',
  fileSize,
  expired = false,
  interactive = true,
  hint,
}: MediaPlaceholderCopyInput) {
  const copy = describeMediaPlaceholder({
    state,
    reason,
    label,
    fileSize,
    expired,
    interactive,
    hint,
  });
  const Icon =
    state === 'deferred'
      ? ImageDown
      : state === 'offline'
        ? CloudOff
        : state === 'unsafe-preview'
          ? ShieldAlert
          : ImageOff;

  return (
    <span className="weq-mp-inner">
      <span className="weq-mp-badge" aria-hidden>
        <Icon className="weq-mp-icon" size={16} strokeWidth={1.75} aria-hidden />
      </span>
      <span className="weq-mp-body">
        <span className="weq-mp-title">{copy.title}</span>
        {copy.action ? (
          <span className="weq-mp-action-row">
            <span className="weq-image-placeholder-hint" aria-hidden>
              {copy.action}
              {copy.actionMeta ? <span className="weq-mp-meta">{copy.actionMeta}</span> : null}
            </span>
            {copy.affordance === 'chevron' ? (
              <ChevronRight
                className="weq-mp-affordance weq-mp-affordance-chevron"
                size={12}
                strokeWidth={2.2}
                aria-hidden
              />
            ) : copy.affordance === 'retry' ? (
              <RotateCw
                className="weq-mp-affordance weq-mp-affordance-retry"
                size={11}
                strokeWidth={2.1}
                aria-hidden
              />
            ) : null}
          </span>
        ) : null}
      </span>
    </span>
  );
}
