import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Bookmark,
  Cake,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  Footprints,
  History,
  LocateFixed,
  Mail,
  Megaphone,
  Quote,
  Sparkles,
  Star,
  UserCheck,
  UserRound,
  UsersRound,
} from 'lucide-react';
import type { OnThisDayConversation } from '@weq/service/on-this-day';
import { QqAvatar } from '../../components/QqAvatar';
import { DefaultAvatar } from '../../im-template/template/defaultAvatar';
import { OnThisDayPhotoWall } from './OnThisDayPhotoWall';
import {
  collectSliceEasterEggs,
  collectSliceFiles,
  collectSliceMails,
  collectSliceMilestones,
  collectSlicePhotos,
  collectSliceQzone,
  conversationToPreviewRequest,
  formatMemoryFileSize,
  resolveOnThisDayAvatarSource,
  type FeatureGapPreviewTarget,
  type FeatureMessageLocateTarget,
  type OnThisDayBirthdayItem,
  type OnThisDayCollectionItem,
  type OnThisDayEasterEggItem,
  type OnThisDayFileItem,
  type OnThisDayGroupBulletinItem,
  type OnThisDayGroupEssenceItem,
  type OnThisDayHighlightExt,
  type OnThisDayMailItem,
  type OnThisDayMilestoneItem,
  type OnThisDayModuleKey,
  type OnThisDayOnlineEnrichmentResponse,
  type OnThisDayPhotoExt,
  type OnThisDayPreferences,
  type OnThisDayQzoneItem,
  type OnThisDayYearSliceExt,
  type SharedDayPreviewRequest,
} from './types';

function ConversationCapsule({
  conv,
  dateKey,
  highlighted,
  onOpenDayPreview,
  onOpenGapPreview,
  onLocateMessage,
  onOpenConversation,
}: {
  conv: OnThisDayConversation;
  dateKey: string;
  highlighted?: boolean;
  onOpenDayPreview?: (req: SharedDayPreviewRequest) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
}) {
  const msgId = conv.sampleMsgId || conv.firstMsgId || undefined;
  const msgSeq = conv.sampleMsgSeq || conv.firstMsgSeq || undefined;
  const sendTime = conv.sampleSendTime || conv.firstSendTime || undefined;
  const anchorId = `${conv.kind}:${conv.conv}:${conv.firstMsgId || conv.sampleMsgId}`;
  const avatar = useMemo(
    () => resolveOnThisDayAvatarSource(conv.kind, conv.conv, conv.uin, conv.avatarUrl),
    [conv.kind, conv.conv, conv.uin, conv.avatarUrl],
  );

  const handlePrimaryClick = () => {
    if (onOpenDayPreview) {
      onOpenDayPreview(conversationToPreviewRequest(conv, dateKey));
    } else if (onOpenGapPreview) {
      onOpenGapPreview({
        kind: conv.kind,
        conv: conv.conv,
        title: conv.name,
        msgId,
        msgSeq,
      });
    } else if (onLocateMessage && (msgId || msgSeq)) {
      onLocateMessage({ kind: conv.kind, conv: conv.conv, msgId, msgSeq, sendTime });
    } else {
      onOpenConversation?.({ kind: conv.kind, conv: conv.conv });
    }
  };

  const handleLocate = () => {
    if (onLocateMessage && (msgId || msgSeq)) {
      onLocateMessage({ kind: conv.kind, conv: conv.conv, msgId, msgSeq, sendTime });
    } else {
      onOpenConversation?.({ kind: conv.kind, conv: conv.conv });
    }
  };

  return (
    <div
      data-anchor-id={anchorId}
      className={`weq-otd-conv-pill${highlighted ? ' is-anchor-pulse' : ''}`}
    >
      <button type="button" className="weq-otd-conv-main" onClick={handlePrimaryClick}>
        <span className="weq-otd-avatar" aria-hidden>
          {avatar.url || avatar.uin ? (
            <QqAvatar url={avatar.url} uin={avatar.uin} size={28} />
          ) : (
            <DefaultAvatar seed={conv.conv || conv.name} />
          )}
        </span>
        <span className="weq-otd-conv-info">
          <span className="weq-otd-conv-name" title={conv.name}>
            {conv.name}
          </span>
          <span className="weq-otd-conv-meta">
            {conv.kind === 'group' ? (
              <UsersRound size={11} aria-hidden />
            ) : (
              <UserRound size={11} aria-hidden />
            )}
            <span>{conv.messageCount} 条</span>
          </span>
        </span>
      </button>

      {(onLocateMessage || onOpenConversation) && (
        <>
          <span className="weq-otd-conv-sep" aria-hidden />
          <button
            type="button"
            className="weq-otd-conv-locate"
            title="定位会话"
            aria-label={`定位到 ${conv.name} 的原消息`}
            onClick={handleLocate}
          >
            <LocateFixed size={13} aria-hidden />
          </button>
        </>
      )}
    </div>
  );
}

function MilestoneCard({
  item,
  highlighted,
  onOpenConversation,
}: {
  item: OnThisDayMilestoneItem;
  highlighted?: boolean;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
}) {
  const icon =
    item.kind === 'birthday' ? (
      <Cake size={15} aria-hidden />
    ) : item.kind === 'group-join' || item.kind === 'group-create' ? (
      <UsersRound size={15} aria-hidden />
    ) : item.kind === 'friend-added' ? (
      <UserCheck size={15} aria-hidden />
    ) : item.kind === 'signature' ? (
      <Quote size={15} aria-hidden />
    ) : item.kind === 'steps' ? (
      <Footprints size={15} aria-hidden />
    ) : (
      <Sparkles size={15} aria-hidden />
    );

  const canOpen = Boolean(item.convKind && item.conv && onOpenConversation);

  return (
    <div
      data-anchor-id={item.anchorId ?? item.id}
      className={`weq-otd-milestone-card is-${item.kind}${highlighted ? ' is-anchor-pulse' : ''}`}
    >
      <span className="weq-otd-milestone-icon" aria-hidden>
        {item.avatarUrl ? (
          <img src={item.avatarUrl} alt="" className="weq-otd-milestone-avatar" />
        ) : item.uin && /^\d+$/.test(item.uin) ? (
          <QqAvatar uin={item.uin} size={28} />
        ) : (
          icon
        )}
      </span>
      <div className="weq-otd-milestone-body">
        <div className="weq-otd-milestone-top">
          <strong>{item.title}</strong>
          {item.subtitle ? <span className="weq-otd-milestone-sub">{item.subtitle}</span> : null}
        </div>
        {item.detail ? <p className="weq-otd-milestone-detail">{item.detail}</p> : null}
      </div>
      {canOpen ? (
        <button
          type="button"
          className="weq-otd-mini-btn"
          onClick={() => onOpenConversation?.({ kind: item.convKind!, conv: item.conv! })}
        >
          <span>查看会话</span>
        </button>
      ) : null}
    </div>
  );
}

function HighlightCard({
  item,
  dateKey,
  highlighted,
  onOpenDayPreview,
  onOpenGapPreview,
  onLocateMessage,
}: {
  item: OnThisDayHighlightExt;
  dateKey: string;
  highlighted?: boolean;
  onOpenDayPreview?: (req: SharedDayPreviewRequest) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
}) {
  const anchorId = item.anchorId ?? item.id;
  const before = item.contextBefore ?? [];
  const after = item.contextAfter ?? [];
  const hasContext = before.length > 0 || after.length > 0;

  const handlePreview = () => {
    if (onOpenDayPreview) {
      onOpenDayPreview({
        kind: item.kind,
        conv: item.conv,
        name: item.convName,
        avatar: item.convAvatarUrl,
        day: dateKey,
        msgId: item.msgId,
        msgSeq: item.msgSeq,
        sendTime: item.sendTime,
        senderUid: item.senderUid,
        senderUin: item.senderUin,
      });
    } else if (onOpenGapPreview) {
      onOpenGapPreview({
        kind: item.kind,
        conv: item.conv,
        title: item.convName,
        msgId: item.msgId,
        msgSeq: item.msgSeq,
        senderUid: item.senderUid,
        senderUin: item.senderUin,
      });
    }
  };

  return (
    <article
      data-anchor-id={anchorId}
      className={`weq-otd-quote-card${hasContext ? ' has-context' : ''}${highlighted ? ' is-anchor-pulse' : ''}`}
    >
      {before.length > 0 ? (
        <div className="weq-otd-micro-context is-before" aria-label="前文上下文">
          {before.slice(-2).map((ctx, index) => (
            <div className="weq-otd-micro-line" key={ctx.msgId ?? `before-${index}`}>
              <span className="weq-otd-micro-sender">{ctx.isSelf ? '我' : ctx.senderName}</span>
              <span className="weq-otd-micro-text">{ctx.text}</span>
            </div>
          ))}
        </div>
      ) : null}

      <div
        className="weq-otd-quote-body"
        role={onOpenDayPreview || onOpenGapPreview ? 'button' : undefined}
        tabIndex={onOpenDayPreview || onOpenGapPreview ? 0 : undefined}
        onClick={onOpenDayPreview || onOpenGapPreview ? handlePreview : undefined}
        onKeyDown={
          onOpenDayPreview || onOpenGapPreview
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handlePreview();
                }
              }
            : undefined
        }
      >
        <span className="weq-otd-quote-mark" aria-hidden>
          “
        </span>
        <p className="weq-otd-quote-text">{item.text}</p>
      </div>

      {after.length > 0 ? (
        <div className="weq-otd-micro-context is-after" aria-label="后文上下文">
          {after.slice(0, 2).map((ctx, index) => (
            <div className="weq-otd-micro-line" key={ctx.msgId ?? `after-${index}`}>
              <span className="weq-otd-micro-sender">{ctx.isSelf ? '我' : ctx.senderName}</span>
              <span className="weq-otd-micro-text">{ctx.text}</span>
            </div>
          ))}
        </div>
      ) : null}

      <footer className="weq-otd-quote-foot">
        <div className="weq-otd-quote-origin">
          <span className="weq-otd-quote-sender">{item.isSelf ? '我' : item.senderName}</span>
          {item.convName && (item.isSelf || item.senderName.trim() !== item.convName.trim()) ? (
            <span className="weq-otd-quote-conv" title={item.convName}>
              {item.convName}
            </span>
          ) : null}
          <span className="weq-otd-quote-time">{item.timeText}</span>
        </div>

        <div className="weq-otd-quote-actions">
          {(onOpenDayPreview || onOpenGapPreview) && (
            <button type="button" className="weq-otd-mini-btn" onClick={handlePreview}>
              <Eye size={13} aria-hidden />
              <span>前后文</span>
            </button>
          )}
          {onLocateMessage && (
            <button
              type="button"
              className="weq-otd-mini-btn is-accent"
              onClick={() =>
                onLocateMessage({
                  kind: item.kind,
                  conv: item.conv,
                  msgId: item.msgId,
                  msgSeq: item.msgSeq,
                  sendTime: item.sendTime,
                })
              }
            >
              <LocateFixed size={13} aria-hidden />
              <span>定位</span>
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}

function QzoneModule({
  items,
  highlightAnchorId,
}: {
  items: readonly OnThisDayQzoneItem[];
  highlightAnchorId?: string | null;
}) {
  if (items.length === 0) return null;
  return (
    <div className="weq-otd-block" data-memory-module="qzone">
      <div className="weq-otd-block-head">
        <span className="weq-otd-block-label">空间动态</span>
        <span className="weq-otd-block-meta">{items.length} 条</span>
      </div>
      <div className="weq-otd-card-list">
        {items.map((item, idx) => {
          const anchorId = item.anchorId ?? item.id ?? `qzone-${idx}`;
          const text = (item.text ?? item.content ?? '').trim();
          const pics = item.imageUrls ?? item.images ?? item.pics ?? [];
          const authorLabel = item.nickname || item.authorName || 'QQ 空间';
          const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
          return (
            <article
              key={anchorId}
              data-anchor-id={anchorId}
              className={`weq-otd-subcard${highlighted ? ' is-anchor-pulse' : ''}`}
            >
              {text ? <p className="weq-otd-subcard-text">{text}</p> : null}
              {pics.length > 0 ? (
                <div className="weq-otd-qzone-thumbs">
                  {pics.slice(0, 6).map((url) => (
                    <img
                      key={`${anchorId}:${url}`}
                      src={url}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  ))}
                </div>
              ) : null}
              <footer className="weq-otd-subcard-meta">
                <span>{authorLabel}</span>
                {item.timeText ? <span>{item.timeText}</span> : null}
                {typeof item.commentCount === 'number' && item.commentCount > 0 ? (
                  <span>{item.commentCount} 条评论</span>
                ) : null}
              </footer>
            </article>
          );
        })}
      </div>
    </div>
  );
}

function CollectionsAndGroupModule({
  dateKey,
  collections,
  groupEssences,
  groupBulletins,
  highlightAnchorId,
  onOpenDayPreview,
  onOpenGapPreview,
}: {
  dateKey: string;
  collections: readonly OnThisDayCollectionItem[];
  groupEssences: readonly OnThisDayGroupEssenceItem[];
  groupBulletins: readonly OnThisDayGroupBulletinItem[];
  highlightAnchorId?: string | null;
  onOpenDayPreview?: (req: SharedDayPreviewRequest) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
}) {
  const total = collections.length + groupEssences.length + groupBulletins.length;
  if (total === 0) return null;

  return (
    <div className="weq-otd-block" data-memory-module="collections">
      <div className="weq-otd-block-head">
        <span className="weq-otd-block-label">收藏与群精华 / 公告</span>
        <span className="weq-otd-block-meta">{total} 条</span>
      </div>
      <div className="weq-otd-card-list">
        {collections.map((item, idx) => {
          const anchorId = item.anchorId ?? item.id ?? item.cid ?? `collection-${idx}`;
          const text = item.excerpt || item.text || item.previewText || item.summary || '';
          const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
          return (
            <article
              key={anchorId}
              data-anchor-id={anchorId}
              className={`weq-otd-subcard${highlighted ? ' is-anchor-pulse' : ''}`}
            >
              <div className="weq-otd-subcard-head">
                <span className="weq-otd-source-tag">
                  <Bookmark size={12} aria-hidden />
                  <span>收藏</span>
                </span>
                {item.title ? <strong>{item.title}</strong> : null}
              </div>
              {text ? <p className="weq-otd-subcard-text">{text}</p> : null}
              <footer className="weq-otd-subcard-meta">
                {item.authorName ? <span>{item.authorName}</span> : null}
                {item.groupName ? <span>{item.groupName}</span> : null}
                {item.timeText ? <span>{item.timeText}</span> : null}
              </footer>
            </article>
          );
        })}

        {groupEssences.map((item, idx) => {
          const anchorId = item.anchorId ?? item.id ?? `essence-${idx}`;
          const groupCode = item.groupCode ?? item.conv ?? '';
          const groupName = item.groupName ?? item.convName ?? groupCode;
          const text = item.messagePreview || item.text || item.previewText || '';
          const sendTime = item.timestamp ?? item.sendTime;
          const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
          const canPreview = Boolean(groupCode && (onOpenDayPreview || onOpenGapPreview));
          return (
            <article
              key={anchorId}
              data-anchor-id={anchorId}
              className={`weq-otd-subcard${highlighted ? ' is-anchor-pulse' : ''}`}
            >
              <div className="weq-otd-subcard-head">
                <span className="weq-otd-source-tag is-essence">
                  <Star size={12} aria-hidden />
                  <span>群精华</span>
                </span>
                <strong>{groupName}</strong>
                {canPreview ? (
                  <button
                    type="button"
                    className="weq-otd-mini-btn weq-otd-subcard-action"
                    onClick={() => {
                      if (onOpenDayPreview) {
                        onOpenDayPreview({
                          kind: 'group',
                          conv: groupCode,
                          name: groupName,
                          day: dateKey,
                          msgId: item.msgId,
                          msgSeq: item.msgSeq,
                          sendTime,
                          senderUin: item.senderUin,
                        });
                      } else {
                        onOpenGapPreview?.({
                          kind: 'group',
                          conv: groupCode,
                          title: groupName,
                          msgId: item.msgId,
                          msgSeq: item.msgSeq,
                        });
                      }
                    }}
                  >
                    <Eye size={12} aria-hidden />
                    <span>前后文</span>
                  </button>
                ) : null}
              </div>
              {text ? <p className="weq-otd-subcard-text">{text}</p> : null}
              <footer className="weq-otd-subcard-meta">
                {item.senderName ? <span>{item.senderName}</span> : null}
                {item.operatorName ? <span>{item.operatorName} 设为精华</span> : null}
                {item.timeText ? <span>{item.timeText}</span> : null}
              </footer>
            </article>
          );
        })}

        {groupBulletins.map((item, idx) => {
          const anchorId = item.anchorId ?? item.id ?? `bulletin-${idx}`;
          const groupName = item.groupName ?? item.convName ?? item.groupCode ?? '群公告';
          const publisher = item.publisherName || item.senderName;
          const text = item.text ?? item.content ?? '';
          const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
          return (
            <article
              key={anchorId}
              data-anchor-id={anchorId}
              className={`weq-otd-subcard${highlighted ? ' is-anchor-pulse' : ''}`}
            >
              <div className="weq-otd-subcard-head">
                <span className="weq-otd-source-tag">
                  <Megaphone size={12} aria-hidden />
                  <span>群公告</span>
                </span>
                <strong>{item.title || groupName}</strong>
              </div>
              {text ? <p className="weq-otd-subcard-text">{text}</p> : null}
              <footer className="weq-otd-subcard-meta">
                <span>{groupName}</span>
                {publisher ? <span>{publisher}</span> : null}
                {item.timeText ? <span>{item.timeText}</span> : null}
              </footer>
            </article>
          );
        })}
      </div>
    </div>
  );
}

function FilesAndEggsModule({
  dateKey,
  files,
  easterEggs,
  mails,
  includeMail,
  highlightAnchorId,
  onOpenDayPreview,
}: {
  dateKey: string;
  files: readonly OnThisDayFileItem[];
  easterEggs: readonly OnThisDayEasterEggItem[];
  mails: readonly OnThisDayMailItem[];
  includeMail: boolean;
  highlightAnchorId?: string | null;
  onOpenDayPreview?: (req: SharedDayPreviewRequest) => void;
}) {
  const visibleMails = includeMail ? mails : [];
  const hasAnchoredEgg = Boolean(
    highlightAnchorId && easterEggs.some((e) => (e.anchorId ?? e.id) === highlightAnchorId),
  );
  const [eggsExpanded, setEggsExpanded] = useState(hasAnchoredEgg);
  // 锚点经由实时跳转或数据稍后到达时，也要自动展开彩蛋区。
  useEffect(() => {
    if (hasAnchoredEgg) setEggsExpanded(true);
  }, [hasAnchoredEgg]);

  if (files.length === 0 && easterEggs.length === 0 && visibleMails.length === 0) return null;

  return (
    <div className="weq-otd-block" data-memory-module="filesAndEggs">
      <div className="weq-otd-block-head">
        <span className="weq-otd-block-label">文件与彩蛋</span>
        <span className="weq-otd-block-meta">
          {[
            files.length > 0 ? `${files.length} 个文件` : '',
            visibleMails.length > 0 ? `${visibleMails.length} 封邮件` : '',
            easterEggs.length > 0 ? `${easterEggs.length} 条彩蛋` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      {files.length > 0 ? (
        <div className="weq-otd-file-list">
          {files.map((file, idx) => {
            const anchorId = file.anchorId ?? file.id ?? `file-${idx}`;
            const title = file.fileName || '文件记录';
            const sizeText = formatMemoryFileSize(file.fileSize);
            const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
            const canPreview = Boolean(
              file.conv &&
                (file.convKind === 'c2c' ||
                  file.convKind === 'group' ||
                  file.convKind === 'dataline' ||
                  file.convKind === 'guild') &&
                onOpenDayPreview,
            );
            return (
              <div
                key={anchorId}
                data-anchor-id={anchorId}
                className={`weq-otd-file-row${highlighted ? ' is-anchor-pulse' : ''}`}
              >
                <FileText size={14} className="weq-otd-file-icon" aria-hidden />
                <div className="weq-otd-file-meta">
                  <strong title={title}>{title}</strong>
                  <small>
                    {[file.sourceLabel, file.convName, sizeText, file.timeText]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
                {canPreview ? (
                  <button
                    type="button"
                    className="weq-otd-mini-btn"
                    onClick={() =>
                      onOpenDayPreview?.({
                        kind: file.convKind!,
                        conv: file.conv!,
                        name: file.convName || title,
                        day: dateKey,
                        msgId: file.msgId,
                        msgSeq: file.msgSeq,
                        sendTime: file.sendTime,
                        senderUid: file.senderUid,
                      })
                    }
                  >
                    <Eye size={12} aria-hidden />
                    <span>查看</span>
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {visibleMails.length > 0 ? (
        <div className="weq-otd-file-list">
          {visibleMails.map((mail, idx) => {
            const anchorId = mail.anchorId ?? mail.id ?? mail.mailId ?? `mail-${idx}`;
            const sender = mail.senderName || mail.senderEmail || mail.sender || mail.from;
            const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
            return (
              <div
                key={anchorId}
                data-anchor-id={anchorId}
                className={`weq-otd-file-row${highlighted ? ' is-anchor-pulse' : ''}`}
              >
                <Mail size={14} className="weq-otd-file-icon" aria-hidden />
                <div className="weq-otd-file-meta">
                  <strong>{mail.subject || mail.title || '（无主题邮件）'}</strong>
                  <small>
                    {[sender, mail.snippet || mail.summary, mail.timeText]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {easterEggs.length > 0 ? (
        <div className="weq-otd-eggs-disclosure">
          <button
            type="button"
            className="weq-otd-eggs-toggle"
            aria-expanded={eggsExpanded}
            onClick={() => setEggsExpanded((prev) => !prev)}
          >
            {eggsExpanded ? (
              <ChevronDown size={14} aria-hidden />
            ) : (
              <ChevronRight size={14} aria-hidden />
            )}
            <span>
              {eggsExpanded
                ? `收起当日彩蛋（${easterEggs.length} 条）`
                : `展开当日彩蛋（${easterEggs.length} 条，含防撤回 / 首次表情 / 资料变更）`}
            </span>
          </button>

          {eggsExpanded ? (
            <div className="weq-otd-eggs-list">
              {easterEggs.map((egg, idx) => {
                const anchorId = egg.anchorId ?? egg.id ?? `egg-${idx}`;
                const badge =
                  egg.kind === 'anti-recall'
                    ? '防撤回'
                    : egg.kind === 'first-seen-meme'
                      ? '首次表情'
                      : '资料变更';
                const highlighted = Boolean(highlightAnchorId && highlightAnchorId === anchorId);
                const canPreview = Boolean(egg.conv && egg.convKind && onOpenDayPreview);
                return (
                  <div
                    key={anchorId}
                    data-anchor-id={anchorId}
                    className={`weq-otd-egg-row${highlighted ? ' is-anchor-pulse' : ''}`}
                  >
                    <span className="weq-otd-source-tag">{badge}</span>
                    <div className="weq-otd-egg-body">
                      {egg.title ? <strong>{egg.title}</strong> : null}
                      {egg.text ? <p>{egg.text}</p> : null}
                      <small>
                        {[egg.senderName, egg.convName, egg.meta, egg.timeText]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    </div>
                    {canPreview ? (
                      <button
                        type="button"
                        className="weq-otd-mini-btn"
                        onClick={() =>
                          onOpenDayPreview?.({
                            kind: egg.convKind!,
                            conv: egg.conv!,
                            name: egg.convName || egg.title || badge,
                            day: dateKey,
                            msgId: egg.msgId,
                            msgSeq: egg.msgSeq,
                            sendTime: egg.sendTime,
                            senderUid: egg.senderUid,
                            senderUin: egg.senderUin,
                          })
                        }
                      >
                        <Eye size={12} aria-hidden />
                        <span>查看</span>
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 计算某个切片（或单日）当前实际拥有的非空模块集合，用于动态渲染模块筛选筹码。 */
export function availableModulesForSlice(
  slice: OnThisDayYearSliceExt | null | undefined,
  options: {
    enrichment?: OnThisDayOnlineEnrichmentResponse | null;
    responseBirthdays?: readonly OnThisDayBirthdayItem[];
    includeResponseBirthdays?: boolean;
    hasExternalConversations?: boolean;
    preferences: OnThisDayPreferences;
  },
): Set<OnThisDayModuleKey> {
  const modules = new Set<OnThisDayModuleKey>();
  if (options.hasExternalConversations) modules.add('conversations');
  if (!slice) return modules;

  if (
    collectSliceMilestones(
      slice,
      options.enrichment,
      options.responseBirthdays,
      options.includeResponseBirthdays,
    ).length > 0
  ) {
    modules.add('milestones');
  }
  if (slice.conversations.length > 0) modules.add('conversations');
  if (slice.highlights.length > 0) modules.add('highlights');
  const photos = collectSlicePhotos(slice, options.enrichment);
  if (photos.length > 0 || (slice.expiredPhotoCount ?? 0) > 0) {
    modules.add('photos');
  }
  if (options.preferences.showQzone && collectSliceQzone(slice, options.enrichment).length > 0) {
    modules.add('qzone');
  }
  if (
    options.preferences.showCollections &&
    ((slice.collections?.length ?? 0) > 0 ||
      (slice.groupEssences?.length ?? 0) > 0 ||
      (slice.groupBulletins?.length ?? 0) > 0)
  ) {
    modules.add('collections');
  }
  if (options.preferences.showFilesAndEggs) {
    const hasFiles = collectSliceFiles(slice).length > 0;
    const hasEggs = collectSliceEasterEggs(slice).length > 0;
    const hasMails =
      options.preferences.includeMail && collectSliceMails(slice, options.enrichment).length > 0;
    if (hasFiles || hasEggs || hasMails) {
      modules.add('filesAndEggs');
    }
  }
  return modules;
}

export function DayMemorySlice({
  slice,
  mode,
  enrichment,
  responseBirthdays,
  includeResponseBirthdays = false,
  preferences,
  activeModule = 'all',
  isBlindBoxFocus = false,
  highlightAnchorId = null,
  conversationsSlot,
  onOpenDayPreview,
  onOpenGapPreview,
  onLocateMessage,
  onOpenConversation,
  onOpenInCalendar,
  onEnterTimeMachine,
}: {
  slice: OnThisDayYearSliceExt;
  /** 'single-day' = 单日视图（当日会话槽位作为平级模块渲染）；'cross-year' = 历年同日时间轴节点。 */
  mode: 'single-day' | 'cross-year';
  enrichment?: OnThisDayOnlineEnrichmentResponse | null;
  responseBirthdays?: readonly OnThisDayBirthdayItem[];
  includeResponseBirthdays?: boolean;
  preferences: OnThisDayPreferences;
  activeModule?: OnThisDayModuleKey | 'all';
  isBlindBoxFocus?: boolean;
  highlightAnchorId?: string | null;
  /** 单日模式注入完整的 CalendarStatistics 会话列表模块。 */
  conversationsSlot?: ReactNode;
  onOpenDayPreview?: (req: SharedDayPreviewRequest) => void;
  onOpenGapPreview?: (target: FeatureGapPreviewTarget) => void;
  onLocateMessage?: (target: FeatureMessageLocateTarget) => void;
  onOpenConversation?: (target: { kind: 'group' | 'c2c'; conv: string }) => void;
  onOpenInCalendar?: (dateKey: string) => void;
  onEnterTimeMachine?: (dateKey: string) => void;
}) {
  const milestones = useMemo(
    () => collectSliceMilestones(slice, enrichment, responseBirthdays, includeResponseBirthdays),
    [slice, enrichment, responseBirthdays, includeResponseBirthdays],
  );
  const photos = useMemo(() => collectSlicePhotos(slice, enrichment), [slice, enrichment]);
  const qzoneItems = useMemo(() => collectSliceQzone(slice, enrichment), [slice, enrichment]);
  const files = useMemo(() => collectSliceFiles(slice), [slice]);
  const easterEggs = useMemo(() => collectSliceEasterEggs(slice), [slice]);
  const mails = useMemo(() => collectSliceMails(slice, enrichment), [slice, enrichment]);

  const show = (key: OnThisDayModuleKey) => activeModule === 'all' || activeModule === key;

  const handlePreviewPhoto = (photo: OnThisDayPhotoExt) => {
    if (onOpenDayPreview) {
      onOpenDayPreview({
        kind: photo.kind,
        conv: photo.conv,
        name: photo.convName,
        day: slice.dateKey,
        msgId: photo.msgId,
        msgSeq: photo.msgSeq,
        sendTime: photo.sendTime,
        senderUid: photo.senderUid,
        senderUin: photo.senderUin,
      });
    } else if (onOpenGapPreview) {
      onOpenGapPreview({
        kind: photo.kind,
        conv: photo.conv,
        title: photo.convName,
        msgId: photo.msgId,
        msgSeq: photo.msgSeq,
        senderUid: photo.senderUid,
        senderUin: photo.senderUin,
      });
    }
  };

  const inner = (
    <article
      className={`weq-otd-spread${mode === 'single-day' ? ' is-single-day' : ''}`}
      data-year-slice={slice.year}
      data-date-key={slice.dateKey}
    >
      {mode === 'cross-year' ? (
        <header className="weq-otd-spread-head">
          <div className="weq-otd-spread-title-row">
            <h2 className="weq-otd-year-num">{slice.year}</h2>
            <span className={`weq-otd-era-badge${slice.yearsAgo === 0 ? ' is-current' : ''}`}>
              {slice.eraLabel}
            </span>
            {isBlindBoxFocus && <span className="weq-otd-blindbox-badge">抽中年份</span>}
          </div>
          <div className="weq-otd-spread-stats">
            <span>{slice.dateKey}</span>
            <span>{slice.totalMessages} 条消息</span>
            <span>{slice.activeConversations} 个活跃会话</span>
            {onOpenInCalendar ? (
              <button
                type="button"
                className="weq-otd-mini-btn weq-otd-calendar-link"
                onClick={() => onOpenInCalendar(slice.dateKey)}
              >
                <CalendarDays size={12} aria-hidden />
                <span>当日日历</span>
              </button>
            ) : null}
            {onEnterTimeMachine ? (
              <button
                type="button"
                className="weq-otd-mini-btn"
                onClick={() => onEnterTimeMachine(slice.dateKey)}
              >
                <History size={12} aria-hidden />
                <span>回到这一天</span>
              </button>
            ) : null}
          </div>
        </header>
      ) : null}

      {/* 1. 当日节点 */}
      {show('milestones') && milestones.length > 0 ? (
        <div className="weq-otd-block" data-memory-module="milestones">
          <div className="weq-otd-block-head">
            <span className="weq-otd-block-label">当日节点</span>
            <span className="weq-otd-block-meta">{milestones.length} 项</span>
          </div>
          <div className="weq-otd-milestone-grid">
            {milestones.map((item) => (
              <MilestoneCard
                key={item.id}
                item={item}
                highlighted={Boolean(
                  highlightAnchorId &&
                    (item.anchorId === highlightAnchorId || item.id === highlightAnchorId),
                )}
                onOpenConversation={onOpenConversation}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* 2. 当日会话（单日模式注入完整 CalendarStatistics；跨年模式渲染会话胶囊并打开共享右侧预览） */}
      {show('conversations') ? (
        conversationsSlot ? (
          <div
            className="weq-otd-block weq-otd-day-conversations-peer"
            data-memory-module="conversations"
          >
            <div className="weq-otd-block-head">
              <span className="weq-otd-block-label">当日会话</span>
              <span className="weq-otd-block-meta">点击任意会话在右侧预览当日消息</span>
            </div>
            {conversationsSlot}
          </div>
        ) : slice.conversations.length > 0 ? (
          <div className="weq-otd-block" data-memory-module="conversations">
            <div className="weq-otd-block-head">
              <span className="weq-otd-block-label">当日会话</span>
              <span className="weq-otd-block-meta">点击预览当日记录</span>
            </div>
            <div className="weq-otd-conv-strip">
              {slice.conversations.map((conv) => {
                const convAnchorId = `${conv.kind}:${conv.conv}:${conv.firstMsgId || conv.sampleMsgId}`;
                return (
                  <ConversationCapsule
                    key={`${conv.kind}:${conv.conv}`}
                    conv={conv}
                    dateKey={slice.dateKey}
                    highlighted={Boolean(highlightAnchorId && highlightAnchorId === convAnchorId)}
                    onOpenDayPreview={onOpenDayPreview}
                    onOpenGapPreview={onOpenGapPreview}
                    onLocateMessage={onLocateMessage}
                    onOpenConversation={onOpenConversation}
                  />
                );
              })}
            </div>
          </div>
        ) : null
      ) : null}

      {/* 3. 精选对话片段 */}
      {show('highlights') && slice.highlights.length > 0 ? (
        <div className="weq-otd-block" data-memory-module="highlights">
          <div className="weq-otd-block-head">
            <span className="weq-otd-block-label">精选对话片段</span>
            <span className="weq-otd-block-meta">{slice.highlights.length} 条</span>
          </div>
          <div className="weq-otd-quote-grid">
            {slice.highlights.map((item) => (
              <HighlightCard
                key={item.id}
                item={item}
                dateKey={slice.dateKey}
                highlighted={Boolean(
                  highlightAnchorId &&
                    (item.anchorId === highlightAnchorId ||
                      item.id === highlightAnchorId ||
                      item.msgId === highlightAnchorId),
                )}
                onOpenDayPreview={onOpenDayPreview}
                onOpenGapPreview={onOpenGapPreview}
                onLocateMessage={onLocateMessage}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* 4. 实拍照片墙 */}
      {show('photos') ? (
        <OnThisDayPhotoWall
          year={slice.year}
          dateKey={slice.dateKey}
          photos={photos}
          expiredPhotoCount={slice.expiredPhotoCount ?? 0}
          highlightAnchorId={highlightAnchorId}
          onPreviewPhoto={onOpenDayPreview ? handlePreviewPhoto : undefined}
          onOpenGapPreview={onOpenGapPreview}
          onLocateMessage={onLocateMessage}
        />
      ) : null}

      {/* 5. 空间动态 */}
      {show('qzone') && preferences.showQzone ? (
        <QzoneModule items={qzoneItems} highlightAnchorId={highlightAnchorId} />
      ) : null}

      {/* 6. 收藏与群精华/公告 */}
      {show('collections') && preferences.showCollections ? (
        <CollectionsAndGroupModule
          dateKey={slice.dateKey}
          collections={slice.collections ?? []}
          groupEssences={slice.groupEssences ?? []}
          groupBulletins={slice.groupBulletins ?? []}
          highlightAnchorId={highlightAnchorId}
          onOpenDayPreview={onOpenDayPreview}
          onOpenGapPreview={onOpenGapPreview}
        />
      ) : null}

      {/* 7. 文件与彩蛋 */}
      {show('filesAndEggs') && preferences.showFilesAndEggs ? (
        <FilesAndEggsModule
          dateKey={slice.dateKey}
          files={files}
          easterEggs={easterEggs}
          mails={mails}
          includeMail={preferences.includeMail}
          highlightAnchorId={highlightAnchorId}
          onOpenDayPreview={onOpenDayPreview}
        />
      ) : null}
    </article>
  );

  if (mode === 'single-day') {
    return (
      <section className="weq-otd-single-section" aria-label={`${slice.dateKey} 当日记忆`}>
        {inner}
      </section>
    );
  }

  return (
    <section
      className={`weq-otd-year-section${isBlindBoxFocus ? ' is-blindbox-focus' : ''}`}
      aria-label={`${slice.year} 年记录`}
    >
      <div className="weq-otd-rail-node" aria-hidden>
        <span className="weq-otd-rail-dot" />
      </div>
      {inner}
    </section>
  );
}
