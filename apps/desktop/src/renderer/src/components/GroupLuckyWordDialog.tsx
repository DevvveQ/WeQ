/**
 * 群幸运词面板（独立窗口 / 内嵌）。
 *
 * 数据来源分两类：
 *   - 群内已抽取的词：`group_lucky_word/word_list`，带名称、含义、字符数、点亮进度
 *     与当前默认词的抽取者 / 时间；
 *   - 全部幸运词：没有列表 cgi，按 id 扫 `pic-0.png`（见 `lib/luckyWordCatalog`），
 *     滚动一页探一页，字符数只在查看时探。
 *
 * 所有写操作（切换默认 / 抽取 / 启用）都走 QQ 写会话，失败只提示不重放。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CalendarClock, RefreshCw, Shuffle, Sparkles, X } from 'lucide-react';
import type { GroupLuckyWordEntry, GroupLuckyWordPage } from '@weq/service';
import { eventTimeFormatter } from '@weq/time';
import { client, trpc } from '../trpc/client';
import { useQQWriteSession, type QQWriteBinding } from '../hooks/useQQWriteSession';
import { useToastApi } from './Toast.shared';
import { ProfileDetailSurface } from './ProfileDetailSurface';
import { resourceUrl } from '../lib/resourceUrl';
import {
  LUCKY_WORD_PAGE_SIZE,
  loadLuckyWordCatalogPage,
  luckyWordCharCount,
  luckyWordImageSrc,
  type LuckyWordCatalogEntry,
} from '../lib/luckyWordCatalog';
import '../styles/lucky-word.css';

type Tab = 'group' | 'catalog';

interface GroupSnapshot {
  equipped: GroupLuckyWordPage['equipped'];
  words: GroupLuckyWordEntry[];
  closed: boolean;
  memberPrivilege: number;
}

const MAX_CHAR_INDEX = 16;
const CARD_BACKGROUND = resourceUrl('lucky-word/bg-large-card.png');
/** 骨架占位用固定 key，避免用数组下标当 key。 */
const SKELETON_KEYS = Array.from(
  { length: LUCKY_WORD_PAGE_SIZE },
  (_, index) => `skeleton-${index}`,
);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? '' : eventTimeFormatter.format(date);
}

/** 群默认词用真实点亮进度，其余词按「全部点亮」展示。 */
function entryImageIndex(entry: GroupLuckyWordEntry, equipped: GroupSnapshot['equipped']): number {
  if (equipped?.word.wordId === entry.word.wordId)
    return Math.min(entry.word.charCount, Math.max(0, entry.lightUp.litCharCount));
  return entry.word.charCount;
}

export function GroupLuckyWordDialog({
  embedded,
  groupCode,
  groupName,
  initialWordId,
  onClose,
}: {
  embedded?: boolean;
  groupCode: string;
  groupName: string;
  initialWordId?: string;
  onClose: () => void;
}) {
  const session = useQQWriteSession(`lucky-word:${groupCode}`);
  const toast = useToastApi();
  const utils = trpc.useUtils();
  const binding = session.binding;
  const bindingKey = binding
    ? `${binding.expectedAccountUin}:${binding.expectedAccountConfigId}`
    : '';
  const bindingRef = useRef<QQWriteBinding | null>(binding);
  bindingRef.current = binding;
  const groupId = Number(groupCode);
  const validGroup = Number.isSafeInteger(groupId) && groupId > 0;

  const [tab, setTab] = useState<Tab>('group');
  const [snapshot, setSnapshot] = useState<GroupSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedWordId, setSelectedWordId] = useState<string | null>(
    initialWordId === undefined ? null : String(initialWordId),
  );
  const [busy, setBusy] = useState<'equip' | 'draw' | 'enable' | null>(null);

  const [catalog, setCatalog] = useState<LuckyWordCatalogEntry[]>([]);
  const [catalogNext, setCatalogNext] = useState<number | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [selectedCatalogId, setSelectedCatalogId] = useState<number | null>(null);
  const [catalogChars, setCatalogChars] = useState<number | null | undefined>(undefined);
  const [catalogIndex, setCatalogIndex] = useState(0);
  const [drawResult, setDrawResult] = useState<{
    wordId: string;
    wording: string;
    desc: string;
    charCount: number;
  } | null>(null);
  const [drawing, setDrawing] = useState(false);

  const requestSeq = useRef(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const loadGroup = useCallback(async () => {
    const captured = bindingRef.current;
    if (!captured || !validGroup) return;
    const sequence = ++requestSeq.current;
    setLoading(true);
    setError('');
    try {
      let start = 0;
      let equipped: GroupSnapshot['equipped'] = null;
      let closed = false;
      let memberPrivilege = 0;
      const words: GroupLuckyWordEntry[] = [];
      for (let page = 0; page < 10; page += 1) {
        const result = await client.account.qqActions.luckyWordList.query({
          ...captured,
          groupId,
          start,
          limit: 50,
        });
        if (bindingKeyRef.current !== bindingKey || sequence !== requestSeq.current) return;
        equipped = result.equipped ?? equipped;
        closed = result.closed;
        memberPrivilege = result.memberPrivilege;
        if (closed) break;
        const seen = new Set(words.map((entry) => entry.word.wordId));
        for (const entry of result.words) {
          if (entry.word.wordId && !seen.has(entry.word.wordId)) words.push(entry);
        }
        if (result.nextPos <= 0 || result.nextPos === start) break;
        start = result.nextPos;
      }
      setSnapshot({ equipped, words, closed, memberPrivilege });
      setSelectedWordId((current) => {
        if (current && words.some((entry) => entry.word.wordId === current)) return current;
        if (equipped?.word.wordId) return equipped.word.wordId;
        return words[0]?.word.wordId ?? null;
      });
    } catch (cause) {
      if (bindingKeyRef.current !== bindingKey || sequence !== requestSeq.current) return;
      const message = errorText(cause);
      setError(message);
      toast.push({ tone: 'error', title: '读取群幸运词失败', summary: message });
    } finally {
      if (bindingKeyRef.current === bindingKey && sequence === requestSeq.current)
        setLoading(false);
    }
  }, [bindingKey, groupId, toast, validGroup]);

  // binding 每次渲染都是新对象；只用它的稳定键触发加载，不放进依赖。
  const bindingKeyRef = useRef(bindingKey);
  bindingKeyRef.current = bindingKey;

  useEffect(() => {
    if (!bindingKey) {
      requestSeq.current += 1;
      setSnapshot(null);
      setLoading(false);
      return;
    }
    void loadGroup();
  }, [bindingKey, loadGroup]);

  // 全部幸运词：第一次切到该页才开爬。
  const catalogStarted = useRef(false);
  const catalogAbort = useRef<AbortController | null>(null);
  const catalogBusy = useRef(false);

  const loadCatalogPage = useCallback(async (start: number, reset: boolean) => {
    if (catalogBusy.current) return;
    catalogBusy.current = true;
    setCatalogLoading(true);
    setCatalogError('');
    const controller = new AbortController();
    catalogAbort.current = controller;
    try {
      const page = await loadLuckyWordCatalogPage(start, LUCKY_WORD_PAGE_SIZE, controller.signal);
      if (page.cancelled) return;
      setCatalog((current) => {
        if (reset) return page.entries;
        const seen = new Set(current.map((entry) => entry.id));
        return [...current, ...page.entries.filter((entry) => !seen.has(entry.id))];
      });
      setCatalogNext(page.nextStart);
    } catch (cause) {
      setCatalogError(errorText(cause));
    } finally {
      catalogBusy.current = false;
      setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab !== 'catalog' || catalogStarted.current) return;
    catalogStarted.current = true;
    void loadCatalogPage(1, true);
  }, [tab, loadCatalogPage]);

  useEffect(() => () => catalogAbort.current?.abort(), []);

  const equipped = snapshot?.equipped ?? null;
  const words = useMemo(() => {
    const list = snapshot?.words ?? [];
    if (equipped && !list.some((entry) => entry.word.wordId === equipped.word.wordId))
      return [equipped, ...list];
    return list;
  }, [snapshot, equipped]);
  const groupWordById = useMemo(
    () => new Map(words.map((entry) => [entry.word.wordId, entry])),
    [words],
  );

  // 选中目录里的词时才探字符数（最多 16 个索引）；群词表里已有的直接复用。
  useEffect(() => {
    if (selectedCatalogId == null) return;
    const known = words.find((entry) => entry.word.wordId === String(selectedCatalogId));
    if (known) {
      setCatalogChars(known.word.charCount);
      setCatalogIndex(
        equipped?.word.wordId === known.word.wordId
          ? Math.min(known.word.charCount, Math.max(0, known.lightUp.litCharCount))
          : known.word.charCount,
      );
      return;
    }
    let alive = true;
    setCatalogChars(undefined);
    void luckyWordCharCount(selectedCatalogId).then((value) => {
      if (!alive) return;
      setCatalogChars(value);
      setCatalogIndex(value ?? 0);
    });
    return () => {
      alive = false;
    };
  }, [selectedCatalogId, words, equipped]);

  const selectedEntry = useMemo(
    () => words.find((entry) => entry.word.wordId === selectedWordId) ?? null,
    [words, selectedWordId],
  );
  const showingEquipped = Boolean(
    selectedEntry && equipped && selectedEntry.word.wordId === equipped.word.wordId,
  );
  const cardIndex = selectedEntry ? entryImageIndex(selectedEntry, equipped) : 0;
  const catalogGroupWord =
    selectedCatalogId == null ? undefined : groupWordById.get(String(selectedCatalogId));
  const charCountForCard = selectedEntry
    ? selectedEntry.word.charCount
    : catalogGroupWord
      ? catalogGroupWord.word.charCount
      : selectedCatalogId
        ? (catalogChars ?? 0)
        : 0;
  const maxIndex = Math.max(0, Math.min(MAX_CHAR_INDEX, charCountForCard));

  const pushError = (title: string, cause: unknown) => {
    const message = errorText(cause);
    toast.push({ tone: 'error', title, summary: message });
    return message;
  };

  const runEquip = async () => {
    const captured = bindingRef.current;
    if (!captured || !selectedEntry || busy) return;
    setBusy('equip');
    try {
      await client.account.qqActions.luckyWordEquip.mutate({
        ...captured,
        groupId,
        wordId: selectedEntry.word.wordId,
      });
      toast.push({
        tone: 'success',
        title: `已把「${selectedEntry.word.wording || selectedEntry.word.wordId}」设为群默认幸运词`,
      });
      await loadGroup();
      void utils.account.qqActions.luckyWordList.invalidate();
    } catch (cause) {
      pushError('切换群幸运词失败', cause);
    } finally {
      setBusy(null);
    }
  };

  const runDraw = async () => {
    const captured = bindingRef.current;
    if (!captured || busy) return;
    setBusy('draw');
    setDrawing(true);
    try {
      const result = await client.account.qqActions.luckyWordDraw.mutate({ ...captured, groupId });
      setDrawResult({
        wordId: result.word.wordId,
        wording: result.word.wording,
        desc: result.word.desc,
        charCount: result.word.charCount,
      });
      toast.push({
        tone: 'success',
        title: result.word.wording ? `抽到了「${result.word.wording}」` : '抽取群幸运词成功',
      });
      await loadGroup();
    } catch (cause) {
      pushError('抽取群幸运词失败', cause);
    } finally {
      setDrawing(false);
      setBusy(null);
    }
  };

  const runEnable = async () => {
    const captured = bindingRef.current;
    if (!captured || busy) return;
    setBusy('enable');
    try {
      await client.account.qqActions.luckyWordSetting.mutate({
        ...captured,
        groupId,
        enabled: true,
      });
      toast.push({ tone: 'success', title: '已启用群幸运词' });
      await loadGroup();
    } catch (cause) {
      pushError('启用群幸运词失败', cause);
    } finally {
      setBusy(null);
    }
  };

  // 滚动到底部才探下一页。
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (tab !== 'catalog' || catalogNext == null) return;
    const node = sentinel.current;
    if (!node) return;
    const view = node.ownerDocument.defaultView;
    if (!view || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (records) => {
        if (!records.some((record) => record.isIntersecting)) return;
        if (!catalogBusy.current) void loadCatalogPage(catalogNext, false);
      },
      { root: bodyRef.current, rootMargin: '160px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [tab, catalogNext, loadCatalogPage]);

  return (
    <ProfileDetailSurface
      embedded={embedded}
      presentation="sidecar"
      title="群幸运词"
      className="modal-scrim weq-lucky-word-scrim"
      onClose={onClose}
    >
      <section className="weq-lucky-word-page" aria-label={`${groupName}的群幸运词`}>
        <header className="weq-lucky-word-header">
          <div>
            <strong>群幸运词</strong>
            <span>{groupName}</span>
          </div>
          <div className="weq-lucky-word-header-actions">
            <button
              type="button"
              className="weq-lucky-word-draw"
              title="抽取群幸运词"
              disabled={!binding || !snapshot || snapshot.closed || busy !== null}
              onClick={() => void runDraw()}
            >
              <Shuffle size={15} aria-hidden />
              <span>{busy === 'draw' ? '抽取中…' : '抽取'}</span>
            </button>
            <button
              className="icon-button"
              type="button"
              title="关闭群幸运词"
              aria-label="关闭群幸运词"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </header>

        <nav className="weq-lucky-word-tabs" aria-label="幸运词视图">
          <button type="button" aria-pressed={tab === 'group'} onClick={() => setTab('group')}>
            群幸运词
          </button>
          <button type="button" aria-pressed={tab === 'catalog'} onClick={() => setTab('catalog')}>
            全部幸运词
          </button>
        </nav>

        <div className="weq-lucky-word-body" ref={bodyRef}>
          {!binding || !validGroup ? (
            <p className="weq-lucky-word-status" role="status">
              正在读取账号状态…
            </p>
          ) : !session.available && !session.availabilityPending ? (
            <p className="weq-lucky-word-status" role="status">
              QQ 在线能力未就绪，暂时无法读取群幸运词。
            </p>
          ) : tab === 'group' ? (
            loading && !snapshot ? (
              <p className="weq-lucky-word-status" role="status">
                <RefreshCw size={16} className="weq-lucky-word-spin" aria-hidden />{' '}
                正在读取群幸运词…
              </p>
            ) : error && !snapshot ? (
              <div className="weq-lucky-word-status" role="alert">
                <span>{error}</span>
                <button type="button" onClick={() => void loadGroup()}>
                  重试
                </button>
              </div>
            ) : snapshot?.closed ? (
              <div className="weq-lucky-word-closed">
                <Sparkles size={28} aria-hidden />
                <strong>这个群还没有启用群幸运词</strong>
                <p>启用后可以抽取幸运词，群友聊天会点亮字符。</p>
                <button
                  type="button"
                  className="weq-lucky-word-primary"
                  disabled={busy !== null}
                  onClick={() => void runEnable()}
                >
                  {busy === 'enable' ? '正在启用…' : '启用群幸运词'}
                </button>
              </div>
            ) : (
              <>
                <BigCard
                  key={selectedEntry?.word.wordId ?? 'none'}
                  imageSrc={
                    selectedEntry ? luckyWordImageSrc(selectedEntry.word.wordId, cardIndex) : ''
                  }
                  title={
                    selectedEntry?.word.wording ||
                    (selectedEntry ? `幸运词 #${selectedEntry.word.wordId}` : '还没有幸运词')
                  }
                  desc={selectedEntry?.word.desc ?? ''}
                  meta={
                    showingEquipped && equipped
                      ? [
                          `${equipped.chosenNick || equipped.chosenUin || '群友'} 在 ${formatTime(equipped.chosenTime) || '未知时间'} 抽中`,
                          `已点亮 ${equipped.lightUp.litCharCount}/${equipped.word.charCount} 个字符`,
                        ]
                      : selectedEntry
                        ? [`字符数 ${selectedEntry.word.charCount}`, '还不是群默认幸运词']
                        : []
                  }
                  emptyHint="点右上角「抽取」，为这个群抽一个幸运词。"
                  extra={
                    showingEquipped && equipped && equipped.word.charCount > 0 ? (
                      <div
                        className="weq-lucky-word-progress"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={equipped.word.charCount}
                        aria-valuenow={Math.min(
                          equipped.word.charCount,
                          equipped.lightUp.litCharCount,
                        )}
                        aria-label="幸运词点亮进度"
                      >
                        <span
                          style={{
                            width: `${Math.min(
                              100,
                              (equipped.lightUp.litCharCount / equipped.word.charCount) * 100,
                            )}%`,
                          }}
                        />
                      </div>
                    ) : null
                  }
                />

                {selectedEntry && !showingEquipped ? (
                  <div className="weq-lucky-word-equip">
                    <button
                      type="button"
                      className="weq-lucky-word-primary"
                      disabled={busy !== null}
                      onClick={() => void runEquip()}
                    >
                      {busy === 'equip' ? '正在切换…' : '设为群默认幸运词'}
                    </button>
                  </div>
                ) : null}

                <h3 className="weq-lucky-word-section-title">
                  群聊全部幸运词
                  <span>{words.length}</span>
                </h3>
                {words.length > 0 ? (
                  <ul className="weq-lucky-word-list" aria-label="群聊幸运词列表">
                    {words.map((entry) => {
                      const isEquipped = equipped?.word.wordId === entry.word.wordId;
                      const selected = selectedEntry?.word.wordId === entry.word.wordId;
                      const lit = Math.min(entry.word.charCount, entry.lightUp.litCharCount);
                      return (
                        <li key={entry.word.wordId}>
                          <button
                            type="button"
                            className={`weq-lucky-word-row${selected ? ' is-selected' : ''}${isEquipped ? ' is-equipped' : ''}`}
                            aria-pressed={selected}
                            onClick={() => setSelectedWordId(entry.word.wordId)}
                          >
                            <img
                              src={luckyWordImageSrc(
                                entry.word.wordId,
                                entryImageIndex(entry, equipped),
                              )}
                              alt=""
                              loading="lazy"
                              referrerPolicy="no-referrer"
                            />
                            <span className="weq-lucky-word-row-text">
                              <strong>{entry.word.wording || `#${entry.word.wordId}`}</strong>
                              <small>{entry.word.desc || '暂无含义'}</small>
                              <small className="weq-lucky-word-row-meta">
                                {isEquipped
                                  ? `默认 · 点亮 ${lit}/${entry.word.charCount}`
                                  : `${entry.word.charCount} 个字符`}
                              </small>
                            </span>
                            {isEquipped ? <em className="weq-lucky-word-badge">使用中</em> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="weq-lucky-word-status">这个群还没有抽取过幸运词。</p>
                )}
              </>
            )
          ) : (
            <>
              <BigCard
                key={selectedCatalogId ?? 'catalog-none'}
                imageSrc={
                  selectedCatalogId ? luckyWordImageSrc(selectedCatalogId, catalogIndex) : ''
                }
                title={
                  catalogGroupWord?.word.wording ||
                  (selectedCatalogId ? `幸运词 #${selectedCatalogId}` : '点一个幸运词查看')
                }
                desc={catalogGroupWord?.word.desc ?? ''}
                meta={
                  selectedCatalogId
                    ? catalogChars === undefined
                      ? ['正在探测字符数…']
                      : catalogChars == null
                        ? ['这个词暂时无法读取字符数']
                        : [
                            `字符数 ${catalogChars}`,
                            `正在查看第 ${catalogIndex} 张`,
                            ...(equipped?.word.wordId === String(selectedCatalogId)
                              ? [
                                  `群默认 · 已点亮 ${equipped.lightUp.litCharCount}/${equipped.word.charCount}`,
                                ]
                              : []),
                          ]
                    : []
                }
                emptyHint="下面按 id 从小到大扫，滚一页加载一页。"
                extra={
                  selectedCatalogId && maxIndex > 0 ? (
                    <label className="weq-lucky-word-index">
                      <span>查看进度</span>
                      <input
                        type="range"
                        min={0}
                        max={maxIndex}
                        value={Math.min(catalogIndex, maxIndex)}
                        onChange={(event) => setCatalogIndex(Number(event.target.value))}
                      />
                      <output>{Math.min(catalogIndex, maxIndex)}</output>
                    </label>
                  ) : null
                }
              />

              <h3 className="weq-lucky-word-section-title">
                全部的幸运词
                <span>{catalog.length}</span>
              </h3>
              {catalogError ? (
                <div className="weq-lucky-word-status" role="alert">
                  <span>{catalogError}</span>
                  <button
                    type="button"
                    onClick={() => void loadCatalogPage(catalogNext ?? 1, catalog.length === 0)}
                  >
                    重试
                  </button>
                </div>
              ) : null}
              <ul className="weq-lucky-word-grid" aria-label="全部幸运词列表">
                {catalog.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className={`weq-lucky-word-cell${entry.id === selectedCatalogId ? ' is-selected' : ''}`}
                      aria-pressed={entry.id === selectedCatalogId}
                      onClick={() => setSelectedCatalogId(entry.id)}
                    >
                      <img
                        src={luckyWordImageSrc(entry.id, 0)}
                        alt=""
                        loading="lazy"
                        referrerPolicy="no-referrer"
                      />
                      <span title={groupWordById.get(String(entry.id))?.word.wording}>
                        {groupWordById.get(String(entry.id))?.word.wording || `#${entry.id}`}
                      </span>
                    </button>
                  </li>
                ))}
                {catalogLoading
                  ? SKELETON_KEYS.map((key) => (
                      <li key={key}>
                        <span className="weq-lucky-word-cell is-skeleton" aria-hidden="true" />
                      </li>
                    ))
                  : null}
              </ul>
              <div ref={sentinel} className="weq-lucky-word-sentinel" aria-hidden="true" />
              {catalogNext != null && !catalogLoading ? (
                <button
                  type="button"
                  className="weq-lucky-word-more"
                  onClick={() => void loadCatalogPage(catalogNext, false)}
                >
                  加载更多
                </button>
              ) : null}
              {catalogNext == null && !catalogLoading && catalog.length > 0 ? (
                <p className="weq-lucky-word-status">已经到底了。</p>
              ) : catalogNext == null &&
                !catalogLoading &&
                catalog.length === 0 &&
                !catalogError ? (
                <p className="weq-lucky-word-status">没有找到幸运词。</p>
              ) : null}
            </>
          )}
        </div>

        {drawing ? (
          <div className="weq-lucky-word-draw-overlay" role="status" aria-live="polite">
            <div className="weq-lucky-word-draw-card">
              <Shuffle size={30} className="weq-lucky-word-spin" aria-hidden />
              <strong>正在抽取…</strong>
            </div>
          </div>
        ) : drawResult ? (
          <div className="weq-lucky-word-draw-overlay" role="dialog" aria-label="抽取结果">
            <div className="weq-lucky-word-draw-card is-result">
              <img
                src={luckyWordImageSrc(drawResult.wordId, drawResult.charCount)}
                alt={drawResult.wording || `幸运词 #${drawResult.wordId}`}
                referrerPolicy="no-referrer"
              />
              <strong>{drawResult.wording || `幸运词 #${drawResult.wordId}`}</strong>
              {drawResult.desc ? <p>{drawResult.desc}</p> : null}
              <small className="weq-lucky-word-row-meta">
                <CalendarClock size={12} aria-hidden /> 已加入群聊幸运词
              </small>
              <button
                type="button"
                className="weq-lucky-word-primary"
                onClick={() => setDrawResult(null)}
              >
                收下
              </button>
            </div>
          </div>
        ) : null}
      </section>
    </ProfileDetailSurface>
  );
}

function BigCard({
  imageSrc,
  title,
  desc,
  meta,
  emptyHint,
  extra,
}: {
  imageSrc: string;
  title: string;
  desc: string;
  meta: string[];
  emptyHint: string;
  extra?: ReactNode;
}) {
  return (
    <div className="weq-lucky-word-card" style={{ backgroundImage: `url("${CARD_BACKGROUND}")` }}>
      <div className="weq-lucky-word-card-image">
        {imageSrc ? (
          <img src={imageSrc} alt={title} referrerPolicy="no-referrer" />
        ) : (
          <span className="weq-lucky-word-card-empty">{emptyHint}</span>
        )}
      </div>
      <div className="weq-lucky-word-card-info">
        <strong>{title}</strong>
        {desc ? <p>{desc}</p> : null}
        {meta.length > 0 ? (
          <ul>
            {meta.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {extra}
      </div>
    </div>
  );
}
