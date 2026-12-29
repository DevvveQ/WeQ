/**
 * 群幸运字符面板（独立窗口 / 内嵌）。
 *
 * 数据来源分两类：
 *   - 群内已抽取的字符：`group_lucky_word/word_list`，带名称、含义、字符数、点亮进度
 *     与当前默认字符的抽取者 / 时间；
 *   - 全部幸运字符及预览范围来自本地 resources/lucky-words.json。
 *
 * 所有写操作（切换默认 / 抽取 / 启用）都走 QQ 写会话，失败只提示不重放。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, RefreshCw, Shuffle, Sparkles, X } from 'lucide-react';
import type { GroupLuckyWordEntry, GroupLuckyWordPage } from '@weq/service';
import { eventTimeFormatter } from '@weq/time';
import { client, trpc } from '../trpc/client';
import { useQQWriteSession, type QQWriteBinding } from '../hooks/useQQWriteSession';
import { useToastApi } from './Toast.shared';
import { useDialog } from './Dialog.shared';
import { ProfileDetailSurface } from './ProfileDetailSurface';
import { LuckyWordCard } from './LuckyWordCard';
import { luckyWordCatalog, luckyWordImageSrc } from '../lib/luckyWordCatalog';
import { useRenderDocument } from '../lib/renderDocument';
import { IS_ELECTRON } from '../lib/target.shared';
import '../styles/lucky-word.css';

type Tab = 'group' | 'catalog';

interface GroupSnapshot {
  equipped: GroupLuckyWordPage['equipped'];
  words: GroupLuckyWordEntry[];
  closed: boolean;
  memberPrivilege: number;
  canManage: boolean;
}

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const data = (error as { data?: { code?: unknown } }).data;
  return data?.code === 'FORBIDDEN';
}

function resolveCanManage(page: GroupLuckyWordPage & { canManage?: boolean }): boolean {
  if (typeof page.canManage === 'boolean') return page.canManage;
  return page.memberPrivilege === 1 || page.memberPrivilege === 2;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? '' : eventTimeFormatter.format(date);
}

/** 群默认字符用真实点亮进度，其余字符按「全部点亮」展示。 */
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
  const renderDocument = useRenderDocument();
  // 独立子窗已有系统标题栏（含标题与关闭），不再重复画页头标题和关闭按钮。
  const detached = IS_ELECTRON && renderDocument !== globalThis.document;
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
  const snapshotRef = useRef<GroupSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedWordId, setSelectedWordId] = useState<string | null>(
    initialWordId === undefined ? null : String(initialWordId),
  );
  const [busy, setBusy] = useState<'equip' | 'draw' | 'enable' | null>(null);

  const [catalogWord, setCatalogWord] = useState<(typeof luckyWordCatalog)[number] | null>(null);
  const selectedCatalogId = catalogWord?.id;
  const [catalogIndex, setCatalogIndex] = useState(0);
  const [drawResult, setDrawResult] = useState<
    | {
        wordId: string;
        wording: string;
        desc: string;
        charCount: number;
      }
    | 'miss'
    | 'limit'
    | null
  >(null);
  const [drawing, setDrawing] = useState(false);
  const [drawLimit, setDrawLimit] = useState(false);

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
      let canManage = false;
      const words: GroupLuckyWordEntry[] = [];
      for (let page = 0; page < 10; page += 1) {
        const result = (await client.account.qqActions.luckyWordList.query({
          ...captured,
          groupId,
          start,
          limit: 50,
        })) as GroupLuckyWordPage & { canManage?: boolean };
        if (bindingKeyRef.current !== bindingKey || sequence !== requestSeq.current) return;
        equipped = result.equipped ?? equipped;
        closed = result.closed;
        memberPrivilege = result.memberPrivilege;
        canManage = resolveCanManage(result);
        if (closed) break;
        const seen = new Set(words.map((entry) => entry.word.wordId));
        for (const entry of result.words) {
          if (entry.word.wordId && !seen.has(entry.word.wordId)) words.push(entry);
        }
        if (result.nextPos <= 0 || result.nextPos === start) break;
        start = result.nextPos;
      }
      setSnapshot({ equipped, words, closed, memberPrivilege, canManage });
      setSelectedWordId((current) => {
        if (current && words.some((entry) => entry.word.wordId === current)) return current;
        if (equipped?.word.wordId) return equipped.word.wordId;
        return words[0]?.word.wordId ?? null;
      });
    } catch (cause) {
      if (bindingKeyRef.current !== bindingKey || sequence !== requestSeq.current) return;
      const message = errorText(cause);
      setError(message);
      if (snapshotRef.current) {
        toast.push({ tone: 'error', title: '读取群幸运字符失败', summary: message });
      }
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
  const canManage = snapshot?.canManage ?? false;
  const showPermissionAlert = useCallback(
    (message?: string) => {
      useDialog
        .getState()
        .showInfo('无法修改群幸运字符', message || '只有群主或管理员才能修改群幸运字符', {
          ownerDocument: renderDocument,
        });
    },
    [renderDocument],
  );
  const pushError = (title: string, cause: unknown) => {
    const message = errorText(cause);
    if (isForbiddenError(cause)) {
      showPermissionAlert(message);
      return message;
    }
    toast.push({ tone: 'error', title, summary: message });
    return message;
  };

  const runEquip = async () => {
    const captured = bindingRef.current;
    if (!captured || !selectedEntry || !canManage || busy) return;
    setBusy('equip');
    try {
      const result = (await client.account.qqActions.luckyWordEquip.mutate({
        ...captured,
        groupId,
        wordId: selectedEntry.word.wordId,
      })) as { permissionDenied?: boolean; state?: string } | undefined;
      if (result?.permissionDenied) {
        showPermissionAlert();
        return;
      }
      toast.push({
        tone: 'success',
        title: `已把「${selectedEntry.word.wording || selectedEntry.word.wordId}」设为群默认幸运字符`,
      });
      await loadGroup();
      void utils.account.qqActions.luckyWordList.invalidate();
    } catch (cause) {
      pushError('切换群幸运字符失败', cause);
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
      if (result.limitReached) {
        setDrawLimit(true);
        setDrawResult('limit');
        return;
      }
      if (!result.word) {
        setDrawResult('miss');
        return;
      }
      setDrawResult({
        wordId: result.word.wordId,
        wording: result.word.wording,
        desc: result.word.desc,
        charCount: result.word.charCount,
      });
      toast.push({
        tone: 'success',
        title: result.word.wording ? `抽到了「${result.word.wording}」` : '抽取群幸运字符成功',
      });
      await loadGroup();
    } catch (cause) {
      pushError('抽取群幸运字符失败', cause);
    } finally {
      setDrawing(false);
      setBusy(null);
    }
  };

  const runEnable = async () => {
    const captured = bindingRef.current;
    if (!captured || !canManage || busy) return;
    setBusy('enable');
    try {
      await client.account.qqActions.luckyWordSetting.mutate({
        ...captured,
        groupId,
        enabled: true,
      });
      toast.push({ tone: 'success', title: '已启用群幸运字符' });
      await loadGroup();
    } catch (cause) {
      pushError('启用群幸运字符失败', cause);
    } finally {
      setBusy(null);
    }
  };

  const runDisable = async () => {
    const captured = bindingRef.current;
    if (!captured || !canManage || busy) return;
    setBusy('enable');
    try {
      await client.account.qqActions.luckyWordSetting.mutate({
        ...captured,
        groupId,
        enabled: false,
      });
      toast.push({ tone: 'success', title: '已关闭群幸运字符' });
      await loadGroup();
    } catch (cause) {
      pushError('关闭群幸运字符失败', cause);
    } finally {
      setBusy(null);
    }
  };

  const drawButton = (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-primary weq-lucky-word-draw"
      title={drawLimit ? '今日抽取次数已用完，请明天再试' : '抽取群幸运字符'}
      disabled={!binding || !snapshot || snapshot.closed || busy !== null || drawLimit}
      onClick={() => void runDraw()}
    >
      <Shuffle size={15} aria-hidden />
      <span>{busy === 'draw' ? '抽取中…' : '抽取'}</span>
    </button>
  );
  const tabs = (
    <nav className="weq-lucky-word-tabs" aria-label="幸运字符视图">
      <button type="button" aria-pressed={tab === 'group'} onClick={() => setTab('group')}>
        群幸运字符
      </button>
      <button type="button" aria-pressed={tab === 'catalog'} onClick={() => setTab('catalog')}>
        全部幸运字符
      </button>
    </nav>
  );

  return (
    <ProfileDetailSurface
      embedded={embedded}
      presentation="sidecar"
      title="群幸运字符"
      className="modal-scrim weq-lucky-word-scrim"
      onClose={onClose}
    >
      <section
        className={`weq-lucky-word-page${detached ? ' is-detached' : ''}`}
        aria-label={`${groupName}的群幸运字符`}
      >
        {detached ? (
          <header className="weq-lucky-word-header weq-lucky-word-toolbar">
            {tabs}
            <div className="weq-lucky-word-header-actions">{drawButton}</div>
          </header>
        ) : (
          <>
            <header className="weq-lucky-word-header">
              <div>
                <strong>群幸运字符</strong>
                <span>{groupName}</span>
              </div>
              <div className="weq-lucky-word-header-actions">
                {drawButton}
                <button
                  className="icon-button"
                  type="button"
                  title="关闭群幸运字符"
                  aria-label="关闭群幸运字符"
                  onClick={onClose}
                >
                  <X size={18} />
                </button>
              </div>
            </header>
            {tabs}
          </>
        )}

        <div className="weq-lucky-word-body" ref={bodyRef}>
          {drawLimit ? (
            <p className="weq-lucky-word-notice" role="status">
              <CalendarClock size={14} aria-hidden />
              今日抽取次数已用完，请明天再试。
            </p>
          ) : null}
          {tab === 'group' ? (
            !binding || !validGroup ? (
              <p className="weq-lucky-word-status" role="status">
                正在读取账号状态…
              </p>
            ) : !session.available && !session.availabilityPending ? (
              <p className="weq-lucky-word-status" role="status">
                QQ 在线能力未就绪，暂时无法读取群幸运字符。
              </p>
            ) : (loading || session.availabilityPending) && !snapshot ? (
              <p className="weq-lucky-word-status" role="status">
                <RefreshCw size={16} className="weq-lucky-word-spin" aria-hidden />{' '}
                正在读取群幸运字符…
              </p>
            ) : error && !snapshot ? (
              <div className="weq-lucky-word-status" role="alert">
                <span>{error}</span>
                <button type="button" className="weq-set-btn" onClick={() => void loadGroup()}>
                  重试
                </button>
              </div>
            ) : snapshot?.closed ? (
              <div className="weq-lucky-word-closed">
                <Sparkles size={28} aria-hidden />
                <strong>这个群还没有启用群幸运字符</strong>
                <p>启用后可以抽取幸运字符，群友聊天会点亮字符。</p>
                <div className="weq-lucky-word-manage-action">
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary"
                    disabled={busy !== null || !canManage}
                    title={canManage ? '启用群幸运字符' : '仅群主或管理员可修改'}
                    onClick={() => void runEnable()}
                  >
                    {busy === 'enable' ? '正在启用…' : '启用群幸运字符'}
                  </button>
                  {!canManage ? (
                    <span className="weq-lucky-word-perm-hint">仅群主或管理员可修改</span>
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                <LuckyWordCard
                  key={selectedEntry?.word.wordId ?? 'none'}
                  imageSrc={
                    selectedEntry ? luckyWordImageSrc(selectedEntry.word.wordId, cardIndex) : ''
                  }
                  title={
                    selectedEntry?.word.wording ||
                    (selectedEntry ? `幸运字符 #${selectedEntry.word.wordId}` : '还没有幸运字符')
                  }
                  desc={selectedEntry?.word.desc ?? ''}
                  meta={
                    showingEquipped && equipped
                      ? [
                          `${equipped.chosenNick || equipped.chosenUin || '群友'} 在 ${formatTime(equipped.chosenTime) || '未知时间'} 抽中`,
                          `已点亮 ${equipped.lightUp.litCharCount}/${equipped.word.charCount} 个字符`,
                        ]
                      : selectedEntry
                        ? [`字符数 ${selectedEntry.word.charCount}`, '还不是群默认幸运字符']
                        : []
                  }
                  emptyHint="点右上角「抽取」，为这个群抽一个幸运字符。"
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
                        aria-label="幸运字符点亮进度"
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
                      className="weq-set-btn weq-set-btn-primary"
                      disabled={busy !== null || !canManage}
                      title={canManage ? '设为群默认幸运字符' : '仅群主或管理员可修改'}
                      onClick={() => void runEquip()}
                    >
                      {busy === 'equip' ? '正在切换…' : '设为群默认幸运字符'}
                    </button>
                    {!canManage ? (
                      <span className="weq-lucky-word-perm-hint">仅群主或管理员可修改</span>
                    ) : null}
                  </div>
                ) : null}

                {snapshot ? (
                  <div className="weq-lucky-word-setting-row">
                    <button
                      type="button"
                      className="weq-set-btn"
                      disabled={busy !== null || !canManage}
                      title={canManage ? '关闭群幸运字符' : '仅群主或管理员可修改'}
                      onClick={() => void runDisable()}
                    >
                      {busy === 'enable' ? '正在关闭…' : '关闭群幸运字符'}
                    </button>
                    {!canManage ? (
                      <span className="weq-lucky-word-perm-hint">仅群主或管理员可修改</span>
                    ) : null}
                  </div>
                ) : null}

                <h3 className="weq-lucky-word-section-title">
                  群聊全部幸运字符
                  <span>{words.length}</span>
                </h3>
                {words.length > 0 ? (
                  <ul className="weq-lucky-word-list" aria-label="群聊幸运字符列表">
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
                                  ? `默认，点亮 ${lit}/${entry.word.charCount}`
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
                  <p className="weq-lucky-word-status">这个群还没有抽取过幸运字符。</p>
                )}
              </>
            )
          ) : (
            <>
              <LuckyWordCard
                key={selectedCatalogId ?? 'catalog-none'}
                imageSrc={
                  selectedCatalogId ? luckyWordImageSrc(selectedCatalogId, catalogIndex) : ''
                }
                title={
                  catalogGroupWord?.word.wording ||
                  (selectedCatalogId ? `幸运字符 #${selectedCatalogId}` : '点一个幸运字符查看')
                }
                desc={catalogGroupWord?.word.desc ?? ''}
                meta={
                  catalogWord
                    ? [
                        `字符数 ${catalogWord.charCount}`,
                        ...(equipped?.word.wordId === String(catalogWord.id)
                          ? [
                              `群默认，已点亮 ${equipped.lightUp.litCharCount}/${catalogWord.charCount}`,
                            ]
                          : []),
                      ]
                    : []
                }
                emptyHint="未选择幸运字符"
                extra={
                  catalogWord && (
                    <div className="weq-lucky-word-index" role="group" aria-label="预览点亮进度">
                      <span>点亮预览</span>
                      {Array.from(
                        { length: catalogWord.charCount + 1 },
                        (_, progress) => progress,
                      ).map((progress) => (
                        <button
                          type="button"
                          key={progress}
                          aria-pressed={catalogIndex === progress}
                          onClick={() => setCatalogIndex(progress)}
                        >
                          {progress}
                        </button>
                      ))}
                    </div>
                  )
                }
              />
              <h3 className="weq-lucky-word-section-title">
                全部幸运字符
                <span>{luckyWordCatalog.length}</span>
              </h3>
              <ul className="weq-lucky-word-grid" aria-label="全部幸运字符列表">
                {luckyWordCatalog.map((entry) => (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className={`weq-lucky-word-cell${entry.id === selectedCatalogId ? ' is-selected' : ''}`}
                      aria-pressed={entry.id === selectedCatalogId}
                      onClick={() => {
                        setCatalogWord(entry);
                        setCatalogIndex(
                          equipped?.word.wordId === String(entry.id)
                            ? Math.min(entry.charCount, Math.max(0, equipped.lightUp.litCharCount))
                            : entry.charCount,
                        );
                        bodyRef.current?.scrollTo({ top: 0 });
                      }}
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
              </ul>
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
        ) : drawResult === 'limit' ? (
          <div className="weq-lucky-word-draw-overlay" role="dialog" aria-label="抽取结果">
            <div className="weq-lucky-word-draw-card is-result">
              <CalendarClock size={30} aria-hidden />
              <strong>今日抽取次数已用完</strong>
              <p>明天再来试试吧。</p>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                onClick={() => setDrawResult(null)}
              >
                知道了
              </button>
            </div>
          </div>
        ) : drawResult === 'miss' ? (
          <div className="weq-lucky-word-draw-overlay" role="dialog" aria-label="抽取结果">
            <div className="weq-lucky-word-draw-card is-result">
              <Shuffle size={30} aria-hidden />
              <strong>这次没抽中</strong>
              <p>再抽一次试试，可能就中了。</p>
              <div className="weq-lucky-word-draw-actions">
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary"
                  disabled={busy !== null}
                  onClick={() => {
                    setDrawResult(null);
                    void runDraw();
                  }}
                >
                  再试一次
                </button>
                <button type="button" className="weq-set-btn" onClick={() => setDrawResult(null)}>
                  关闭
                </button>
              </div>
            </div>
          </div>
        ) : drawResult ? (
          <div className="weq-lucky-word-draw-overlay" role="dialog" aria-label="抽取结果">
            <div className="weq-lucky-word-draw-card is-result">
              <img
                src={luckyWordImageSrc(drawResult.wordId, drawResult.charCount)}
                alt={drawResult.wording || `幸运字符 #${drawResult.wordId}`}
                referrerPolicy="no-referrer"
              />
              <strong>{drawResult.wording || `幸运字符 #${drawResult.wordId}`}</strong>
              {drawResult.desc ? <p>{drawResult.desc}</p> : null}
              <small className="weq-lucky-word-row-meta">
                <CalendarClock size={12} aria-hidden /> 已加入群聊幸运字符
              </small>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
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
