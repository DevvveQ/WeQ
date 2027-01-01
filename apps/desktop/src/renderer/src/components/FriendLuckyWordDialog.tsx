import { useEffect, useState } from 'react';
import { CalendarClock, RefreshCw, Shuffle, X } from 'lucide-react';
import { userErrorMessage } from '../lib/formatUserError';
import { trpc } from '../trpc/client';
import { useQQWriteSession, type QQWriteBinding } from '../hooks/useQQWriteSession';
import { LuckyWordCard } from './LuckyWordCard';
import { ProfileDetailSurface } from './ProfileDetailSurface';
import { useRenderDocument } from '../lib/renderDocument';
import { IS_ELECTRON } from '../lib/target.shared';
import '../styles/lucky-word.css';

export interface Props {
  friendUin: string;
  name: string;
  embedded?: boolean;
  onClose: () => void;
}

export default function FriendLuckyWordDialog(props: Props) {
  const { binding, available, availabilityPending } = useQQWriteSession(
    `friend-lucky-word:${props.friendUin}`,
  );
  const renderDocument = useRenderDocument();
  // 独立子窗已有系统标题栏（含标题与关闭），不再重复画页头标题和关闭按钮。
  const detached = IS_ELECTRON && renderDocument !== globalThis.document;
  return (
    <ProfileDetailSurface
      embedded={props.embedded}
      title="私聊幸运字符"
      presentation="sidecar"
      className="modal-scrim weq-lucky-word-scrim"
      onClose={props.onClose}
    >
      <section
        className={`weq-lucky-word-page${detached ? ' is-detached' : ''}`}
        aria-label={`${props.name}的私聊幸运字符`}
      >
        {binding && available ? (
          <Library key={JSON.stringify(binding)} {...props} detached={detached} binding={binding} />
        ) : (
          <div className="weq-lucky-word-status" role="status">
            {availabilityPending ? '正在读取账号状态…' : 'QQ 在线能力未就绪，请检查登录状态。'}
            <button type="button" className="weq-set-btn" onClick={props.onClose}>
              关闭
            </button>
          </div>
        )}
      </section>
    </ProfileDetailSurface>
  );
}

function Library({
  friendUin,
  name,
  onClose,
  detached,
  binding,
}: Props & { binding: QQWriteBinding; detached: boolean }) {
  const input = { ...binding, friendUin };
  const [catalog, setCatalog] = useState(false);
  const [rare, setRare] = useState(false);
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState('');
  const [limitReached, setLimitReached] = useState(false);
  const api = trpc.account.qqActions;
  const options = { retry: false, refetchOnWindowFocus: false, refetchOnMount: 'always' as const };
  const list = api.friendLuckyWordList.useQuery(input, options);
  const modules = api.friendLuckyWordCatalog.useQuery(input, { ...options, enabled: catalog });
  const draw = api.friendLuckyWordDraw.useMutation({ retry: false });
  const equip = api.friendLuckyWordEquip.useMutation({ retry: false });
  const data = list.data;
  const card =
    data?.cards.find((c) => c.id === selected) ??
    data?.cards.find((c) => c.id === data.currentId) ??
    data?.cards[0];
  const current = card && card.id === data?.currentId;
  const query = catalog ? modules : list;
  const busy = draw.isLoading || equip.isLoading || list.isFetching;
  const exhausted = limitReached || data?.remaining === 0;
  useEffect(() => {
    if (data?.remaining != null && data.remaining > 0) setLimitReached(false);
  }, [data?.remaining]);
  const series = modules.data
    ?.map((m) => ({ ...m, items: m.items.filter((item) => !rare || item.rare) }))
    .filter((m) => m.items.length);
  async function change(id?: string) {
    if (busy) return;
    setNotice('');
    try {
      if (id) {
        await equip.mutateAsync({ ...input, wordId: id });
      } else {
        const result = await draw.mutateAsync(input);
        if (result.limitReached) setLimitReached(true);
        setSelected(result.card?.id ?? '');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      const updated = await list.refetch();
      if (id && !updated.error && updated.data?.currentId !== id)
        setNotice((old) => old || '暂未确认切换结果，请稍后刷新。');
    }
  }
  const headerActions = (
    <div className="weq-lucky-word-header-actions">
      <button
        type="button"
        className="icon-button"
        title="刷新"
        disabled={busy || query.isFetching}
        onClick={() => {
          setNotice('');
          void query.refetch();
        }}
      >
        <RefreshCw size={16} />
      </button>
      {!catalog && (
        <button
          type="button"
          className="weq-set-btn weq-set-btn-primary weq-lucky-word-draw"
          title={exhausted ? '今日抽取次数已用完，请明天再试' : undefined}
          disabled={busy || !data || list.isError || exhausted}
          onClick={() => void change()}
        >
          <Shuffle size={15} />
          {draw.isLoading ? '抽取中…' : '抽取'}
        </button>
      )}
      {!detached && (
        <button type="button" className="icon-button" aria-label="关闭幸运字符" onClick={onClose}>
          <X size={18} />
        </button>
      )}
    </div>
  );
  const tabs = (
    <nav className="weq-lucky-word-tabs" aria-label="幸运字符视图">
      <button type="button" aria-pressed={!catalog} onClick={() => setCatalog(false)}>
        共同字符库
      </button>
      <button type="button" aria-pressed={catalog} onClick={() => setCatalog(true)}>
        活动图鉴
      </button>
    </nav>
  );
  return (
    <>
      {detached ? (
        <header className="weq-lucky-word-header weq-lucky-word-toolbar">
          {tabs}
          {headerActions}
        </header>
      ) : (
        <>
          <header className="weq-lucky-word-header">
            <div>
              <strong>私聊幸运字符</strong>
              <span>{name}</span>
            </div>
            {headerActions}
          </header>
          {tabs}
        </>
      )}
      <div className="weq-lucky-word-body" key={String(catalog)}>
        {query.isError ? (
          <div role="alert" className="weq-lucky-word-status">
            {userErrorMessage(query.error)}
            <button type="button" className="weq-set-btn" onClick={() => void query.refetch()}>
              重试
            </button>
          </div>
        ) : query.isLoading ? (
          <p role="status" className="weq-lucky-word-status">
            正在读取…
          </p>
        ) : catalog ? (
          <>
            <label className="weq-lucky-word-section-title">
              <input type="checkbox" checked={rare} onChange={(e) => setRare(e.target.checked)} />
              只看 SSR
            </label>
            {!series?.length && <p className="weq-lucky-word-status">暂无对应活动款式</p>}
            {series?.map((m) => (
              <section key={m.id}>
                <h3 className="weq-lucky-word-section-title">
                  {m.title}
                  <span>{m.items.length}</span>
                </h3>
                <ul className="weq-lucky-word-list">
                  {m.items.map((item) => (
                    <li key={item.id} className="weq-lucky-word-row">
                      {item.image && (
                        <img loading="lazy" alt="" src={item.image} referrerPolicy="no-referrer" />
                      )}
                      <span className="weq-lucky-word-row-text">
                        <strong>{item.name}</strong>
                        <small>{item.description}</small>
                      </span>
                      {item.rare && <em className="weq-lucky-word-badge">SSR</em>}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </>
        ) : (
          data && (
            <>
              {exhausted && (
                <p className="weq-lucky-word-notice" role="status">
                  <CalendarClock size={14} aria-hidden />
                  今日抽取次数已用完，请明天再试。
                </p>
              )}
              {notice && (
                <p className="weq-lucky-word-notice" role="alert">
                  {userErrorMessage(notice)}
                </p>
              )}
              <LuckyWordCard
                imageSrc={card?.image ?? ''}
                title={card?.name ?? '还没有幸运字符'}
                desc={current ? '正在展示' : ''}
                emptyHint={card ? '暂无图片' : '点击「抽取」获取幸运字符'}
                meta={[
                  `我的剩余次数：${data.remaining ?? '未知'}`,
                  `对方剩余次数：${data.friendRemaining ?? '未知'}`,
                ]}
              />
              {card && !current && (
                <div className="weq-lucky-word-equip">
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    disabled={busy}
                    onClick={() => void change(card.id)}
                  >
                    {equip.isLoading ? '切换中…' : '设为展示'}
                  </button>
                </div>
              )}
              <h3 className="weq-lucky-word-section-title">
                已获得<span>{data.cards.length}</span>
              </h3>
              <ul className="weq-lucky-word-list">
                {data.cards.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={`weq-lucky-word-row${card?.id === c.id ? ' is-selected' : ''}`}
                      aria-pressed={card?.id === c.id}
                      onClick={() => setSelected(c.id)}
                    >
                      {c.image && (
                        <img loading="lazy" alt="" src={c.image} referrerPolicy="no-referrer" />
                      )}
                      <span className="weq-lucky-word-row-text">
                        <strong>{c.name}</strong>
                      </span>
                      {data.currentId === c.id && <em className="weq-lucky-word-badge">使用中</em>}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )
        )}
      </div>
      {draw.data && (
        <div className="weq-lucky-word-draw-overlay" role="dialog" aria-label="抽取结果">
          {draw.data.card ? (
            <div className="weq-lucky-word-draw-card is-result">
              {draw.data.card.image && (
                <img src={draw.data.card.image} alt="" referrerPolicy="no-referrer" />
              )}
              <strong>{`抽中了 ${draw.data.card.name}`}</strong>
              <p>{draw.data.description}</p>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                onClick={() => draw.reset()}
              >
                知道了
              </button>
            </div>
          ) : draw.data.limitReached ? (
            <div className="weq-lucky-word-draw-card is-result">
              <CalendarClock size={30} aria-hidden />
              <strong>今日抽取次数已用完</strong>
              <p>明天再来试试吧。</p>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                onClick={() => draw.reset()}
              >
                知道了
              </button>
            </div>
          ) : (
            <div className="weq-lucky-word-draw-card is-result">
              <Shuffle size={30} aria-hidden />
              <strong>这次没抽中</strong>
              <p>再抽一次试试，可能就中了。</p>
              <div className="weq-lucky-word-draw-actions">
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary"
                  disabled={busy || exhausted}
                  onClick={() => {
                    draw.reset();
                    void change();
                  }}
                >
                  {draw.isLoading ? '抽取中…' : '再抽一次'}
                </button>
                <button type="button" className="weq-set-btn" onClick={() => draw.reset()}>
                  关闭
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
