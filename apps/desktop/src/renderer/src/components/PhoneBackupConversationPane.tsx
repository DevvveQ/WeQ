/**
 * 手机备份会话查看面板：只读渲染解密后的 msgbackup 消息。
 *
 * 复用 ChatPane 的只读模式与标准消息渲染器；消息元素、发送者昵称与附件 localPath
 * 都由主进程 `phoneBackup.messages` 从解密库解析后返回。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { History, RefreshCw } from 'lucide-react';
import { client } from '../trpc/client';
import { accountBinding } from '../lib/clientPreferences';
import { EmptyState } from './EmptyState';
import { ChatPane } from '../im-template/template/chatPane';
import type { DirectConversation, Message, User } from '../im-template/template/types';
import type { RepeatElement } from '../lib/messageRepeat';
import type { MessageRenderer } from '../im-template/template/messageRenderers';
import { qqMessageRenderer } from './QqMessageContent.shared';
import { ConvContext } from '../state/messageContext';
import type { PhoneBackupMessagesResult } from '../../../main/phone_backup';
import '../styles/phone-backup-pane.css';

const renderersDefault: MessageRenderer[] = [qqMessageRenderer];
const emptyDraft = () => {};
const noSend = async () => {
  throw new Error('手机备份只读，暂不支持发送消息');
};

function messageTime(seconds: string): string {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  return new Date(value * 1000).toISOString();
}

export function PhoneBackupConversationPane({
  backupId,
  chatUin,
  title,
  sourceTag,
  user,
  onBack,
}: {
  backupId: string;
  chatUin: string;
  title: string;
  sourceTag: string;
  user: User;
  onBack: () => void;
}) {
  const binding = accountBinding();
  const [result, setResult] = useState<PhoneBackupMessagesResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef(0);
  const key = `${backupId}:${chatUin}`;

  const load = useCallback(async () => {
    const version = ++request.current;
    setLoading(true);
    setError('');
    try {
      const data = await client.phoneBackup.messages.query({
        backupId,
        chatUin,
        ...(binding ?? {}),
      });
      if (version !== request.current) return;
      setResult(data);
    } catch (reason) {
      if (version !== request.current) return;
      setResult(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (version === request.current) setLoading(false);
    }
  }, [backupId, chatUin, binding]);

  useEffect(() => {
    setResult(null);
    void load();
    return () => {
      request.current += 1;
    };
  }, [key, load]);

  const conversation = useMemo<DirectConversation>(
    () => ({
      id: `phoneBackup:${backupId}:${chatUin}`,
      type: 'direct',
      directoryKind: 'phoneBackup',
      sourceTag,
      chatType: 2,
      otherUser: {
        id: chatUin,
        identityLabel: '群号',
        identityValue: chatUin,
        username: chatUin,
        displayName: title,
        avatarUrl: null,
      },
      group: null,
      members: [],
      updatedAt: '',
      lastMessage: null,
    }),
    [backupId, chatUin, title, sourceTag],
  );

  const messages = useMemo<Message[]>(() => {
    if (!result) return [];
    return result.messages.map((row) => {
      const mine =
        Boolean(row.senderUid && result.ownerUid && row.senderUid === result.ownerUid) ||
        Boolean(row.senderUin && result.ownerUin && row.senderUin === result.ownerUin);
      const senderName =
        row.senderName || (mine ? user.displayName : row.senderUin || row.senderUid || '未知');
      const sender: User = mine
        ? user
        : {
            id: row.senderUid || row.senderUin || 'unknown',
            displayName: senderName,
            username: senderName,
            identityLabel: row.senderUin ? 'QQ' : 'UID',
            identityValue: row.senderUin || row.senderUid,
            avatarUrl: null,
            ...(row.senderUid ? { uid: row.senderUid } : {}),
          };
      return {
        id: row.msgId,
        msgId: row.msgId,
        msgSeq: row.msgSeq,
        msgRandom: row.msgRandom,
        conversationId: conversation.id,
        body: row.body,
        senderId: sender.id,
        sender,
        ...(row.senderUid ? { senderUid: row.senderUid } : {}),
        createdAt: messageTime(row.sendTime),
        qqElements: row.elements as RepeatElement[],
      };
    });
  }, [result, conversation.id, user]);

  return (
    <ConvContext.Provider value={chatUin}>
      <ChatPane
        key={key}
        user={user}
        conversation={conversation}
        messages={messages}
        messageRenderers={renderersDefault}
        loading={loading && !result}
        loadError={error || undefined}
        composerVisible={false}
        readOnly
        sendAvailable={false}
        preference={undefined}
        draft=""
        onDraftChange={emptyDraft}
        onDraftClear={emptyDraft}
        onSend={noSend}
        onBack={onBack}
        atLatest
        headerActions={
          sourceTag ? (
            <span className="weq-phone-backup-pane-tag" title={`来自手机备份：${sourceTag}`}>
              <History size={13} aria-hidden />
              {sourceTag}
            </span>
          ) : null
        }
        timelineNotice={
          error ? (
            <button
              type="button"
              className="icon-button"
              aria-label="重新读取备份消息"
              title="重新读取备份消息"
              onClick={() => void load()}
            >
              <RefreshCw size={16} aria-hidden />
            </button>
          ) : null
        }
        emptyTimeline={
          !loading && result && messages.length === 0 ? (
            <EmptyState
              title="这个会话没有消息"
              body="这份手机备份里的该会话表为空。"
              icon={<History />}
            />
          ) : undefined
        }
      />
    </ConvContext.Provider>
  );
}
