import { useRef, type ReactNode, type MouseEvent } from 'react';
import { useSearchTargetFocus } from '../hooks/useSearchTargetFocus';
import { albumMediaUrl } from '../lib/resourceUrl';
import { ShimmerImage } from './ShimmerImage';
import type { GroupNoticeEntry } from '../lib/groupNotices';
import { ProfileAvatar } from './ProfileAvatar';
import { QqAvatar } from './QqAvatar';
import { QzoneTime } from './QzoneTime';

export function GroupBulletinList({
  entries,
  groupCode,
  groupName,
  tools,
  onContextMenu,
  initialNoticeId,
}: {
  entries: GroupNoticeEntry[];
  groupCode: string;
  groupName: string;
  tools: (entry: GroupNoticeEntry) => ReactNode;
  onContextMenu: (event: MouseEvent, entry: GroupNoticeEntry) => void;
  initialNoticeId?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const targetKey = initialNoticeId ? `notice:${initialNoticeId}` : undefined;
  useSearchTargetFocus(
    root,
    'data-notice-key',
    targetKey,
    entries.some((entry) => entry.key === targetKey),
  );
  return (
    <div ref={root} className="group-bulletins-list">
      {entries.map((entry) => {
        const publisherName = entry.publisherName || `用户 ${entry.publisherUid || '未知'}`;
        const target = {
          identity: entry.publisherUid,
          uin: entry.publisherUin,
          name: entry.publisherName || entry.publisherUid,
          avatarUrl: entry.publisherAvatar,
          group: { code: groupCode, name: groupName },
        };
        const entryTools = tools(entry);
        return (
          <article
            key={entry.key}
            className="group-bulletin-item group-bulletin-post"
            data-notice-key={entry.key}
            data-notice-id={entry.noticeId}
            onContextMenu={(event) => onContextMenu(event, entry)}
          >
            <header className="group-bulletin-byline">
              <div className="group-bulletin-person">
                <ProfileAvatar className="group-bulletin-author" target={target}>
                  <QqAvatar uin={entry.publisherUin} url={entry.publisherAvatar} size={34} />
                </ProfileAvatar>
                <div className="group-bulletin-person-info">
                  <ProfileAvatar
                    className="weq-qzn-person-link group-bulletin-publisher-name"
                    target={target}
                  >
                    <span>{publisherName}</span>
                  </ProfileAvatar>
                  {(entry.date || entry.readNum !== undefined) && (
                    <div className="group-bulletin-date">
                      {entry.date && <QzoneTime value={entry.date} />}
                      {entry.readNum !== undefined && (
                        <span>
                          <span className="weq-number weq-number-inherit">{entry.readNum}</span>{' '}
                          人已读
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
              {entryTools ? <div className="group-bulletin-tools">{entryTools}</div> : null}
            </header>
            <div className="message-content group-bulletin-content">
              <p>{entry.text}</p>
              {entry.images.length > 0 && (
                <div className="group-bulletin-images">
                  {entry.images.map((image) => (
                    <span key={image.id} className="weq-media-inline">
                      <ShimmerImage
                        src={albumMediaUrl(`https://gdynamic.qpic.cn/gdynamic/${image.id}/628`)}
                        alt="公告图片"
                        loading="lazy"
                      />
                    </span>
                  ))}
                </div>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
