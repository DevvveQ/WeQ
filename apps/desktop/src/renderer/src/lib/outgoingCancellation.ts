export function outgoingCancelled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' ||
    error.message === '已取消发送' ||
    ('code' in error && error.code === 'WEQ_OUTGOING_CANCELLED')
  );
}

export function outgoingCanCancel(message: {
  optimistic?: string;
  outgoingUpload?: boolean;
}): boolean {
  return (
    message.optimistic === 'queued' ||
    message.optimistic === 'sending' ||
    (message.optimistic === 'sent' && message.outgoingUpload === true)
  );
}
