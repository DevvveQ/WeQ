import { Captions, ChevronsDown, Loader2 } from 'lucide-react';
import { MessageMenuButton } from './MessageMenuButton';
import type { Message } from '../im-template/template/types';
import type { MessageMediaTarget } from '../../../shared/message_media';
import {
  useVoiceTranscription,
  type VoiceTranscriptionInput,
} from '../hooks/useVoiceTranscription';

function VoiceAction({
  input,
  stored,
  onClose,
}: {
  input: VoiceTranscriptionInput;
  stored: boolean;
  onClose?: () => void;
}) {
  const voice = useVoiceTranscription(input);
  const hasStoredOrResult = stored || Boolean(voice.result) || Boolean(voice.error);
  const canExpand = !voice.busy && Boolean(voice.collapsed) && hasStoredOrResult;
  const label = stored || voice.result?.success ? '重新转文字' : '转换为文字';
  return (
    <>
      {canExpand ? (
        <MessageMenuButton
          type="button"
          title="展开转文字结果"
          onClick={() => {
            voice.setCollapsed(false);
            onClose?.();
          }}
        >
          <ChevronsDown size={17} />
          <span>展开文字</span>
        </MessageMenuButton>
      ) : null}
      <MessageMenuButton
        type="button"
        title={
          voice.busy ? '取消语音转写' : voice.available ? label : '需要 QQ 在线或可用的本地语音模型'
        }
        disabled={voice.busy ? false : !voice.available}
        onClick={() => {
          if (voice.busy) voice.cancel();
          else voice.run();
          onClose?.();
        }}
      >
        {voice.busy ? <Loader2 size={17} className="weq-spin" /> : <Captions size={17} />}
        <span>{voice.busy ? '取消转写' : label}</span>
      </MessageMenuButton>
    </>
  );
}

export function VoiceTranscribeMenuAction({
  message,
  onClose,
  target,
  forward,
}: {
  message: Message;
  onClose?: () => void;
  target?: Pick<MessageMediaTarget, 'name' | 'token'>;
  forward?: VoiceTranscriptionInput['forward'];
}) {
  const data = message.qqElements?.find(
    (element) =>
      element.type === 'ptt' &&
      (!target ||
        (String(element.data?.fileName ?? '') === target.name &&
          String(element.data?.fileToken ?? '') === target.token)),
  )?.data;
  if (
    !data ||
    data.localPath ||
    data.localPreviewUrl ||
    typeof data.fileName !== 'string' ||
    !data.fileName
  )
    return null;
  return (
    <VoiceAction
      stored={typeof data.pttTranscript === 'string'}
      input={{
        t: message.createdAt ? Date.parse(message.createdAt) : 0,
        name: data.fileName,
        token: typeof data.fileToken === 'string' ? data.fileToken : '',
        msgId: message.msgId ?? '',
        ...(forward ? { forward } : {}),
      }}
      onClose={onClose}
    />
  );
}
