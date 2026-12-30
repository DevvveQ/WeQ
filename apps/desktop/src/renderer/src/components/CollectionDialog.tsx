import { useTabPanelMotion } from '../hooks/useTabPanelMotion';
import { mobileBack, useMobileBack } from '../hooks/useMobileNavigation';
import { useMobileWebLayout } from '../hooks/useMobileWebViewport';
import { filterByName } from '../lib/nameSearch';
import { ToolbarLabel } from './CompactToolbar';
import { observeCompactToolbar } from './CompactToolbar.shared';
import { NumericText } from './NumericText';
import { TimeLabel } from './TimeLabel';
import * as timeFormat from '@weq/time';
import { eventTimeFormatter } from '@weq/time';
/**
 * 收藏 —— QQ favorites lightbox.
 *
 * Opened from the left rail (like the settings dialog). Loads ALL collected
 * items once via `account.listCollections` (paging the service until
 * `hasMore` is false — 收藏 sets are small), then does search + kind filter +
 * true pagination (翻页, not scroll) entirely client-side for instant response.
 *
 * Every content kind (text / link / gallery / audio / video / file / location
 * / richMedia / unknown) has its own card renderer. Collector-CDN images route
 * through the disk-cached avatar bridge (`collectionImageUrl`); clicking one
 * opens the shared lightbox. Location cards degrade gracefully — coordinates
 * always render even when name/address are empty.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useDebouncedLoading } from '../hooks/useDebouncedLoading';
import { isRecentPageRead } from '../lib/pageDataCache';
import { usePageDataCache, usePageState } from './PageSnapshots.shared';
import { pageValue } from '../lib/pageSnapshots';
import { APP_NAVIGATION } from '../lib/appNavigation';

const CollectionHeaderIcon = APP_NAVIGATION.collections.icon;
import {
  Bookmark,
  Check,
  CheckCheck,
  CircleAlert,
  ChevronLeft,
  ChevronRight,
  CloudDownload,
  Download,
  ExternalLink,
  FileText,
  Film,
  FlipHorizontal2,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  ListChecks,
  MapPin,
  Music,
  Play,
  RefreshCw,
  Search,
  SearchX,
  X,
} from 'lucide-react';
import { client } from '../trpc/client';
import { QqAvatar } from './QqAvatar';
import { ProfileAvatar } from './ProfileAvatar';
import { openMediaPreview } from './mediaPreviewStore.shared';
import { collectionImageUrl } from '../lib/resourceUrl';
import { closeFromScrim, useEscapeToClose } from '../im-template/template/modalUtils';
import { CollectionAttachments } from './CollectionAttachments';
import { CollectionContent } from './CollectionContent';
import { collectionContentText } from './CollectionContent.shared';
import { CollectionImage } from './CollectionImage';
import { useDataSaver } from '../lib/dataSaver';
import { CollectionExportDialog } from '../views/export/CollectionExportDialog';
import { EmptyState } from './EmptyState';
import { useMultiSelection, type MultiSelectionItemProps } from '../hooks/useMultiSelection';
import { useContentMultiSelect, useRequestContentExport } from '../state/contentSelection.shared';
import { useQQReadActivity } from '../hooks/useQQAutoRefresh';
import '../styles/collection-dialog.css';
import '../styles/collection-search.css';

interface PicWire {
  uri: string;
  width: number;
  height: number;
}

interface CollectionItemWire {
  textTruncated?: boolean;
  contentStatus?: 'summary' | 'truncated' | 'cached';
  fullContent: string;
  fullContentFormat: 'text' | 'html' | 'binary' | null;
  cid: string;
  kind: string;
  type: number;
  createTime: number;
  collectTime: number;
  authorName: string;
  authorUin: string;
  groupName: string;
  text: string;
  link: { url: string; title: string; publisher: string; brief: string; pics: PicWire[] } | null;
  gallery: { pics: PicWire[] } | null;
  audio: { duration: number; stt: string } | null;
  video: {
    title: string;
    duration: number;
    cover: PicWire | null;
    fileName: string;
    fileSize: string;
  } | null;
  file: { name: string; size: string; ext: string } | null;
  location: { name: string; address: string; latitude: number; longitude: number } | null;
  richMedia: {
    title: string;
    subTitle: string;
    brief: string;
    originalUri: string;
    pics: PicWire[];
  } | null;
}

const PAGE_SIZE = 8;
let requestSequence = 0;

function collectionRequestId(prefix: string): string {
  requestSequence += 1;
  return `${prefix}-${Date.now()}-${requestSequence}-${Math.random().toString(36).slice(2, 10)}`;
}

type CollectionSource = 'db' | 'network';

interface CollectionPageWire {
  items: CollectionItemWire[];
  hasMore: boolean;
  cacheIncomplete?: boolean;
  cachedCount?: number;
}

interface CollectionFetchResult {
  items: CollectionItemWire[];
  cacheIncomplete: boolean;
  cachedCount: number;
}

type CollectionCloudErrorCode =
  | 'offline'
  | 'capability-disabled'
  | 'credential-missing'
  | 'auth-failed'
  | 'rate-limited'
  | 'network'
  | 'service';

interface CollectionCloudErrorData {
  code: CollectionCloudErrorCode;
  cloudUnavailable: boolean;
  retryAfterMs?: number;
  upstreamCode?: number;
}

function readCollectionCloudError(error: unknown): CollectionCloudErrorData | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: { collectionCloudError?: unknown } }).data;
  const info = data?.collectionCloudError;
  if (!info || typeof info !== 'object') return null;
  const record = info as Partial<CollectionCloudErrorData>;
  if (typeof record.code !== 'string' || typeof record.cloudUnavailable !== 'boolean') {
    return null;
  }
  return record as CollectionCloudErrorData;
}

interface CollectionDetailPatch {
  cid: string;
  contentStatus: 'cached';
  fullContent: string;
  fullContentFormat: 'text' | 'html' | 'binary' | null;
}

interface DetailSyncProgress {
  done: number;
  total: number;
  failed: number;
  cancelling: boolean;
  cancelled: boolean;
  message: string | null;
}

/** Page through `account.listCollections` until exhausted. 收藏集通常不大。 */
async function fetchAllCollections(
  source: CollectionSource,
  signal: AbortSignal,
  onPage?: (items: CollectionItemWire[]) => void,
): Promise<CollectionFetchResult | null> {
  const all: CollectionItemWire[] = [];
  let offset = 0;
  let cacheIncomplete = false;
  let cachedCount = 0;
  const seen = new Set<string>();
  for (let page = 0; page < 1000; page++) {
    signal.throwIfAborted();
    const res = (await client.account.listCollections.query(
      { limit: 100, offset, source },
      { signal },
    )) as CollectionPageWire | null;
    signal.throwIfAborted();
    // network 路径拿不到 p_skey / 请求失败时返回 null —— 保留已有的 db 结果。
    if (!res) return null;
    if (res.cacheIncomplete) cacheIncomplete = true;
    if (typeof res.cachedCount === 'number' && res.cachedCount > cachedCount) {
      cachedCount = res.cachedCount;
    }
    const inPage = new Set(seen);
    const fresh = res.items.filter((item) => {
      if (inPage.has(item.cid)) return false;
      inPage.add(item.cid);
      return true;
    });
    if (res.hasMore && !fresh.length) throw new Error('收藏分页没有进展，未标记加载完成。');
    for (const item of fresh) {
      seen.add(item.cid);
      all.push(item);
    }
    onPage?.([...all]);
    if (!res.hasMore) {
      return {
        items: all,
        cacheIncomplete,
        cachedCount: cachedCount || all.length,
      };
    }
    offset += res.items.length;
  }
  throw new Error('收藏分页达到安全上限，未标记加载完成。');
}

/** Ordered kind filter chips. `all` first, then by rough frequency. */
const KIND_FILTERS: { id: string; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'richMedia', label: '图文' },
  { id: 'link', label: '链接' },
  { id: 'gallery', label: '图片' },
  { id: 'video', label: '视频' },
  { id: 'audio', label: '语音' },
  { id: 'file', label: '文件' },
  { id: 'location', label: '位置' },
  { id: 'text', label: '文本' },
  { id: 'unknown', label: '其他' },
];

const KIND_LABEL: Record<string, string> = Object.fromEntries(
  KIND_FILTERS.map((k) => [k.id, k.label]),
);

function humanSize(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

function humanTime(ms: number): string {
  if (!ms) return '';
  try {
    return eventTimeFormatter.format(new Date(ms));
  } catch {
    return '';
  }
}

function humanSeconds(sec: number): string {
  return sec > 0 ? timeFormat.formatDuration(sec) : '';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function cachedContentText(it: CollectionItemWire): string {
  if (!it.fullContent) return '';
  if (it.fullContentFormat !== 'html') return it.fullContent;
  try {
    return collectionContentText(it.fullContent);
  } catch {
    return '';
  }
}

function applyDetailPatch(
  item: CollectionItemWire,
  patch: CollectionDetailPatch,
): CollectionItemWire {
  return item.cid === patch.cid ? { ...item, ...patch } : item;
}

function isCloudUnavailableError(error: unknown): boolean {
  return readCollectionCloudError(error)?.cloudUnavailable === true;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError')
  );
}

function detailErrorText(error: unknown): string {
  if (isAbortError(error)) return '同步已取消';
  const cloud = readCollectionCloudError(error);
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (cloud) {
    switch (cloud.code) {
      case 'offline':
      case 'credential-missing':
        return text || '需要当前账号在本机 QQ 在线才能同步收藏';
      case 'capability-disabled':
        return text || '当前未启用 QQ 在线能力，请在「QQ 能力档位」切换后再同步';
      case 'auth-failed':
        return text || 'QQ 收藏凭据已失效，请保持 QQ 在线后重试';
      case 'rate-limited':
        return text || '请求过于频繁，请稍后再试';
      default:
        return text || '同步收藏失败';
    }
  }
  return text || '同步详情失败';
}

/** All searchable text for one item, lower-cased. */
function searchCorpus(it: CollectionItemWire): string {
  const parts = [it.authorName, it.groupName, it.text, cachedContentText(it)];
  if (it.link) parts.push(it.link.title, it.link.publisher, it.link.brief, it.link.url);
  if (it.richMedia)
    parts.push(
      it.richMedia.title,
      it.richMedia.subTitle,
      it.richMedia.brief,
      it.richMedia.originalUri,
    );
  if (it.video) parts.push(it.video.title, it.video.fileName);
  if (it.audio) parts.push(it.audio.stt);
  if (it.file) parts.push(it.file.name);
  if (it.location) parts.push(it.location.name, it.location.address);
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function kindIcon(kind: string, size = 13): ReactElement {
  switch (kind) {
    case 'link':
      return <Link2 size={size} strokeWidth={1.8} />;
    case 'gallery':
      return <ImageIcon size={size} strokeWidth={1.8} />;
    case 'video':
      return <Film size={size} strokeWidth={1.8} />;
    case 'audio':
      return <Music size={size} strokeWidth={1.8} />;
    case 'file':
      return <FileText size={size} strokeWidth={1.8} />;
    case 'location':
      return <MapPin size={size} strokeWidth={1.8} />;
    case 'richMedia':
      return <Layers size={size} strokeWidth={1.8} />;
    default:
      return <Bookmark size={size} strokeWidth={1.8} />;
  }
}

/** A thumbnail that hides itself if the collector CDN 404s / times out. */
function Thumb({
  pic,
  alt,
  detail = false,
  onOpen,
}: {
  pic: PicWire;
  alt: string;
  detail?: boolean;
  onOpen?: () => void;
}): ReactElement {
  const deferred = useDataSaver(
    (state) => state.enabled && state.behavior.dataSaverImageLoading !== 'original',
  );
  const [failedSrc, setFailedSrc] = useState('');
  const src = collectionImageUrl(pic.uri);
  const failed = failedSrc === src;
  const knownWidth = pic.width > 0 && pic.height > 0 ? Math.round(pic.width) : undefined;
  const knownHeight = knownWidth ? Math.round(pic.height) : undefined;
  const buttonClass = detail
    ? `weq-col-detail-image${failed && !deferred ? ' is-broken' : ''}${failed && deferred ? ' is-deferred' : ''}`
    : `weq-col-thumb${failed && !deferred ? ' is-broken' : ''}`;
  return (
    <button
      type="button"
      className={buttonClass}
      onClick={() =>
        onOpen
          ? onOpen()
          : openMediaPreview({ items: [{ key: src, kind: 'image', src: src, title: alt }] })
      }
      title={failed && deferred ? '加载图片' : '查看大图'}
    >
      <CollectionImage
        originalSrc={pic.uri}
        alt={alt}
        width={knownWidth}
        height={knownHeight}
        loading="lazy"
        style={failed ? { visibility: 'hidden', position: 'absolute', inset: 0 } : undefined}
        onError={() => setFailedSrc(src)}
        onLoad={() => setFailedSrc('')}
      />
      {failed && deferred ? <span>加载图片</span> : null}
    </button>
  );
}

function PicGrid({
  pics,
  alt,
  detail = false,
}: {
  pics: PicWire[];
  alt: string;
  detail?: boolean;
}): ReactElement | null {
  if (!pics.length) return null;
  if (detail) {
    const previewItems = pics.map((p, i) => {
      const src = collectionImageUrl(p.uri);
      return { key: `${src}#${i}`, kind: 'image' as const, src, title: alt };
    });
    return (
      <div className="weq-col-detail-pics">
        {pics.map((p, i) => (
          <Thumb
            // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
            key={`${p.uri}-${i}`}
            pic={p}
            alt={alt}
            detail
            onOpen={() => openMediaPreview({ items: previewItems, initialIndex: i })}
          />
        ))}
      </div>
    );
  }
  return (
    <div className={`weq-col-picgrid weq-col-picgrid-${Math.min(pics.length, 3)}`}>
      {pics.slice(0, 6).map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 列表按位置渲染,无稳定唯一键
        <Thumb key={`${p.uri}-${i}`} pic={p} alt={alt} />
      ))}
      {pics.length > 6 ? (
        <span className="weq-col-picmore">
          +<span className="weq-number weq-number-inherit">{pics.length - 6}</span>
        </span>
      ) : null}
    </div>
  );
}

function CardBody({
  it,
  detail = false,
}: {
  it: CollectionItemWire;
  detail?: boolean;
}): ReactElement {
  const cachedText = cachedContentText(it);
  switch (it.kind) {
    case 'text':
      return <p className="weq-col-text">{cachedText || it.text || '(空文本)'}</p>;

    case 'link': {
      const l = it.link;
      if (!l) return <p className="weq-col-text is-muted">暂无链接内容</p>;
      const cover = l.pics[0];
      return (
        <button
          type="button"
          className="weq-col-link"
          onClick={() => l.url && window.open(l.url, '_blank')}
          title={l.url}
        >
          {cover ? (
            <CollectionImage
              className="weq-col-link-thumb"
              originalSrc={cover.uri}
              alt=""
              loading="lazy"
            />
          ) : (
            <span className="weq-col-link-thumb is-fallback">
              <Link2 size={20} strokeWidth={1.6} />
            </span>
          )}
          <span className="weq-col-link-meta">
            <span className="weq-col-link-title">{l.title || l.url || '链接'}</span>
            {l.brief ? <span className="weq-col-link-brief">{l.brief}</span> : null}
            <span className="weq-col-link-host">
              <ExternalLink size={11} strokeWidth={1.8} />
              {l.publisher || hostOf(l.url)}
            </span>
          </span>
        </button>
      );
    }

    case 'gallery':
      return <PicGrid pics={it.gallery?.pics ?? []} alt="收藏图片" detail={detail} />;

    case 'audio': {
      const a = it.audio;
      if (!a) return <p className="weq-col-text is-muted">暂无语音内容</p>;
      return (
        <div className="weq-col-media-row">
          <span className="weq-col-media-icon">
            <Music size={18} strokeWidth={1.6} />
          </span>
          <span className="weq-col-media-meta">
            <span className="weq-col-media-title">
              语音
              {humanSeconds(a.duration / 1000) ? (
                <NumericText>{`（${humanSeconds(a.duration / 1000)}）`}</NumericText>
              ) : (
                ''
              )}
            </span>
            {a.stt ? (
              <span className="weq-col-media-sub" data-privacy-sensitive>
                {a.stt}
              </span>
            ) : null}
          </span>
        </div>
      );
    }

    case 'video': {
      const v = it.video;
      if (!v) return <p className="weq-col-text is-muted">暂无视频内容</p>;
      const src = v.cover ? collectionImageUrl(v.cover.uri) : null;
      return (
        <div className="weq-col-video">
          <button
            type="button"
            className="weq-col-video-cover"
            title={src ? (detail ? '查看视频封面' : '查看封面') : undefined}
            onClick={() =>
              src &&
              openMediaPreview({
                items: [{ key: src, kind: 'image', src: src, title: v.title || '视频封面' }],
              })
            }
            disabled={!src}
          >
            {src && v.cover ? (
              <CollectionImage
                originalSrc={v.cover.uri}
                alt=""
                width={
                  v.cover.width > 0 && v.cover.height > 0 ? Math.round(v.cover.width) : undefined
                }
                height={
                  v.cover.width > 0 && v.cover.height > 0 ? Math.round(v.cover.height) : undefined
                }
              />
            ) : (
              <Film size={26} strokeWidth={1.4} />
            )}
            {!detail ? (
              <span className="weq-col-video-play">
                <Play size={18} strokeWidth={1.8} fill="currentColor" />
              </span>
            ) : null}
            {humanSeconds(v.duration) ? (
              <span className="weq-col-video-dur">
                <span className="weq-number weq-number-inherit">{humanSeconds(v.duration)}</span>
              </span>
            ) : null}
          </button>
          <span className="weq-col-media-sub">
            <span data-privacy-sensitive={Boolean(v.title || v.fileName) || undefined}>
              {v.title || v.fileName || '视频'}
            </span>
            {humanSize(v.fileSize) ? (
              <NumericText>{`（${humanSize(v.fileSize)}）`}</NumericText>
            ) : (
              ''
            )}
          </span>
        </div>
      );
    }

    case 'file': {
      const f = it.file;
      if (!f) return <p className="weq-col-text is-muted">暂无文件内容</p>;
      return (
        <div className="weq-col-media-row">
          <span className="weq-col-media-icon">
            {f.ext ? (
              <span className="weq-col-file-ext">{f.ext}</span>
            ) : (
              <FileText size={18} strokeWidth={1.6} />
            )}
          </span>
          <span className="weq-col-media-meta">
            <span
              className="weq-col-media-title"
              data-privacy-sensitive={Boolean(f.name) || undefined}
            >
              {f.name || '文件'}
            </span>
            {humanSize(f.size) ? (
              <span className="weq-col-media-sub">
                <span className="weq-number weq-number-inherit">{humanSize(f.size)}</span>
              </span>
            ) : null}
          </span>
        </div>
      );
    }

    case 'location': {
      const loc = it.location;
      if (!loc) return <p className="weq-col-text is-muted">暂无位置信息</p>;
      const hasCoord = Boolean(loc.latitude || loc.longitude);
      const mapUrl = hasCoord
        ? `https://uri.amap.com/marker?position=${loc.longitude},${loc.latitude}&name=${encodeURIComponent(loc.name || '收藏位置')}`
        : '';
      return (
        <div className="weq-col-location">
          <span className="weq-col-loc-pin">
            <MapPin size={18} strokeWidth={1.7} />
          </span>
          <span className="weq-col-loc-meta">
            <span className="weq-col-loc-name">{loc.name || '未命名地点'}</span>
            {loc.address ? <span className="weq-col-loc-addr">{loc.address}</span> : null}
            {hasCoord ? (
              <span className="weq-col-loc-coord">
                <span className="weq-number weq-number-inherit">{loc.latitude.toFixed(5)}</span>,{' '}
                <span className="weq-number weq-number-inherit">{loc.longitude.toFixed(5)}</span>
              </span>
            ) : null}
          </span>
          {mapUrl ? (
            <button
              type="button"
              className="weq-col-loc-open"
              onClick={() => window.open(mapUrl, '_blank')}
              title="在地图中查看"
            >
              <ExternalLink size={13} strokeWidth={1.8} />
            </button>
          ) : null}
        </div>
      );
    }

    case 'richMedia': {
      const r = it.richMedia ?? { title: '', subTitle: '', brief: '', originalUri: '', pics: [] };
      const heading = r.title || r.subTitle;
      const body = cachedText || r.brief;
      const hasAny = heading || body || r.pics.length;
      return (
        <div className="weq-col-rich">
          {heading ? <p className="weq-col-rich-title">{heading}</p> : null}
          {body ? <p className="weq-col-text">{body}</p> : null}
          <PicGrid pics={r.pics} alt={heading || '收藏内容'} detail={detail} />
          {!hasAny ? <p className="weq-col-text is-muted">(无文本内容)</p> : null}
        </div>
      );
    }

    default:
      return (
        <p className="weq-col-text is-muted">
          未知类型（type <span className="weq-number weq-number-inherit">{it.type}</span>）
        </p>
      );
  }
}

function CollectionCard({
  it,
  onOpen,
  selected,
  selecting,
  selectionProps,
}: {
  it: CollectionItemWire;
  onOpen: (item: CollectionItemWire) => void;
  selected?: boolean;
  selecting?: boolean;
  selectionProps: MultiSelectionItemProps;
}): ReactElement {
  return (
    <article className="weq-col-card" {...selectionProps}>
      <header className="weq-col-card-head">
        {selecting ? (
          <input
            type="checkbox"
            aria-label={`选择收藏 ${it.cid}`}
            checked={selected ?? false}
            readOnly
          />
        ) : null}
        <ProfileAvatar
          className="weq-identity-link"
          enabled={!selecting}
          target={{ identity: it.authorUin, name: it.authorName }}
        >
          <QqAvatar uin={it.authorUin || undefined} size={26} className="weq-col-avatar" />
          <span className="weq-col-card-who">
            <span className="weq-col-card-name">{it.authorName || '未知'}</span>
          </span>
        </ProfileAvatar>
        {it.groupName ? <span className="weq-col-card-group">{it.groupName}</span> : null}
        <span className={`weq-col-kind-badge weq-col-kind-${it.kind}`}>
          {kindIcon(it.kind)}
          {KIND_LABEL[it.kind] ?? '其他'}
        </span>
      </header>
      <div className="weq-col-card-body">
        <CardBody it={it} />
      </div>
      <footer className="weq-col-card-foot">
        <TimeLabel value={it.collectTime} precision="millisecond">
          {humanTime(it.collectTime)}
        </TimeLabel>
        <button type="button" className="weq-col-detail-open" onClick={() => onOpen(it)}>
          查看详情
          <ChevronRight size={12} />
        </button>
      </footer>
    </article>
  );
}

export function CollectionDialog({
  open,
  onClose,
  embedded = false,
  searchTarget,
}: {
  open: boolean;
  onClose: () => void;
  embedded?: boolean;
  searchTarget?: { cid: string; revision: number } | null;
}): ReactElement | null {
  const activity = useQQReadActivity(open, { onlineOnly: false });
  const networkActivity = useQQReadActivity(open);
  const dataCache = usePageDataCache();
  const [cached] = useState(() =>
    dataCache.read<{
      items: CollectionItemWire[];
      localAt: number;
      cloudAt: number;
      cacheIncomplete?: boolean;
      cachedCount?: number;
    }>('collections'),
  );
  const [items, setItems] = useState<CollectionItemWire[]>(cached?.items ?? []);
  const [cacheMeta, setCacheMeta] = useState<{ incomplete: boolean; count: number }>({
    incomplete: Boolean(cached?.cacheIncomplete),
    count: cached?.cachedCount ?? cached?.items.length ?? 0,
  });
  const readAt = useRef({ localAt: cached?.localAt ?? 0, cloudAt: cached?.cloudAt ?? 0 });
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const multiSelect = useContentMultiSelect({ kind: 'collections', container: 'all' });
  const requestExport = useRequestContentExport();
  const [loaded, setLoaded] = useState(Boolean(cached));
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  useEffect(() => {
    if (loaded) {
      dataCache.write('collections', {
        items,
        ...readAt.current,
        cacheIncomplete: cacheMeta.incomplete,
        cachedCount: cacheMeta.count,
      });
    }
  }, [items, loaded, cacheMeta, dataCache]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [cloudSynced, setCloudSynced] = useState(Boolean(cached?.cloudAt));
  const [cloudHint, setCloudHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const syncInFlight = useRef(false);
  const [query, setQuery] = usePageState('collection:query', '', pageValue.string);
  const [kind, setKind] = usePageState('collection:kind', 'all', pageValue.string);
  const { panel: kindPanel, rememberScroll: rememberKindScroll } = useTabPanelMotion(kind, true);
  const [page, setPage] = usePageState('collection:page', 0, pageValue.number);
  const previousFilter = useRef({ query, kind });
  const [reload, setReload] = useState(0);
  const handledReload = useRef(reload);
  const [detailId, setDetailId] = usePageState('collection:detail', null, pageValue.optionalString);
  const [handledSearch, setHandledSearch] = usePageState(
    'collection:search-revision',
    null,
    pageValue.number.nullable(),
  );
  const [selectedItem, setSelected] = useState<CollectionItemWire | null>(
    () => cached?.items.find((item) => item.cid === detailId) ?? null,
  );
  const selected = useMemo(
    () =>
      detailId
        ? selectedItem?.cid === detailId
          ? selectedItem
          : (items.find((item) => item.cid === detailId) ?? null)
        : null,
    [detailId, selectedItem, items],
  );
  const selectedCid = selected?.cid;
  const listScrollTop = useRef(0);
  const wasInDetail = useRef(Boolean(selectedCid));
  const [detailErrorState, setDetailErrorState] = useState<{ cid: string; message: string } | null>(
    null,
  );
  const detailError =
    selectedCid && detailErrorState?.cid === selectedCid ? detailErrorState.message : null;
  const [forcedDetailReload, setForcedDetailReload] = useState<{ cid: string; seq: number } | null>(
    null,
  );
  const [settledDetailKey, setSettledDetailKey] = useState<string | null>(null);
  const openDetail = (item: CollectionItemWire | null) => {
    if (!selectedCid && item && kindPanel.current) {
      listScrollTop.current = kindPanel.current.scrollTop;
    }
    if (item?.cid !== selectedCid) {
      setForcedDetailReload(null);
      setSettledDetailKey(null);
      setDetailErrorState(null);
    }
    setSelected(item);
    setDetailId(item?.cid ?? null);
  };
  useLayoutEffect(() => {
    const container = kindPanel.current;
    if (selectedCid) {
      wasInDetail.current = true;
      if (container) container.scrollTop = 0;
      return;
    }
    if (wasInDetail.current) {
      wasInDetail.current = false;
      if (container) container.scrollTop = listScrollTop.current;
    }
  }, [selectedCid, kindPanel]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetry, setSearchRetry] = useState(0);
  const [searchLoading, setSearchLoading] = useState(false);
  useEffect(() => {
    if (!open || !searchTarget || searchTarget.revision === handledSearch) return;
    setHandledSearch(searchTarget.revision);
    setDetailId(searchTarget.cid);
  }, [open, searchTarget, handledSearch, setHandledSearch, setDetailId]);
  useEffect(() => {
    setSearchError(null);
    setSearchLoading(false);
    if (!activity.enabled || !detailId || selectedCid) return;
    let active = true;
    setSearchLoading(true);
    void client.account.localCollectionItem
      .query({ cid: detailId })
      .then(
        (item) => {
          if (!active) return;
          if (!item) {
            setSearchError('这条收藏已不在当前账号的本地缓存中。');
            return;
          }
          setSelected(item);
        },
        () => {
          if (active) setSearchError('读取收藏失败，请重试。');
        },
      )
      .finally(() => {
        if (active) setSearchLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activity.enabled, detailId, selectedCid, searchRetry]);
  const [exportSelection, setExportSelection] = useState<{ cids?: string[] } | null>(null);
  const collectionSurface = useRef<HTMLDivElement>(null);
  const detailLayerRef = useRef<HTMLDivElement>(null);
  const singleColumn = useMobileWebLayout();
  const closeDetail = () => openDetail(null);
  useMobileBack(
    singleColumn && open && embedded && Boolean(selected),
    closeDetail,
    30,
    () => detailLayerRef.current ?? collectionSurface.current,
  );
  const isForcedDetail = Boolean(selectedCid && forcedDetailReload?.cid === selectedCid);
  const detailRequestKey = selectedCid
    ? `${selectedCid}:${isForcedDetail ? forcedDetailReload!.seq : 0}:${activity.revision}:${networkActivity.enabled ? 1 : 0}`
    : null;
  const shouldFetchDetail = Boolean(
    activity.enabled && selected && (selected.contentStatus !== 'cached' || isForcedDetail),
  );
  const detailPending = Boolean(shouldFetchDetail && detailRequestKey !== settledDetailKey);
  const showDetailSyncing = useDebouncedLoading(detailPending, 120);
  const [detailSync, setDetailSync] = useState<DetailSyncProgress | null>(null);
  const detailGeneration = useRef(0);
  const detailSyncRun = useRef<{ requestId: string; cancelled: boolean } | null>(null);
  const selectedContentStatus = useRef<CollectionItemWire['contentStatus']>(undefined);
  selectedContentStatus.current = selected?.contentStatus;
  useEscapeToClose(() => {
    if (embedded) return;
    if (exportSelection) return;
    if (selected) closeDetail();
    else onClose();
  });

  // Two-stage load, the first time the dialog opens: paint the local
  // collection.db immediately (fast, works offline), then quietly swap in the
  // weiyun collector result once it lands (slow, but authoritative). A network
  // failure / missing p_skey keeps the db rows — 收藏 is never an error state.
  //
  // Reopening or explicitly refreshing reads the latest QQ detail cache. Every
  // state write belongs to this load so a closed/reopened dialog cannot receive
  // the previous network result or clear the new load's progress indicators.
  useEffect(() => {
    if (!open) {
      const run = detailSyncRun.current;
      if (run) {
        run.cancelled = true;
        void client.account.cancelCollectionDetailSync.mutate({ requestId: run.requestId });
      }
      setSelected(null);
      setDetailId(null);
      setForcedDetailReload(null);
      setSettledDetailKey(null);
      setDetailErrorState(null);
      setExportSelection(null);
      return;
    }
    if (!activity.enabled) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const forced = handledReload.current !== reload;
    handledReload.current = reload;
    const readCloud =
      networkActivity.enabled && (forced || !isRecentPageRead(readAt.current.cloudAt));
    const readLocal = forced || !isRecentPageRead(readAt.current.localAt);
    if (!readLocal && !readCloud) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    const hadItems = loadedRef.current;
    syncInFlight.current = true;
    setLoading(readLocal && !hadItems);
    setRefreshing(false);
    setCloudHint(null);
    setError(null);
    (async () => {
      try {
        if (readLocal) {
          try {
            const local = await fetchAllCollections('db', controller.signal, (page) => {
              if (cancelled || hadItems) return;
              setItems(page);
              setLoaded(true);
            });
            if (cancelled) return;
            if (local) {
              readAt.current.localAt = Date.now();
              if (!hadItems || !readAt.current.cloudAt) {
                setItems(local.items);
                setCacheMeta({ incomplete: local.cacheIncomplete, count: local.cachedCount });
              } else {
                dataCache.write('collections', {
                  items: itemsRef.current,
                  ...readAt.current,
                  cacheIncomplete: false,
                  cachedCount: itemsRef.current.length,
                });
              }
            }
            setLoaded(true);
          } catch (e) {
            if (!cancelled) setError(e instanceof Error ? e.message : '加载收藏失败');
          } finally {
            if (!cancelled) setLoading(false);
          }
        }

        if (cancelled || !readCloud) return;
        setRefreshing(true);
        try {
          const fresh = await fetchAllCollections('network', controller.signal);
          if (!cancelled && fresh) {
            readAt.current.cloudAt = Date.now();
            setCloudSynced(true);
            setCloudHint(null);
            setItems(fresh.items);
            setCacheMeta({ incomplete: fresh.cacheIncomplete, count: fresh.cachedCount });
            setLoaded(true);
            setError(null);
          }
        } catch (error) {
          if (!cancelled) {
            if (itemsRef.current.length === 0 && isCloudUnavailableError(error)) {
              setCloudHint(detailErrorText(error));
            } else {
              setError(detailErrorText(error));
            }
          }
        } finally {
          if (!cancelled) setRefreshing(false);
        }
      } finally {
        if (!cancelled) syncInFlight.current = false;
      }
    })();
    return () => {
      cancelled = true;
      syncInFlight.current = false;
      controller.abort();
    };
  }, [
    open,
    reload,
    activity.enabled,
    activity.revision,
    networkActivity.enabled,
    dataCache,
    setDetailId,
  ]);

  // 刚打开收藏时 QQ 在线凭据可能尚未登记完毕；就绪后若当前不在拉取中且仍未同步云端，自动补拉。
  useEffect(() => {
    if (!open || !networkActivity.enabled) return;
    const sub = client.account.onOnlineCredentialsReady?.subscribe(undefined, {
      onData: () => {
        if (!syncInFlight.current && readAt.current.cloudAt === 0) {
          setReload((n) => n + 1);
        }
      },
    });
    return () => sub?.unsubscribe();
  }, [open, networkActivity.enabled]);

  useEffect(() => {
    if (!shouldFetchDetail || !selectedCid || !detailRequestKey) return;
    if (settledDetailKey === detailRequestKey) return;
    let cancelled = false;
    let syncing = false;
    const requestId = collectionRequestId('collection-detail');
    const generation = ++detailGeneration.current;
    const cid = selectedCid;
    const requestKey = detailRequestKey;
    const force = isForcedDetail;
    const forcedSeq = forcedDetailReload?.seq;
    setDetailErrorState((current) => (current?.cid === cid ? null : current));
    void (async () => {
      try {
        const local = (await client.account.collectionDetail.query({
          cid,
        })) as CollectionItemWire | CollectionDetailPatch | null;
        if (cancelled || generation !== detailGeneration.current) return;
        if (local) {
          // Keep the current cloud summary; QQ's local list row may be stale
          // or absent even though a durable detail response is available.
          const detailFields = {
            contentStatus: local.contentStatus,
            fullContent: local.fullContent,
            fullContentFormat: local.fullContentFormat,
          };
          setSelected((current) => {
            const base =
              current?.cid === cid ? current : itemsRef.current.find((item) => item.cid === cid);
            return base ? { ...base, ...detailFields } : current;
          });
          setItems((current) =>
            current.map((item) => (item.cid === cid ? { ...item, ...detailFields } : item)),
          );
        }
        const alreadyCached =
          local?.contentStatus === 'cached' || selectedContentStatus.current === 'cached';
        if ((alreadyCached && !force) || !networkActivity.enabled) return;
        syncing = true;
        const patches = (await client.account.syncCollectionDetails.mutate({
          requestId,
          cids: [cid],
          force,
        })) as CollectionDetailPatch[];
        if (cancelled || generation !== detailGeneration.current) return;
        const patch = patches[0];
        if (!patch) throw new Error('收藏详情响应为空');
        setSelected((current) => {
          const base =
            current?.cid === cid ? current : itemsRef.current.find((item) => item.cid === cid);
          return base ? applyDetailPatch(base, patch) : current;
        });
        setItems((current) => current.map((item) => applyDetailPatch(item, patch)));
        if (force) {
          setForcedDetailReload((current) =>
            current?.cid === cid && current.seq === forcedSeq ? null : current,
          );
        }
      } catch (error) {
        if (!cancelled && generation === detailGeneration.current) {
          setDetailErrorState({ cid, message: detailErrorText(error) });
        }
      } finally {
        syncing = false;
        if (!cancelled && generation === detailGeneration.current) {
          setSettledDetailKey(requestKey);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (syncing)
        void client.account.cancelCollectionDetailSync.mutate({ requestId }).catch(() => {});
    };
  }, [
    shouldFetchDetail,
    selectedCid,
    detailRequestKey,
    settledDetailKey,
    isForcedDetail,
    forcedDetailReload?.seq,
    networkActivity.enabled,
  ]);

  const syncAllDetails = async (): Promise<void> => {
    if (detailSyncRun.current) return;
    const targets = items.filter((item) => item.contentStatus !== 'cached').map((item) => item.cid);
    if (!targets.length) {
      setDetailSync({
        done: items.length,
        total: items.length,
        failed: 0,
        cancelling: false,
        cancelled: false,
        message: null,
      });
      return;
    }
    const run = { requestId: collectionRequestId('collection-sync'), cancelled: false };
    detailSyncRun.current = run;
    setDetailSync({
      done: 0,
      total: targets.length,
      failed: 0,
      cancelling: false,
      cancelled: false,
      message: null,
    });
    let done = 0;
    let failed = 0;
    let failureMessage: string | null = null;
    try {
      for (let offset = 0; offset < targets.length; offset += 20) {
        if (run.cancelled) break;
        const cids = targets.slice(offset, offset + 20);
        try {
          const patches = (await client.account.syncCollectionDetails.mutate({
            requestId: run.requestId,
            cids,
          })) as CollectionDetailPatch[];
          if (run.cancelled) break;
          const byCid = new Map(patches.map((patch) => [patch.cid, patch]));
          setItems((current) =>
            current.map((item) => {
              const patch = byCid.get(item.cid);
              return patch ? applyDetailPatch(item, patch) : item;
            }),
          );
          setSelected((current) => {
            if (!current) return current;
            const patch = byCid.get(current.cid);
            return patch ? applyDetailPatch(current, patch) : current;
          });
        } catch (error) {
          const cloud = readCollectionCloudError(error);
          const message = detailErrorText(error);
          failureMessage = message;
          if (run.cancelled || isAbortError(error)) break;
          if (cloud?.cloudUnavailable) {
            failed += targets.length - done;
            done = targets.length;
            setDetailSync({
              done,
              total: targets.length,
              failed,
              cancelling: false,
              cancelled: false,
              message: failureMessage,
            });
            break;
          }
          failed += cids.length;
        }
        done += cids.length;
        setDetailSync({
          done,
          total: targets.length,
          failed,
          cancelling: false,
          cancelled: false,
          message: failureMessage,
        });
        // Let the progress paint and give the stop button a chance to cancel
        // before the next bounded request starts.
        if (!run.cancelled && done < targets.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
      }
    } finally {
      if (detailSyncRun.current === run) detailSyncRun.current = null;
      setDetailSync((current) =>
        current
          ? {
              ...current,
              done: Math.max(current.done, done),
              failed,
              cancelling: false,
              cancelled: run.cancelled,
              message: failureMessage,
            }
          : null,
      );
    }
  };

  const cancelDetailSync = (): void => {
    const run = detailSyncRun.current;
    if (!run) return;
    run.cancelled = true;
    setDetailSync((current) =>
      current ? { ...current, cancelling: true, cancelled: true, message: null } : current,
    );
    void client.account.cancelCollectionDetailSync.mutate({ requestId: run.requestId });
  };

  const detailSyncRunning = Boolean(detailSyncRun.current);
  const detailSyncSucceeded = Boolean(
    !detailSyncRunning &&
      detailSync &&
      !detailSync.cancelled &&
      !detailSync.failed &&
      !detailSync.message,
  );
  useEffect(() => {
    if (!detailSyncSucceeded) return;
    const timer = window.setTimeout(() => setDetailSync(null), 2800);
    return () => window.clearTimeout(timer);
  }, [detailSyncSucceeded, detailSync]);

  const uncachedCount = useMemo(
    () => items.reduce((total, item) => total + (item.contentStatus === 'cached' ? 0 : 1), 0),
    [items],
  );

  const detailSyncNotice = useMemo(() => {
    if (!detailSync || detailSyncRunning || detailSyncSucceeded) return null;
    if (detailSync.cancelled) return '已停止同步收藏详情';
    if (detailSync.message) return detailSync.message;
    if (detailSync.failed) {
      return `已同步 ${detailSync.done - detailSync.failed}/${detailSync.total} 条详情，其余暂时无法读取`;
    }
    return null;
  }, [detailSync, detailSyncRunning, detailSyncSucceeded]);

  // Search-filtered set (kind ignored) — drives the per-kind chip counts.
  const bySearch = useMemo(() => {
    return filterByName(
      items,
      query,
      (it) => [
        it.authorName,
        it.groupName,
        it.link?.title,
        it.link?.publisher,
        it.richMedia?.title,
        it.richMedia?.subTitle,
        it.video?.title,
        it.video?.fileName,
        it.file?.name,
        it.location?.name,
      ],
      (it, needle) => searchCorpus(it).includes(needle),
    );
  }, [items, query]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: bySearch.length };
    for (const it of bySearch) c[it.kind] = (c[it.kind] ?? 0) + 1;
    return c;
  }, [bySearch]);

  const filtered = useMemo(
    () => (kind === 'all' ? bySearch : bySearch.filter((it) => it.kind === kind)),
    [bySearch, kind],
  );
  const allFilteredSelected =
    filtered.length > 0 && filtered.every((item) => multiSelect.selectedIds.has(item.cid));
  const toggleSelectFiltered = () => {
    multiSelect.setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const item of filtered) {
        if (allFilteredSelected) next.delete(item.cid);
        else next.add(item.cid);
      }
      return next;
    });
  };
  const invertFilteredSelection = () => {
    multiSelect.setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const item of filtered) {
        if (next.has(item.cid)) next.delete(item.cid);
        else next.add(item.cid);
      }
      return next;
    });
  };
  const exportSelectedCollections = () => {
    const ids = [...multiSelect.selectedIds];
    if (!ids.length) return;
    if (embedded && requestExport) {
      requestExport({
        owner: { kind: 'collections', container: 'all' },
        scope: { type: 'items', ids },
      });
      return;
    }
    setExportSelection({ cids: ids });
  };

  useEffect(() => {
    if (previousFilter.current.query === query && previousFilter.current.kind === kind) return;
    previousFilter.current = { query, kind };
    setPage(0);
  }, [query, kind, setPage]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const selection = useMultiSelection({
    ids: filtered.map((item) => item.cid),
    selected: multiSelect.selectedIds,
    onChange: multiSelect.setSelectedIds,
    anchorRef: multiSelect.anchorRef,
    enabled: multiSelect.selectionMode,
    onStart: () => multiSelect.setSelectionMode(true),
    onExit: () => multiSelect.setSelectionMode(false),
  });
  useEffect(() => {
    if (!selection.focusRequest) return;
    const index = filtered.findIndex((item) => item.cid === selection.focusRequest!.id);
    if (index >= 0) setPage(Math.floor(index / PAGE_SIZE));
  }, [selection.focusRequest, filtered, setPage]);

  if (!open) return null;

  const stackedDetail = singleColumn && embedded;
  const detailHeader = selected ? (
    <header className="weq-collection-head">
      <div className="weq-collection-title-row">
        <button
          type="button"
          className="weq-collection-icon-btn"
          onClick={() => {
            if (!mobileBack()) closeDetail();
          }}
          title="返回收藏"
          aria-label="返回收藏"
        >
          <ChevronLeft size={18} aria-hidden />
        </button>
        <CollectionHeaderIcon size={20} strokeWidth={1.9} aria-hidden />
        <h2>收藏详情</h2>
      </div>
      <div
        key="detail"
        ref={observeCompactToolbar}
        className="weq-collection-actions"
        data-toolbar-group=""
      >
        {showDetailSyncing ? (
          <span
            className="weq-collection-sync-done weq-collection-syncing"
            role="status"
            title="正在同步收藏详情"
          >
            <Loader2 size={13} className="weq-spin" aria-hidden />
            同步详情中
          </span>
        ) : null}
        {detailError ? (
          <button
            type="button"
            className="weq-collection-icon-btn"
            title="重试读取详情"
            aria-label="重试读取详情"
            disabled={detailPending}
            onClick={() => {
              setForcedDetailReload((current) => ({
                cid: selected.cid,
                seq: (current?.seq ?? 0) + 1,
              }));
            }}
          >
            <RefreshCw size={16} aria-hidden />
          </button>
        ) : null}
      </div>
    </header>
  ) : null;

  const detailSection = selected ? (
    <section className="weq-col-detail">
      <div className="weq-col-detail-meta">
        <ProfileAvatar
          className="weq-identity-link"
          target={{ identity: selected.authorUin, name: selected.authorName }}
        >
          <QqAvatar uin={selected.authorUin || undefined} size={30} />
          <span>{selected.authorName || '未知'}</span>
        </ProfileAvatar>
        {selected.groupName ? <span>{selected.groupName}</span> : null}
        <TimeLabel value={selected.collectTime} precision="millisecond" />
      </div>
      {selected.fullContentFormat === 'text' || selected.fullContentFormat === 'html' ? (
        <>
          <CollectionContent
            content={selected.fullContent}
            format={selected.fullContentFormat}
            pics={selected.richMedia?.pics ?? selected.gallery?.pics ?? selected.link?.pics}
          />
          {detailError ? (
            <p className="weq-col-detail-unavailable" role="status">
              {detailError}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <CardBody it={selected} detail />
          {detailError ? (
            <p className="weq-col-detail-unavailable" role="status">
              {detailError}
            </p>
          ) : !detailPending ? (
            <p className="weq-col-detail-unavailable">
              {selected.fullContentFormat === 'binary'
                ? '详情已同步，当前类型暂不支持直接预览。'
                : selected.contentStatus === 'cached'
                  ? '详情已同步，当前没有额外正文。'
                  : '未能获取完整内容。'}
            </p>
          ) : null}
        </>
      )}
      <CollectionAttachments
        cid={selected.cid}
        contentRevision={`${selected.contentStatus ?? ''}:${selected.fullContentFormat ?? ''}:${selected.fullContent.length}:${settledDetailKey ?? ''}`}
        archiveTitle={
          selected.richMedia?.title ||
          selected.link?.title ||
          selected.video?.title ||
          selected.file?.name ||
          '收藏附件'
        }
        networkEnabled={networkActivity.enabled}
        detailPending={detailPending}
        detailError={detailError}
        onRetryDetail={() =>
          setForcedDetailReload((current) => ({
            cid: selected.cid,
            seq: (current?.seq ?? 0) + 1,
          }))
        }
      />
    </section>
  ) : null;

  const listActive = stackedDetail || !selected;

  return (
    <div
      ref={collectionSurface}
      className={embedded ? 'weq-content-collection' : 'weq-collection-layer'}
      role="presentation"
      onMouseDown={embedded ? undefined : closeFromScrim(onClose)}
    >
      <div
        className={`weq-collection-dialog${stackedDetail ? ' weq-mobile-layer-stack' : ''}`}
        role={embedded ? 'region' : 'dialog'}
        aria-modal={embedded ? undefined : true}
        aria-labelledby="weq-collection-title"
        {...selection.rootProps}
      >
        <div
          className={
            stackedDetail
              ? 'weq-mobile-layer-base weq-collection-list-layer'
              : 'weq-collection-list-layer'
          }
          inert={stackedDetail && selected ? true : undefined}
          aria-hidden={stackedDetail && selected ? true : undefined}
        >
          {searchLoading || searchError ? (
            <div className="weq-col-search-status" role="status">
              <span>{searchLoading ? '正在定位收藏…' : searchError}</span>
              {searchError ? (
                <button
                  type="button"
                  title="重试定位收藏"
                  aria-label="重试定位收藏"
                  onClick={() => setSearchRetry((value) => value + 1)}
                >
                  <RefreshCw size={14} />
                </button>
              ) : null}
            </div>
          ) : null}
          {!embedded ? (
            <button className="weq-collection-close" onClick={onClose} title="关闭" type="button">
              <X size={18} strokeWidth={2} />
            </button>
          ) : null}
          <header className="weq-collection-head">
            <div className="weq-collection-title-row">
              {!stackedDetail && selected ? (
                <button
                  type="button"
                  className="weq-collection-icon-btn"
                  onClick={closeDetail}
                  title="返回收藏"
                  aria-label="返回收藏"
                >
                  <ChevronLeft size={18} aria-hidden />
                </button>
              ) : null}
              <CollectionHeaderIcon size={20} strokeWidth={1.9} aria-hidden />
              <h2 id="weq-collection-title">
                {!stackedDetail && selected ? '收藏详情' : APP_NAVIGATION.collections.label}
              </h2>
            </div>
            {listActive ? (
              <div className="weq-collection-search">
                <Search size={15} strokeWidth={1.8} aria-hidden />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="搜索收藏"
                  placeholder="搜索标题 / 内容 / 来源…"
                  spellCheck={false}
                />
                {query ? (
                  <button
                    type="button"
                    className="weq-collection-search-clear"
                    title="清空搜索"
                    aria-label="清空搜索"
                    onClick={() => setQuery('')}
                  >
                    <X size={13} strokeWidth={2} aria-hidden />
                  </button>
                ) : null}
              </div>
            ) : null}
            <div
              key={!stackedDetail && selected ? 'detail' : 'list'}
              ref={observeCompactToolbar}
              className="weq-collection-actions"
              data-toolbar-group=""
            >
              {!stackedDetail && selected ? (
                <>
                  {showDetailSyncing ? (
                    <span
                      className="weq-collection-sync-done weq-collection-syncing"
                      role="status"
                      title="正在同步收藏详情"
                    >
                      <Loader2 size={13} className="weq-spin" aria-hidden />
                      同步详情中
                    </span>
                  ) : null}
                  {detailError ? (
                    <button
                      type="button"
                      className="weq-collection-icon-btn"
                      title="重试读取详情"
                      aria-label="重试读取详情"
                      disabled={detailPending}
                      onClick={() => {
                        setForcedDetailReload((current) => ({
                          cid: selected.cid,
                          seq: (current?.seq ?? 0) + 1,
                        }));
                      }}
                    >
                      <RefreshCw size={16} aria-hidden />
                    </button>
                  ) : null}
                  {!embedded ? (
                    <button
                      type="button"
                      className="weq-collection-icon-btn"
                      title="导出当前收藏"
                      aria-label="导出当前收藏"
                      disabled={loading}
                      onClick={() => setExportSelection({ cids: [selected.cid] })}
                    >
                      <Download size={16} aria-hidden />
                    </button>
                  ) : null}
                </>
              ) : (
                <>
                  {detailSyncRunning && detailSync ? (
                    <button
                      title={detailSync.cancelling ? '正在取消同步' : '停止同步详情'}
                      aria-label={detailSync.cancelling ? '正在取消同步' : '停止同步详情'}
                      type="button"
                      className="weq-collection-action-btn is-syncing"
                      onClick={cancelDetailSync}
                      disabled={detailSync.cancelling}
                    >
                      <Loader2 size={14} className="weq-spin" aria-hidden />
                      <NumericText>{`${detailSync.done}/${detailSync.total}`}</NumericText>
                      <ToolbarLabel>{detailSync.cancelling ? '正在取消' : '停止'}</ToolbarLabel>
                    </button>
                  ) : detailSyncSucceeded ? (
                    <span className="weq-collection-sync-done" role="status">
                      <Check size={14} aria-hidden />
                      详情已同步
                    </span>
                  ) : loaded && uncachedCount > 0 ? (
                    <button
                      title={`同步 ${uncachedCount} 条未缓存详情`}
                      aria-label="同步详情"
                      type="button"
                      className="weq-collection-action-btn"
                      onClick={() => void syncAllDetails()}
                      disabled={loading || refreshing}
                    >
                      <CloudDownload size={15} aria-hidden />
                      <ToolbarLabel>同步详情</ToolbarLabel>
                      <span className="weq-collection-action-count">
                        <span className="weq-number weq-number-inherit">{uncachedCount}</span>
                      </span>
                    </button>
                  ) : null}
                  {!detailSyncRunning ? (
                    <button
                      type="button"
                      className="weq-collection-icon-btn"
                      title={refreshing ? '正在同步最新收藏' : error ? '重试读取收藏' : '刷新收藏'}
                      aria-label={error ? '重试读取收藏' : '刷新收藏'}
                      aria-busy={refreshing}
                      disabled={loading || refreshing || !activity.enabled}
                      onClick={() => {
                        setDetailSync(null);
                        setReload((n) => n + 1);
                      }}
                    >
                      <span className={refreshing ? 'weq-spin' : undefined}>
                        <RefreshCw size={16} aria-hidden />
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`weq-collection-icon-btn${multiSelect.selectionMode ? ' is-active' : ''}`}
                    title={multiSelect.selectionMode ? '退出多选' : '多选收藏'}
                    aria-label={multiSelect.selectionMode ? '退出多选' : '多选收藏'}
                    aria-pressed={multiSelect.selectionMode}
                    onClick={() => multiSelect.setSelectionMode(!multiSelect.selectionMode)}
                  >
                    <ListChecks size={16} aria-hidden />
                  </button>
                  {!embedded ? (
                    <button
                      type="button"
                      className="weq-collection-icon-btn"
                      title="导出收藏"
                      aria-label="导出收藏"
                      disabled={loading || (Boolean(query || kind !== 'all') && !filtered.length)}
                      onClick={() =>
                        setExportSelection(
                          query || kind !== 'all' ? { cids: filtered.map((item) => item.cid) } : {},
                        )
                      }
                    >
                      <Download size={16} aria-hidden />
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </header>
          {listActive && error && items.length > 0 ? (
            <p role="alert" className="weq-col-detail-unavailable weq-collection-banner">
              {error}
            </p>
          ) : null}
          {listActive && !cloudSynced && cacheMeta.incomplete && items.length > 0 ? (
            <p role="status" className="weq-collection-banner">
              <NumericText>{`已显示本地缓存的前 ${cacheMeta.count || items.length} 条，联网后可加载更多`}</NumericText>
            </p>
          ) : null}
          {listActive && detailSyncNotice ? (
            <div role="status" className="weq-collection-banner">
              <span>{detailSyncNotice}</span>
              <button
                type="button"
                className="weq-collection-banner-close"
                title="关闭提示"
                aria-label="关闭提示"
                onClick={() => setDetailSync(null)}
              >
                <X size={13} aria-hidden />
              </button>
            </div>
          ) : null}
          {listActive ? (
            multiSelect.selectionMode ? (
              <div
                className="weq-collection-filters is-selecting"
                role="region"
                aria-label="收藏多选操作"
              >
                <span className="weq-collection-selection-info" aria-live="polite">
                  <ListChecks size={15} aria-hidden />
                  <span>
                    已选{' '}
                    <span className="weq-number weq-number-inherit">
                      {multiSelect.selectedIds.size}
                    </span>{' '}
                    条收藏
                  </span>
                </span>
                <div className="weq-collection-selection-actions">
                  <button
                    type="button"
                    className="weq-collection-chip"
                    title={allFilteredSelected ? '取消全选筛选结果' : '全选筛选结果'}
                    disabled={!filtered.length}
                    onClick={toggleSelectFiltered}
                  >
                    <CheckCheck size={14} aria-hidden />
                    <span>{allFilteredSelected ? '取消全选' : '全选筛选结果'}</span>
                  </button>
                  <button
                    type="button"
                    className="weq-collection-chip"
                    title="反选筛选结果"
                    disabled={!filtered.length}
                    onClick={invertFilteredSelection}
                  >
                    <FlipHorizontal2 size={14} aria-hidden />
                    <span>反选</span>
                  </button>
                  {!embedded || requestExport ? (
                    <button
                      type="button"
                      className="weq-collection-chip"
                      title="导出所选收藏"
                      disabled={multiSelect.selectedIds.size === 0}
                      onClick={exportSelectedCollections}
                    >
                      <Download size={14} aria-hidden />
                      <span>导出</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="weq-collection-chip"
                    title="退出多选"
                    onClick={() => multiSelect.setSelectionMode(false)}
                  >
                    <X size={14} aria-hidden />
                    <span>完成</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="weq-collection-filters" role="tablist" aria-label="收藏类型">
                {KIND_FILTERS.filter((k) => k.id === 'all' || (counts[k.id] ?? 0) > 0).map((k) => (
                  <button
                    key={k.id}
                    type="button"
                    role="tab"
                    aria-selected={kind === k.id}
                    className={`weq-collection-chip${kind === k.id ? ' is-active' : ''}`}
                    onClick={() => {
                      rememberKindScroll();
                      setKind(k.id);
                    }}
                  >
                    {k.label}
                    <span className="weq-collection-chip-n">
                      <span className="weq-number weq-number-inherit">{counts[k.id] ?? 0}</span>
                    </span>
                  </button>
                ))}
              </div>
            )
          ) : null}
          {exportSelection ? (
            <CollectionExportDialog
              cids={exportSelection.cids}
              onClose={() => setExportSelection(null)}
            />
          ) : null}
          <div ref={kindPanel} className="weq-collection-body">
            {!stackedDetail && selected ? (
              detailSection
            ) : !loaded && (loading || (!error && open && activity.enabled)) ? (
              <div className="weq-collection-state">
                <Loader2 size={22} className="weq-spin" />
                <span>正在加载收藏…</span>
              </div>
            ) : error && items.length === 0 ? (
              <div className="weq-collection-state is-error">
                <EmptyState icon={<CircleAlert />} title="收藏读取失败" body={error} />
                <button
                  type="button"
                  className="weq-set-btn"
                  disabled={loading}
                  onClick={() => setReload((value) => value + 1)}
                >
                  <RefreshCw size={14} aria-hidden />
                  重试
                </button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="weq-collection-state">
                {items.length === 0 ? (
                  <>
                    <EmptyState
                      icon={refreshing ? <RefreshCw className="weq-spin" /> : <Bookmark />}
                      title={
                        refreshing
                          ? '正在同步收藏…'
                          : !cloudSynced
                            ? '尚未同步云端收藏'
                            : '还没有收藏'
                      }
                      body={
                        refreshing
                          ? '正在从 QQ 读取收藏内容，完成后会显示在这里。'
                          : !cloudSynced
                            ? (cloudHint ??
                              '本地暂无收藏缓存。启用 QQ 在线能力后会自动同步云端收藏，也可以点击下方手动刷新。')
                            : '在聊天里把想留的消息收藏起来，之后可以在这里统一查看。'
                      }
                    />
                    {!refreshing ? (
                      !cloudSynced ? (
                        <button
                          type="button"
                          className="weq-set-btn"
                          disabled={!activity.enabled || !networkActivity.enabled}
                          onClick={() => setReload((value) => value + 1)}
                        >
                          <RefreshCw size={14} aria-hidden />
                          刷新收藏
                        </button>
                      ) : (
                        <button type="button" className="weq-set-btn" onClick={onClose}>
                          去聊天里看看
                        </button>
                      )
                    ) : null}
                  </>
                ) : (
                  <>
                    <EmptyState
                      icon={<SearchX />}
                      title="没有匹配的收藏"
                      body="换个关键词或收藏类型再试试。"
                    />
                    <button
                      type="button"
                      className="weq-set-btn"
                      onClick={() => {
                        setQuery('');
                        setKind('all');
                      }}
                    >
                      清空筛选
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="weq-collection-grid">
                {pageItems.map((it) => (
                  <CollectionCard
                    key={it.cid}
                    it={it}
                    onOpen={openDetail}
                    selected={multiSelect.selectedIds.has(it.cid)}
                    selecting={multiSelect.selectionMode}
                    selectionProps={selection.itemProps(it.cid)}
                  />
                ))}
              </div>
            )}
          </div>
          {listActive && loaded && filtered.length > 0 ? (
            <footer className="weq-collection-pager">
              <button
                type="button"
                className="weq-collection-page-btn"
                disabled={safePage <= 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                <ChevronLeft size={16} strokeWidth={2} />
                上一页
              </button>
              <span className="weq-collection-page-info">
                第 <span className="weq-number weq-number-inherit">{safePage + 1}</span> /{' '}
                <span className="weq-number weq-number-inherit">{pageCount}</span> 页
              </span>
              <button
                type="button"
                className="weq-collection-page-btn"
                disabled={safePage >= pageCount - 1}
                onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              >
                下一页
                <ChevronRight size={16} strokeWidth={2} />
              </button>
            </footer>
          ) : null}
        </div>
        {stackedDetail && selected ? (
          <div ref={detailLayerRef} className="weq-mobile-layer-detail weq-collection-detail-layer">
            {detailHeader}
            <div className="weq-collection-body">{detailSection}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
