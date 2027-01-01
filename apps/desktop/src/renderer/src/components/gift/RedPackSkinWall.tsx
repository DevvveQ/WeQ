import { NumericText } from '../NumericText';
import { dateFormatter } from '@weq/time';
/**
 * 红包封面展柜 —— 个性装扮里的「红包封面」一栏。
 *
 * 数据**只来自仓库里的 `resources/redpack/skins.json`**：不联网、不要求 QQ 在线、
 * 不经账号会话（路由 `account.redpack.catalog` 纯读内存索引）。所以这是与「聊天背景」
 * 同等的一栏本地内容。
 *
 * 图片仍由主进程代取并落盘（`weq-media://redbag?id=…&v=…`，只认本地目录里记的 URL），
 * 渲染进程不直连 CDN。
 *
 * 布局沿用礼物墙那套观感：头部工具栏 + 卡片网格 + 骨架 / 空态。封面是 2:3 的竖图，
 * 所以卡片固定宽高比 + contain，点开在查看器里放大同一张图。
 */

import { useMemo, useState, type ReactElement } from 'react';
import { Check, Loader2, Plus, UserRound, RefreshCw } from 'lucide-react';
import { DRESS_KIND_ICONS } from '../../lib/featureIcons.shared';
import { trpc } from '../../trpc/client';
import { filterByName } from '../../lib/nameSearch';
import { sortRedPackSkinsNewestFirst } from '../../lib/redPackSkin';
import { redPackSkinUrl } from '../../lib/resourceUrl';
import { useAddRedPackSkin } from '../../hooks/useAddRedPackSkin';
import { ShimmerImage } from '../ShimmerImage';
import { DressSearchForm } from '../DressSearchForm';
import { openMediaPreview } from '../mediaPreviewStore.shared';
import { usePageState } from '../PageSnapshots.shared';
import { PageScrollSnapshot } from '../PageScrollSnapshot';
import { pageValue } from '../../lib/pageSnapshots';
import '../../styles/redpack-wall.css';

type Variant = 'preview' | 'popup' | 'background' | 'image';
type WallScope = 'all' | 'owned';

interface SkinCard {
  id: number;
  name: string;
  variants: Variant[];
  jumpText: string;
  jumpUrl: string;
  validity?: string;
  expiresAt?: number;
  active?: number;
}

const SKELETON_KEYS = Array.from({ length: 12 }, (_, index) => `redpack-skel-${index}`);

/** 卡片优先用的图字段顺序：封面 → 原始竖版 → 弹层。 */
const PRIMARY_ORDER: Variant[] = ['preview', 'image', 'popup', 'background'];

function primaryVariant(skin: SkinCard): Variant | null {
  return PRIMARY_ORDER.find((variant) => skin.variants.includes(variant)) ?? null;
}

export function RedPackSkinWall(): ReactElement {
  const [draft, setDraft] = usePageState('redpack:draft', '', pageValue.string);
  const [keyword, setKeyword] = usePageState('redpack:keyword', '', pageValue.string);
  const [scope, setScope] = useState<WallScope>('all');
  const listScope = `redpack:list:${scope}:${keyword}`;

  const query = trpc.account.redpack.catalog.useQuery(
    { keyword },
    { staleTime: 5 * 60_000, retry: false, enabled: scope === 'all' },
  );
  const ownedQuery = trpc.account.redpack.owned.useQuery(undefined, {
    staleTime: 30_000,
    retry: false,
    enabled: scope === 'owned',
  });
  const { add, pendingIds, addedIds } = useAddRedPackSkin();

  const catalogSkins = useMemo(
    () => sortRedPackSkinsNewestFirst((query.data?.skins ?? []) as SkinCard[]),
    [query.data?.skins],
  );
  const ownedSkins = useMemo(
    () => sortRedPackSkinsNewestFirst((ownedQuery.data?.skins ?? []) as SkinCard[]),
    [ownedQuery.data?.skins],
  );
  const skins = useMemo(
    () =>
      sortRedPackSkinsNewestFirst(
        scope === 'owned' ? filterByName(ownedSkins, keyword, (skin) => [skin.name]) : catalogSkins,
      ),
    [scope, ownedSkins, catalogSkins, keyword],
  );
  const total = scope === 'owned' ? ownedSkins.length : (query.data?.total ?? 0);
  const generatedAt = query.data?.generatedAt ?? 0;
  const activeQuery = scope === 'owned' ? ownedQuery : query;
  const activeError = activeQuery.error;

  function open(skin: SkinCard, src: string, ownerDocument: Document) {
    openMediaPreview({
      ownerDocument,
      items: [
        {
          key: src,
          kind: 'image',
          src,
          title: `${skin.name} 红包封面`,
        },
      ],
    });
  }

  const updated = useMemo(() => {
    if (!generatedAt) return '';
    try {
      return dateFormatter.format(new Date(generatedAt * 1000));
    } catch {
      return '';
    }
  }, [generatedAt]);

  return (
    <>
      <div className="weq-dress-toolbar">
        <span className="weq-redpack-wall-count" role="status">
          {keyword ? (
            <NumericText>{`命中 ${skins.length} / ${total}`}</NumericText>
          ) : scope === 'owned' ? (
            <NumericText>{`已拥有 ${total} 只`}</NumericText>
          ) : (
            <NumericText>{`共 ${total} 只`}</NumericText>
          )}
          {updated && scope === 'all' ? <em>，目录更新于 {updated}</em> : null}
        </span>
        <div className="weq-dress-toolbar-controls">
          <button
            type="button"
            className={`weq-dress-chip weq-redpack-wall-scope${scope === 'owned' ? ' is-active' : ''}`}
            aria-pressed={scope === 'owned'}
            title={scope === 'owned' ? '返回全部红包封面' : '只看我拥有的红包封面'}
            onClick={() => setScope((current) => (current === 'owned' ? 'all' : 'owned'))}
          >
            <UserRound size={13} strokeWidth={2.1} aria-hidden />
            我的封面
          </button>
          <DressSearchForm
            label="搜索红包封面"
            value={draft}
            onChange={setDraft}
            onSearch={setKeyword}
            maxLength={64}
          />
        </div>
      </div>

      <PageScrollSnapshot key={listScope} snapshotKey={listScope} className="weq-dress-body">
        {activeQuery.isInitialLoading ? (
          <div className="weq-redpack-wall-grid weq-redpack-wall-skeleton" aria-hidden>
            {SKELETON_KEYS.map((key) => (
              <div className="weq-redpack-wall-skel" key={key} />
            ))}
          </div>
        ) : activeError ? (
          <div className="weq-redpack-wall-state">
            {scope === 'owned' ? (
              <UserRound size={26} strokeWidth={1.6} />
            ) : (
              <DRESS_KIND_ICONS.redpack size={26} strokeWidth={1.6} />
            )}
            <p>{scope === 'owned' ? '我的红包封面读不出来' : '红包封面目录读不出来'}</p>
            <span>{activeError instanceof Error ? activeError.message : String(activeError)}</span>
            <button
              type="button"
              onClick={() => void activeQuery.refetch()}
              className="weq-retry-button"
            >
              <RefreshCw size={14} aria-hidden />
              重试
            </button>
          </div>
        ) : skins.length === 0 ? (
          <div className="weq-redpack-wall-state">
            {scope === 'owned' ? (
              <UserRound size={26} strokeWidth={1.6} />
            ) : (
              <DRESS_KIND_ICONS.redpack size={26} strokeWidth={1.6} />
            )}
            <p>
              {scope === 'owned'
                ? keyword
                  ? '没有匹配的封面'
                  : '你的账号还没有红包封面'
                : keyword
                  ? '没有匹配的封面'
                  : '本地目录是空的'}
            </p>
            <span>
              {scope === 'owned'
                ? keyword
                  ? '换个关键词试试，或者清空搜索看全部。'
                  : '先切回全部封面，挑一张喜欢的添加到账号吧。'
                : keyword
                  ? '换个关键词试试，或者清空搜索看全部。'
                  : '本地红包封面目录缺失或为空，请检查资源文件。'}
            </span>
          </div>
        ) : (
          <div className="weq-redpack-wall-grid">
            {skins.map((skin) => {
              const variant = primaryVariant(skin);
              const src = variant ? redPackSkinUrl(skin.id, variant) : null;
              const adding = pendingIds.has(skin.id);
              const added = addedIds.has(skin.id);
              return (
                <div className="weq-redpack-wall-item" key={skin.id}>
                  <button
                    type="button"
                    className="weq-redpack-wall-card"
                    onClick={
                      src
                        ? (event) => open(skin, src, event.currentTarget.ownerDocument)
                        : undefined
                    }
                    disabled={!src}
                    title={src ? `${skin.name}，查看封面` : skin.name}
                  >
                    <span className="weq-redpack-wall-media weq-media-frame">
                      {src ? (
                        <ShimmerImage
                          src={src}
                          alt={`${skin.name} 红包封面`}
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        <span className="weq-redpack-wall-noimg">
                          <DRESS_KIND_ICONS.redpack size={18} strokeWidth={1.6} />
                        </span>
                      )}
                    </span>
                    <span className="weq-redpack-wall-meta">
                      <strong>{skin.name}</strong>
                      {scope === 'owned' && skin.validity ? (
                        <small title={skin.validity}>{skin.validity}</small>
                      ) : (
                        <small>
                          #<span className="weq-number weq-number-inherit">{skin.id}</span>
                        </small>
                      )}
                    </span>
                  </button>
                  {scope === 'all' ? (
                    <button
                      type="button"
                      className={`weq-redpack-wall-add${adding ? ' is-busy' : ''}${added ? ' is-added' : ''}`}
                      title={added ? '已添加到账号' : '添加到账号'}
                      aria-label={added ? `${skin.name} 已添加到账号` : `添加 ${skin.name} 到账号`}
                      disabled={adding || added}
                      onClick={() => void add(skin)}
                    >
                      {adding ? (
                        <Loader2 size={14} strokeWidth={2.4} className="weq-dress-spin" />
                      ) : added ? (
                        <Check size={14} strokeWidth={2.6} />
                      ) : (
                        <Plus size={14} strokeWidth={2.4} />
                      )}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </PageScrollSnapshot>
    </>
  );
}
