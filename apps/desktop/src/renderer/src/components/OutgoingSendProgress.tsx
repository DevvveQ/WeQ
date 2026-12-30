import { LoaderCircle, Monitor } from 'lucide-react';
import { cn } from '../im-template/template/classNames';
import { useTransferProgress } from '../lib/transferActivity';
import { outgoingTransferProgress, transferLabel } from '../lib/transferPresentation';
import { TransferRing } from './TransferRing';

export interface OutgoingSendProgressState {
  transferId?: string;
  outgoingToHost?: boolean;
}

export function OutgoingSendProgress({
  transferId,
  outgoingToHost,
  inline = false,
  exiting = false,
}: OutgoingSendProgressState & {
  inline?: boolean;
  exiting?: boolean;
}) {
  const transfer = useTransferProgress(transferId);
  const progress = outgoingTransferProgress(transfer, outgoingToHost);
  const toHost = progress?.phase === 'to-host';
  const label = progress ? transferLabel(progress) : '发送中';
  const monitor = toHost ? (
    <Monitor className="weq-message-send-host" size={inline ? 9 : 10} aria-hidden />
  ) : undefined;
  const ringSize = toHost ? (inline ? 20 : 22) : inline ? 16 : 22;
  return (
    <span
      className={cn('weq-message-sending', toHost && 'is-to-host')}
      role={exiting ? undefined : 'status'}
      aria-label={exiting ? undefined : label}
      aria-hidden={exiting || undefined}
      title={exiting ? undefined : label}
    >
      {transferId ? (
        <TransferRing
          progress={progress ?? { phase: 'preparing' }}
          label={label}
          size={ringSize}
          center={monitor}
        />
      ) : (
        <>
          <LoaderCircle
            className="weq-message-send-spinner"
            size={toHost ? (inline ? 20 : 22) : 16}
            aria-hidden
          />
          {monitor}
        </>
      )}
    </span>
  );
}
