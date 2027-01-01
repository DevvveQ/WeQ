/** 媒体响应头与占位状态契约（主进程、IPC、渲染层单源共享）。 */

export const MEDIA_STATE_HEADER = 'X-WeQ-Media-State';
export const MEDIA_REASON_HEADER = 'X-WeQ-Media-Reason';

export type MediaPlaceholderState = 'deferred' | 'offline' | 'failed' | 'unsafe-preview';

export type MediaOfflineReason = 'static' | 'online-disabled' | 'no-rkey' | 'network';

export interface MediaUnavailableState {
  state: MediaPlaceholderState;
  reason?: MediaOfflineReason;
}

export function parseMediaOfflineReason(
  value: string | null | undefined,
): MediaOfflineReason | undefined {
  if (
    value === 'static' ||
    value === 'online-disabled' ||
    value === 'no-rkey' ||
    value === 'network'
  ) {
    return value;
  }
  return undefined;
}

export function parseMediaUnavailableHeaders(
  headers: Pick<Headers, 'get'>,
): MediaUnavailableState | null {
  const state = headers.get(MEDIA_STATE_HEADER);
  if (state === 'deferred') return { state: 'deferred' };
  if (state === 'unsafe-preview') return { state: 'unsafe-preview' };
  if (state === 'offline') {
    const reason = parseMediaOfflineReason(headers.get(MEDIA_REASON_HEADER));
    return reason ? { state: 'offline', reason } : { state: 'offline' };
  }
  if (state === 'failed') return { state: 'failed' };
  return null;
}

/** 当前离线原因是否允许点击重新检查（临时缺凭据或断网可试，静态只读/未启用在线能力不误导点击）。 */
export function isOfflineReasonRetryable(reason?: MediaOfflineReason): boolean {
  return reason !== 'static' && reason !== 'online-disabled';
}
