/**
 * 商城表情包在「消息页展开卡片」与「个性装扮 → 商城表情」共用的操作：
 *   - 点击标题查看商品详细信息（getBatchItemList）
 *   - 添加到账号表情面板（uniSet + bq_add）
 */

import { useEffect, useState, type ReactElement } from 'react';
import { Check, Info, Loader2, Plus, RefreshCw, Store } from 'lucide-react';
import type { MarketPackFeeType } from '@weq/service';
import { EditorDialog } from './EditorDialog';
import { ShimmerImage } from './ShimmerImage';
import { useAddEmojiMallPack } from '../hooks/useAddEmojiMallPack';
import { mediaUrl } from '../lib/resourceUrl';
import { trpc } from '../trpc/client';
import '../styles/market-account.css';

const FEE_META: Record<MarketPackFeeType, { label: string; tone: string }> = {
  free: { label: '免费', tone: 'free' },
  paid: { label: '付费', tone: 'paid' },
  vip: { label: 'VIP', tone: 'vip' },
  svip: { label: 'SVIP', tone: 'svip' },
  unknown: { label: '未知', tone: 'unknown' },
};

/** 表情商城 `feeType` 与服务端 `feetype` 同一枚举（2 付费 / 4 VIP / 5 SVIP，其余按免费）。 */
function feeTypeOf(raw: number): MarketPackFeeType {
  switch (raw) {
    case 2:
      return 'paid';
    case 4:
      return 'vip';
    case 5:
      return 'svip';
    default:
      return 'free';
  }
}

/** 添加到账号表情面板的按钮（共享 pending / 已添加状态）。 */
export function MarketPackAddButton({
  packId,
  name,
  className = '',
}: {
  packId: string;
  name: string;
  className?: string;
}): ReactElement {
  const { add, isPending, isAdded } = useAddEmojiMallPack();
  const pending = isPending(packId);
  const added = isAdded(packId);
  const label = added ? '已添加' : pending ? '添加中…' : '添加到账号';
  return (
    <button
      type="button"
      className={`weq-mpack-add${added ? ' is-added' : ''}${pending ? ' is-busy' : ''}${className ? ` ${className}` : ''}`}
      disabled={pending || added}
      title={added ? '已添加到账号表情面板' : '添加到账号表情面板'}
      aria-label={added ? `${name} 已添加到账号` : `添加 ${name} 到账号`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void add({ id: packId, name });
      }}
    >
      {pending ? (
        <Loader2 size={14} className="weq-spin" aria-hidden />
      ) : added ? (
        <Check size={14} strokeWidth={2.5} aria-hidden />
      ) : (
        <Plus size={14} strokeWidth={2.2} aria-hidden />
      )}
      <span>{label}</span>
    </button>
  );
}

/** 可点击的表情包标题：点击弹出商品详细信息。 */
export function MarketPackTitleButton({
  packId,
  name,
  summary,
  coverHash,
  className = '',
}: {
  packId: string;
  name: string;
  summary?: string;
  coverHash?: string;
  className?: string;
}): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`weq-mface-lb-title weq-mpack-title-btn${className ? ` ${className}` : ''}`}
        title="查看商品信息"
        aria-haspopup="dialog"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <span className="weq-mpack-title-text">{name}</span>
        <Info size={13} aria-hidden />
      </button>
      {open ? (
        <MarketPackInfoDialog
          packId={packId}
          name={name}
          summary={summary}
          coverHash={coverHash}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/** 商品图走现有 mface 媒体通道，避免受渲染进程 CSP 对外域图片的限制。 */
function MarketPackCover({ packId, hash }: { packId: string; hash: string }): ReactElement {
  const [encrypted, setEncrypted] = useState(false);
  const [broken, setBroken] = useState(false);
  const src = mediaUrl('mface', {
    pack: packId,
    hash,
    intent: 'interactive',
    ...(encrypted ? { enc: 'tea' } : {}),
  });
  useEffect(() => {
    setEncrypted(false);
    setBroken(false);
  }, [packId, hash]);
  useEffect(() => setBroken(false), [src]);
  if (broken) {
    return (
      <span className="weq-mpack-info-cover-fallback" aria-hidden>
        <Store size={28} strokeWidth={1.4} />
      </span>
    );
  }
  return (
    <ShimmerImage
      src={src}
      alt=""
      draggable={false}
      onError={() => (encrypted ? setBroken(true) : setEncrypted(true))}
    />
  );
}

function MarketPackInfoDialog({
  packId,
  name,
  summary,
  coverHash,
  onClose,
}: {
  packId: string;
  name: string;
  summary?: string;
  coverHash?: string;
  onClose: () => void;
}): ReactElement {
  const query = trpc.account.marketEmoji.getMallItem.useQuery(
    { packId },
    { retry: false, staleTime: 60_000, refetchOnWindowFocus: false },
  );
  const item = query.data ?? undefined;
  const fee = FEE_META[feeTypeOf(item?.feeType ?? 0)];
  const source =
    [
      ...new Set(
        [item?.mallName, item?.productName].filter((part): part is string => Boolean(part)),
      ),
    ].join(' / ') || 'QQ 表情商城';
  const priceText = item ? (item.price > 0 ? String(item.price) : '免费') : '';
  const validText = item && item.validDay > 0 ? `${item.validDay} 天` : '长期有效';

  return (
    <EditorDialog
      title="商品信息"
      width={430}
      onClose={onClose}
      className="weq-mpack-info-dialog"
      bodyClassName="weq-mpack-info-dialog-body"
    >
      <div className="weq-mpack-info">
        {query.isLoading ? (
          <div className="weq-mpack-info-state" role="status">
            <Loader2 size={20} className="weq-spin" aria-hidden />
            <span>正在读取商品信息…</span>
          </div>
        ) : query.error ? (
          <div className="weq-mpack-info-state is-error" role="alert">
            <RefreshCw size={20} strokeWidth={1.6} aria-hidden />
            <strong>读取商品信息失败</strong>
            <span>{query.error.message}</span>
            <button
              type="button"
              className="weq-mpack-info-retry"
              onClick={() => void query.refetch()}
            >
              <RefreshCw size={13} aria-hidden />
              重试
            </button>
          </div>
        ) : !item ? (
          <div className="weq-mpack-info-state">
            <Store size={22} strokeWidth={1.5} aria-hidden />
            <strong>未找到商品信息</strong>
            <span>该表情包可能已下架或暂不可用</span>
          </div>
        ) : (
          <>
            <div className="weq-mpack-info-hero">
              <div className="weq-mpack-info-cover">
                {coverHash ? (
                  <MarketPackCover packId={packId} hash={coverHash} />
                ) : (
                  <span className="weq-mpack-info-cover-fallback" aria-hidden>
                    <Store size={28} strokeWidth={1.4} />
                  </span>
                )}
              </div>
              <div className="weq-mpack-info-summary">
                <div className="weq-mpack-info-titleline">
                  <strong>{item.name || name}</strong>
                  <em className={`weq-emb-fee is-${fee.tone}`}>{fee.label}</em>
                </div>
                {summary ? <p className="weq-mpack-info-desc">{summary}</p> : null}
                <span className="weq-mpack-info-id">
                  表情包 ID <span className="weq-number weq-number-inherit">{item.itemId}</span>
                </span>
              </div>
            </div>

            <dl className="weq-mpack-info-facts">
              <div>
                <dt>来源</dt>
                <dd title={source}>{source}</dd>
              </div>
              <div>
                <dt>价格</dt>
                <dd>{priceText}</dd>
              </div>
              <div>
                <dt>状态</dt>
                <dd className={item.isOnShelf ? undefined : 'is-off'}>
                  {item.isOnShelf ? '在售' : '已下架'}
                </dd>
              </div>
              <div>
                <dt>有效期</dt>
                <dd>{validText}</dd>
              </div>
            </dl>

            <div className="weq-mpack-info-actions">
              <MarketPackAddButton packId={packId} name={item.name || name} className="is-wide" />
            </div>
          </>
        )}
      </div>
    </EditorDialog>
  );
}
