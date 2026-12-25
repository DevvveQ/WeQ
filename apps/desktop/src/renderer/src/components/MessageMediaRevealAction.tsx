import { FolderSearch } from 'lucide-react';
import { MessageMenuButton } from './MessageMenuButton';
import { trpc, client } from '../trpc/client';
import type { MessageMediaTarget } from '../../../shared/message_media';
import {
  MESSAGE_MEDIA_LOCATION_LABELS,
  messageMediaLocationMissing,
} from '../../../shared/message_media';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { IS_WEB } from '../lib/target.shared';
import { useRemoteClient } from '../lib/remoteClient';
import { useToast } from './Toast.shared';

export function MessageMediaRevealAction({
  target,
  binding,
  localFilePath,
  onClose,
}: {
  target: MessageMediaTarget;
  binding: QQWriteBinding | null;
  /** 本地待发送/失败文件消息的原始磁盘路径（仅桌面端可用）。 */
  localFilePath?: string | null;
  onClose: () => void;
}) {
  const remote = useRemoteClient();
  const desktopOnly = !IS_WEB && !remote;
  const input = { ...binding, target };
  const local = trpc.account.mediaResource.messageLocations.useQuery(input, {
    enabled: desktopOnly && Boolean(binding),
    staleTime: 0,
    retry: false,
    refetchInterval: 2000,
  });
  const push = useToast((state) => state.push);
  if (!desktopOnly) return null;
  if (binding && local.data?.length) {
    return (
      <>
        {local.data.map((location) => {
          const label = MESSAGE_MEDIA_LOCATION_LABELS[location.kind];
          const reason = !location.available ? messageMediaLocationMissing(location.kind) : '';
          return (
            <MessageMenuButton
              key={location.key}
              type="button"
              aria-label={label}
              title={`${reason || label}：${target.label}`}
              onClick={() => {
                onClose();
                void client.account.mediaResource.revealMessageMedia
                  .mutate({ ...input, location: { kind: location.kind, key: location.key } })
                  .catch((error: unknown) =>
                    push({
                      tone: 'error',
                      title: error instanceof Error ? error.message : String(error),
                    }),
                  );
              }}
            >
              <FolderSearch size={17} />
              <span>{label}</span>
            </MessageMenuButton>
          );
        })}
      </>
    );
  }
  const fallbackPath = localFilePath?.trim();
  if (!fallbackPath || (binding && local.isInitialLoading)) return null;
  return (
    <MessageMenuButton
      type="button"
      aria-label="在文件夹中显示"
      title={`在文件夹中显示：${target.label}`}
      onClick={() => {
        onClose();
        void client.account.fileResource.download.reveal
          .mutate({ path: fallbackPath })
          .then((result) => {
            if (!result.ok) {
              push({ tone: 'error', title: result.error || '无法在文件夹中显示该文件' });
            }
          })
          .catch((error: unknown) =>
            push({
              tone: 'error',
              title: error instanceof Error ? error.message : String(error),
            }),
          );
      }}
    >
      <FolderSearch size={17} />
      <span>在文件夹中显示</span>
    </MessageMenuButton>
  );
}
