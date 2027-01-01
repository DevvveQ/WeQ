// @ts-nocheck
/**
 * 输入框工具栏「红包」按钮弹出的面板。
 *
 * **只做前端**：面板收齐「类型 × 金额 / 个数 / 祝福语（口令）」后，把一份
 * {@link RedPacketDraft} 交回上层（`onSend`），由 chatPane → 应用层补会话目标、
 * 走 IPC 下单出码（`hb_pc_pre_pack`）。发不出去会抛出，面板保留已填内容。
 *
 * 可发的类型按会话类型区分（这是服务端口径，也是这个面板唯一的真相）：
 *   - 私聊两档：**等额普通**、**拼手气口令**；私聊只有 1 个领取人，不提供拼手气普通；
 *   - 群聊三档：**等额普通**、**拼手气普通**、**拼手气口令**。
 *
 * 也就是说：口令红包**必然是拼手气**（真机抓包规则）；「拼手气普通」只在群聊出现。
 *
 * 规则：
 *   - 私聊固定 1 个，不显示个数；
 *   - 等额红包填「单个金额」（总金额 = 单个 × 个数）；
 *   - 拼手气红包填「总金额」，且金额（分）必须**大于等于**个数（每人至少 1 分）；
 *   - 口令红包的口令与普通红包的祝福语共用协议侧 f5；
 *   - 祝福语 / 口令默认「恭喜发财」，**直接写在红包封面上**（点封面上的字就能改，
 *     所见即所发）。
 *
 * 下单后会拿到一张二维码：真正付款由手机 QQ 用当前账号拉起支付页，扫码只是回退。
 */

import { AiOutlineRedEnvelope } from '../../lib/reactIcons';
import { useSurfaceRemovalFade } from '../../hooks/useSurfaceRemovalFade';
import { NumericText } from '../../components/NumericText';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import {
  Check,
  Coins,
  Image as ImageIcon,
  ImageOff,
  Images,
  KeyRound,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  SendHorizontal,
  Shuffle,
  UserRound,
  X,
} from 'lucide-react';
import { filterByName } from '../../lib/nameSearch';
import { sortRedPackSkinsNewestFirst } from '../../lib/redPackSkin';
import { resourceUrl, redPackSkinUrl } from '../../lib/resourceUrl';
import { useAddRedPackSkin } from '../../hooks/useAddRedPackSkin';
import { trpc } from '../../trpc/client';
import { cn } from './classNames';

/** 红包类型：等额普通 / 拼手气普通 / 口令（口令的等额或拼手气由会话类型决定）。 */
export type RedPacketKind = 'normal' | 'lucky' | 'password';

/** 面板收集到的红包参数（金额单位统一为**分**）。 */
export type RedPacketDraft = {
  /** 是否拼手气（false = 等额）。 */
  lucky: boolean;
  /** 口令红包的口令；非口令红包为 null。 */
  password: string | null;
  /** 普通 / 拼手气红包的祝福语；口令红包为 null（协议侧与口令共用 f5）。 */
  wishing: string | null;
  /** 红包个数。 */
  totalNum: number;
  /** 总金额，单位分。 */
  totalAmount: number;
};

/** 一档类型：文案 + 这句话是不是拼手气 / 口令。 */
type KindMeta = {
  label: string;
  caption: string;
  lucky: boolean;
  password: boolean;
};

/** 类型文案与语义：口令红包必然是拼手气（真机抓包规则），拼手气普通只在群聊出现。 */
function kindMeta(kind: RedPacketKind): KindMeta {
  switch (kind) {
    case 'lucky':
      return { label: '拼手气普通', caption: '金额随机', lucky: true, password: false };
    case 'password':
      return { label: '拼手气口令', caption: '凭口令随机领', lucky: true, password: true };
    default:
      return { label: '等额普通', caption: '每人金额相同', lucky: false, password: false };
  }
}

/** 元（字符串）→ 分；非法 / 非正数返回 0。 */
function parseAmountYuan(text: string): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

/** 分 → 元，保留两位。 */
function formatFen(fen: number): string {
  return (fen / 100).toFixed(2);
}

/** 金额输入清洗：只留数字与一个小数点，小数最多两位。 */
function sanitizeAmount(text: string): string {
  const next = text.replace(/[^\d.]/g, '');
  const dot = next.indexOf('.');
  if (dot === -1) return next;
  return `${next.slice(0, dot + 1)}${next
    .slice(dot + 1)
    .replace(/\./g, '')
    .slice(0, 2)}`;
}

/** 私聊两档：等额普通 / 拼手气口令。 */
const PRIVATE_KINDS: RedPacketKind[] = ['normal', 'password'];
/** 群聊三档：等额普通 / 拼手气普通 / 拼手气口令。 */
const GROUP_KINDS: RedPacketKind[] = ['normal', 'lucky', 'password'];

/** 封面上的字自动长高：一行祝福语不空转，长口令换行后也不会被截断。 */
function autoGrow(el: HTMLTextAreaElement): void {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

/** 红包封面目录的一张卡片（与 `account.redpack.catalog` 返回值一致）。 */
type RedPackCoverSkin = {
  id: number;
  name: string;
  variants: string[];
  jumpText?: string;
  jumpUrl?: string;
  validity?: string;
  expiresAt?: number;
  active?: number;
};

type CoverVariant = 'preview' | 'image' | 'popup' | 'background';

/** 卡片优先用的图字段顺序：封面 → 原始竖版 → 弹层 → 背景。 */
const COVER_VARIANT_ORDER: CoverVariant[] = ['preview', 'image', 'popup', 'background'];

type SelectedCover = { id: number; name: string; variant: CoverVariant };

/** 从封面目录卡片的可用字段里挑主图字段；全缺返回 null。 */
function pickCoverVariant(variants: readonly string[]): CoverVariant | null {
  return COVER_VARIANT_ORDER.find((variant) => variants.includes(variant)) ?? null;
}

/** 选择界面里的一张 2:3 封面卡片，图挂了就退成占位图标，不裂图。 */
function CoverCard({
  name,
  src,
  active,
  onSelect,
  onAdd,
  adding = false,
  added = false,
}: {
  name: string;
  src: string;
  active: boolean;
  onSelect: () => void;
  onAdd?: () => void;
  adding?: boolean;
  added?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);

  return (
    <div className={cn('redpacket-cover-card-wrap')}>
      <button
        type="button"
        className={cn('redpacket-cover-card', active && 'is-active')}
        aria-pressed={active}
        aria-label={name}
        title={name}
        onClick={onSelect}
      >
        <span className={cn('redpacket-cover-card-media')}>
          {src && !failed ? (
            <img
              className={cn('redpacket-cover-card-img')}
              src={src}
              alt={`${name} 红包封面`}
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={() => setFailed(true)}
            />
          ) : (
            <span className={cn('redpacket-cover-card-empty')} aria-hidden>
              {failed ? (
                <ImageOff size={16} strokeWidth={1.8} />
              ) : (
                <ImageIcon size={16} strokeWidth={1.8} />
              )}
            </span>
          )}
        </span>
        <span className={cn('redpacket-cover-card-name')}>{name}</span>
        {active ? (
          <span className={cn('redpacket-cover-card-check')} aria-hidden>
            <Check size={11} strokeWidth={3} />
          </span>
        ) : null}
      </button>
      {onAdd ? (
        <button
          type="button"
          className={cn('redpacket-cover-card-add', adding && 'is-busy', added && 'is-added')}
          title={added ? '已添加到账号' : '添加到账号'}
          aria-label={added ? `${name} 已添加到账号` : `添加 ${name} 到账号`}
          disabled={adding || added}
          onClick={onAdd}
        >
          {adding ? (
            <Loader2 size={12} strokeWidth={2.4} className={cn('weq-gap-spin')} />
          ) : added ? (
            <Check size={12} strokeWidth={2.6} />
          ) : (
            <Plus size={12} strokeWidth={2.4} />
          )}
        </button>
      ) : null}
    </div>
  );
}

export function RedPacketPanel({
  panelRef,
  group,
  disabled,
  disabledHint,
  passwords,
  passwordsLoading,
  onReloadPasswords,
  onSend,
  onClose,
}: {
  panelRef?: RefObject<HTMLDivElement | null>;
  /** 群聊：三档类型 + 个数；私聊：两档类型，固定 1 个。 */
  group: boolean;
  /** QQ 未在线 / 完全离线等：面板照常填，只是发不出去。 */
  disabled: boolean;
  disabledHint: string;
  /** 口令候选池（来自服务端 SsoGetToken）。 */
  passwords: string[];
  passwordsLoading: boolean;
  onReloadPasswords: () => void;
  onSend: (draft: RedPacketDraft) => Promise<void>;
  onClose: () => void;
}) {
  // 先挑类型（口令 / 拼手气只在各自会话里出现），再填参数。
  const [kind, setKind] = useState<RedPacketKind>('normal');
  const [password, setPassword] = useState('');
  // QQ 默认祝福语；改掉会原样写进 f5。
  const [wishing, setWishing] = useState('恭喜发财');
  const [amount, setAmount] = useState('');
  const [count, setCount] = useState('1');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  // 封面选择：只影响发送面板的预览，不写入 `hb_pc_pre_pack`（协议暂无封面字段）。
  const [selectedCover, setSelectedCover] = useState<SelectedCover | null>(null);
  const [brokenCoverId, setBrokenCoverId] = useState<number | null>(null);
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [coverKeyword, setCoverKeyword] = useState('');
  const [coverMineOnly, setCoverMineOnly] = useState(false);

  const coverQuery = trpc.account.redpack.catalog.useQuery(
    { keyword: coverKeyword.trim() },
    {
      staleTime: 5 * 60_000,
      retry: false,
      enabled: coverPickerOpen && !coverMineOnly,
    },
  );
  const ownedCoverQuery = trpc.account.redpack.owned.useQuery(undefined, {
    staleTime: 30_000,
    retry: false,
    enabled: coverPickerOpen && coverMineOnly,
  });
  const {
    add: addRedPackSkin,
    pendingIds: addingCoverIds,
    addedIds: addedCoverIds,
  } = useAddRedPackSkin();
  const catalogSkins = useMemo(
    () => sortRedPackSkinsNewestFirst((coverQuery.data?.skins ?? []) as RedPackCoverSkin[]),
    [coverQuery.data?.skins],
  );
  const ownedSkins = useMemo(
    () => sortRedPackSkinsNewestFirst((ownedCoverQuery.data?.skins ?? []) as RedPackCoverSkin[]),
    [ownedCoverQuery.data?.skins],
  );
  const coverSkins = useMemo(
    () =>
      sortRedPackSkinsNewestFirst(
        coverMineOnly
          ? filterByName(ownedSkins, coverKeyword.trim(), (skin) => [skin.name])
          : catalogSkins,
      ),
    [coverMineOnly, ownedSkins, catalogSkins, coverKeyword],
  );
  const coverLoading = coverMineOnly
    ? Boolean(ownedCoverQuery.isLoading || ownedCoverQuery.isInitialLoading)
    : Boolean(coverQuery.isLoading || coverQuery.isInitialLoading);
  const coverError = coverMineOnly ? ownedCoverQuery.error : coverQuery.error;

  const kinds = group ? GROUP_KINDS : PRIVATE_KINDS;
  // 面板不重挂就切会话（私聊 → 群）时，把私聊里不存在的「拼手气」落回等额普通。
  const activeKind: RedPacketKind = kinds.includes(kind) ? kind : 'normal';
  const meta = useMemo(() => kindMeta(activeKind), [activeKind]);
  const { lucky, password: passwordOn } = meta;

  const totalNum = group ? Number(count) : 1;
  const countOk = Number.isInteger(totalNum) && totalNum >= 1;
  const amountFen = parseAmountYuan(amount);
  // 等额红包填单个金额 → 总额 = 单个 × 个数；拼手气直接填总额。
  const totalAmount = lucky ? amountFen : amountFen * (countOk ? totalNum : 0);

  let problem = '';
  if (amountFen <= 0) {
    problem = '请输入金额';
  } else if (group && !countOk) {
    problem = '个数至少 1';
  } else if (group && totalNum > 100) {
    problem = '个数最多 100';
  } else if (lucky && totalAmount < totalNum) {
    problem = '总金额不能少于个数（每人至少 1 分）';
  } else if (passwordOn && password.trim() === '') {
    problem = '请输入口令';
  }

  const canSend = !disabled && !sending && problem === '';

  // 摘要：把「合计 / 每个 / 规则」摊开来，参数少的时候左栏也不会空荡。
  const summaryNote = passwordOn
    ? `${totalNum} 个，凭口令领取，每人随机`
    : lucky
      ? `${totalNum} 个，每人随机，至少 1 分`
      : group
        ? `单个 ¥${formatFen(amountFen)} × ${totalNum} 个`
        : '1 个，金额固定';

  function stepCount(delta: number): void {
    const current = Number.isInteger(Number(count)) ? Number(count) : 1;
    const next = Math.min(100, Math.max(1, current + delta));
    setCount(String(next));
  }

  async function submit(): Promise<void> {
    if (!canSend) return;
    setSending(true);
    setError('');
    try {
      await onSend({
        lucky,
        password: passwordOn ? password.trim() : null,
        wishing: passwordOn ? null : wishing.trim() || null,
        totalNum,
        totalAmount,
      });
    } catch (e) {
      // 下单失败（服务端拒绝 / 未在线）：面板留着已填内容，把原因写在底栏。
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }

  // ── 预览 / 祝福语输入 ──
  // 封面图直接当输入位：字就写在封面正中，改字即改封面（所见即所发）。
  const coverText = passwordOn ? password : wishing;
  const coverPlaceholder = passwordOn ? '输入口令' : '恭喜发财';
  const defaultCoverSrc = resourceUrl(
    'img',
    passwordOn ? 'redbag-password.svg' : 'redbag-default.svg',
  );
  // 自定义封面优先；图挂了就自动回退当前类型的默认封面，但仍然记住选过的名字。
  const coverFailed = selectedCover !== null && brokenCoverId === selectedCover.id;
  const usingCustomCover = selectedCover !== null && !coverFailed;
  const coverSrc = usingCustomCover
    ? redPackSkinUrl(selectedCover.id, selectedCover.variant)
    : defaultCoverSrc;

  // 切换类型时封面上的字会换成另一个字段（祝福语 ↔ 口令），不经过 onChange，
  // 所以补一个跟着字走的 effect；输入时 onChange 里那次重算负责**立刻**反馈。
  const coverRef = useRef<HTMLTextAreaElement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useSurfaceRemovalFade(rootRef);
  useEffect(() => {
    if (coverRef.current) autoGrow(coverRef.current);
  }, [coverText, coverPlaceholder]);

  // 换了一张封面就重新给自定义图一次加载机会；同张图加载失败后再选它也会重置。
  const selectedCoverId = selectedCover?.id ?? null;
  useEffect(() => {
    setBrokenCoverId(null);
  }, [selectedCoverId]);

  // 选择界面开着时，Escape 只关选择界面：用 window 捕获阶段拦住，别让
  // chatPane 的 document keydown 顺手把整个红包面板也关了。
  useEffect(() => {
    if (!coverPickerOpen) return;
    function closePickerOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setCoverPickerOpen(false);
    }
    window.addEventListener('keydown', closePickerOnEscape, true);
    return () => window.removeEventListener('keydown', closePickerOnEscape, true);
  }, [coverPickerOpen]);

  function openCoverPicker(): void {
    setCoverKeyword('');
    setCoverMineOnly(false);
    setCoverPickerOpen(true);
  }

  function chooseCover(skin: RedPackCoverSkin | null): void {
    if (!skin) {
      setSelectedCover(null);
      setBrokenCoverId(null);
      setCoverPickerOpen(false);
      return;
    }
    const variant = pickCoverVariant(skin.variants);
    if (!variant) return;
    setSelectedCover({ id: skin.id, name: skin.name, variant });
    setBrokenCoverId(null);
    setCoverPickerOpen(false);
  }

  const selectedCoverLabel = selectedCover
    ? coverFailed
      ? `${selectedCover.name} · 加载失败`
      : selectedCover.name
    : '默认封面';

  return (
    <div
      className={cn('redpacket-panel', coverPickerOpen && 'is-cover-open')}
      ref={(node) => {
        rootRef.current = node;
        if (panelRef) panelRef.current = node;
      }}
      role="dialog"
      aria-label="发红包"
    >
      <header className={cn('redpacket-head')}>
        <span className={cn('redpacket-head-title')}>
          <AiOutlineRedEnvelope size={14} aria-hidden />
          红包
        </span>
        <span className={cn('redpacket-head-kind')}>{meta.label}</span>
        <button
          type="button"
          className={cn('redpacket-close')}
          title="关闭"
          aria-label="关闭"
          onClick={onClose}
        >
          <X size={15} strokeWidth={2.4} />
        </button>
      </header>

      <div className={cn('redpacket-body')}>
        {/* 左：类型 → 金额 / 个数 → 明细摘要 →（口令的候选池） */}
        <div className={cn('redpacket-form')}>
          {/* 类型是第一步：先挑类型，口令 / 拼手气才有意义。 */}
          <div className={cn('redpacket-seg')} role="radiogroup" aria-label="红包类型">
            {kinds.map((item) => {
              const itemMeta = kindMeta(item);
              return (
                <button
                  key={item}
                  type="button"
                  className={cn('redpacket-seg-btn', activeKind === item && 'is-active')}
                  role="radio"
                  aria-checked={activeKind === item}
                  onClick={() => setKind(item)}
                >
                  <span className={cn('redpacket-seg-label')}>{itemMeta.label}</span>
                  <span className={cn('redpacket-seg-caption')}>{itemMeta.caption}</span>
                </button>
              );
            })}
          </div>

          <div className={cn('redpacket-row', !group && 'redpacket-row--single')}>
            <label className={cn('redpacket-field')}>
              <span className={cn('redpacket-field-label')}>
                {lucky ? '总金额' : group ? '单个金额' : '金额'}
              </span>
              <div className={cn('redpacket-input-wrap', 'redpacket-input-wrap--amount')}>
                <span className={cn('redpacket-input-cny')}>¥</span>
                <input
                  className={cn('redpacket-input')}
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amount}
                  onChange={(event) => setAmount(sanitizeAmount(event.target.value))}
                />
              </div>
            </label>

            {/* 群聊才选个数；私聊固定 1 个。 */}
            {group ? (
              <div className={cn('redpacket-field')}>
                <span className={cn('redpacket-field-label')}>个数</span>
                <div className={cn('redpacket-stepper')}>
                  <button
                    type="button"
                    className={cn('redpacket-step')}
                    title="减一"
                    disabled={Number(count) <= 1}
                    onClick={() => stepCount(-1)}
                  >
                    <Minus size={14} strokeWidth={2.4} />
                  </button>
                  <input
                    className={cn('redpacket-count')}
                    inputMode="numeric"
                    value={count}
                    onChange={(event) => setCount(event.target.value.replace(/[^\d]/g, ''))}
                    onBlur={() => {
                      const n = Number(count);
                      if (!Number.isInteger(n) || n < 1) setCount('1');
                    }}
                  />
                  <button
                    type="button"
                    className={cn('redpacket-step')}
                    title="加一"
                    disabled={Number(count) >= 100}
                    onClick={() => stepCount(1)}
                  >
                    <Plus size={14} strokeWidth={2.4} />
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* 明细摘要：金额还没填时当占位，填了就把「合计 / 规则」摊平说清楚。 */}
          <div
            className={cn(
              'redpacket-summary',
              amountFen > 0 && 'is-ready',
              lucky && amountFen > 0 && totalAmount < totalNum && 'is-invalid',
            )}
          >
            <Coins size={15} strokeWidth={2} aria-hidden />
            <div className={cn('redpacket-summary-body')}>
              {amountFen > 0 ? (
                <>
                  <strong className={cn('redpacket-summary-amount')}>
                    合计 ¥
                    <span className="weq-number weq-number-inherit">{formatFen(totalAmount)}</span>
                  </strong>
                  <span className={cn('redpacket-summary-note')}>
                    <NumericText>{summaryNote}</NumericText>
                  </span>
                </>
              ) : (
                <span className={cn('redpacket-summary-note')}>填好金额后，这里会列出红包明细</span>
              )}
            </div>
          </div>

          {/* 口令的候选池：只在口令这一档出现，选一条即填进封面。 */}
          {passwordOn ? (
            <div className={cn('redpacket-password-box')}>
              <div className={cn('redpacket-password-head')}>
                <span className={cn('redpacket-field-label')}>候选口令</span>
                <button
                  type="button"
                  className={cn('redpacket-reload')}
                  title="换一批口令"
                  aria-label="换一批口令"
                  onClick={onReloadPasswords}
                >
                  <RefreshCw
                    size={13}
                    strokeWidth={2.2}
                    className={cn(passwordsLoading && 'weq-gap-spin')}
                  />
                  换一批
                </button>
              </div>
              {passwords.length > 0 ? (
                <div className={cn('redpacket-chips')} role="listbox" aria-label="候选口令">
                  {passwords.slice(0, 8).map((item) => (
                    <button
                      key={item}
                      type="button"
                      className={cn('redpacket-chip', password === item && 'is-active')}
                      role="option"
                      aria-selected={password === item}
                      title={item}
                      onClick={() => setPassword(item)}
                    >
                      <Shuffle size={11} strokeWidth={2.2} aria-hidden />
                      {item}
                    </button>
                  ))}
                </div>
              ) : (
                <div className={cn('redpacket-password-empty')}>
                  <KeyRound size={13} strokeWidth={2.1} aria-hidden />
                  <span>没有取到候选口令，可以直接在右边封面上手写。</span>
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* 右：封面即输入位 —— 祝福语 / 口令直接写在红包正中，改字即改封面。 */}
        <aside className={cn('redpacket-preview')} aria-label="红包预览">
          <div
            className={cn('redpacket-cover', passwordOn && 'is-password')}
            data-cover={usingCustomCover ? 'custom' : 'default'}
          >
            <img
              className={cn('redpacket-cover-img')}
              src={coverSrc}
              alt={usingCustomCover ? `${selectedCover.name} 红包封面` : ''}
              draggable={false}
              onError={() => {
                if (selectedCover && brokenCoverId !== selectedCover.id)
                  setBrokenCoverId(selectedCover.id);
              }}
            />
            <span className={cn('redpacket-cover-kind')}>{meta.label}</span>
            <textarea
              className={cn('redpacket-cover-input')}
              placeholder={coverPlaceholder}
              maxLength={60}
              rows={1}
              value={coverText}
              ref={(node) => {
                coverRef.current = node;
                if (node) autoGrow(node);
              }}
              onChange={(event) => {
                autoGrow(event.currentTarget);
                if (passwordOn) setPassword(event.target.value);
                else setWishing(event.target.value);
              }}
              onFocus={(event) => autoGrow(event.currentTarget)}
              // 祝福语是封面上的一段字，不是多段文本：回车不当换行用。
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
              }}
            />
          </div>
          <button
            type="button"
            className={cn('redpacket-cover-change')}
            title="选择封面"
            aria-label="选择封面"
            aria-haspopup="dialog"
            aria-expanded={coverPickerOpen}
            onClick={openCoverPicker}
          >
            <Images size={13} strokeWidth={2.1} aria-hidden />
            选择封面
          </button>
          <p
            className={cn('redpacket-cover-current', coverFailed && 'is-broken')}
            title={selectedCover?.name}
          >
            {selectedCoverLabel}
          </p>
          <p className={cn('redpacket-cover-hint')}>
            {passwordOn ? '口令就写在封面这行字里' : '封面上的字可以直接点着改'}
          </p>
        </aside>
      </div>

      <footer className={cn('redpacket-foot')}>
        <span
          className={cn('redpacket-hint', (problem || error) && !disabled && 'is-error')}
          title={error || undefined}
        >
          {disabled
            ? disabledHint
            : sending
              ? '下单中…'
              : problem || error || '下单后用手机 QQ 完成支付'}
        </span>
        <button
          type="button"
          className={cn('redpacket-btn', 'primary')}
          title={disabled ? disabledHint : problem || error || '发红包'}
          disabled={!canSend}
          onClick={() => void submit()}
        >
          <SendHorizontal size={13} strokeWidth={2.2} />
          发红包
        </button>
      </footer>

      {/* 紧凑封面选择层：始终留在面板根节点内，外部点击（chatPane）仍按原逻辑收起。 */}
      {coverPickerOpen ? (
        <div
          className={cn('redpacket-cover-layer')}
          onPointerDown={(event) => {
            if (event.target !== event.currentTarget) return;
            event.stopPropagation();
            setCoverPickerOpen(false);
          }}
        >
          <div
            className={cn('redpacket-cover-sheet')}
            role="dialog"
            aria-modal="true"
            aria-label="选择封面"
          >
            <div className={cn('redpacket-cover-picker-head')}>
              <span className={cn('redpacket-cover-picker-title')}>
                <Images size={14} strokeWidth={2.1} aria-hidden />
                选择封面
              </span>
              <button
                type="button"
                className={cn('redpacket-cover-scope', coverMineOnly && 'is-active')}
                aria-pressed={coverMineOnly}
                title={coverMineOnly ? '返回全部封面' : '只看我拥有的红包封面'}
                onClick={() => setCoverMineOnly((current) => !current)}
              >
                <UserRound size={12} strokeWidth={2.2} aria-hidden />
                我的封面
              </button>
              <button
                type="button"
                className={cn('redpacket-cover-close')}
                title="关闭"
                aria-label="关闭选择封面"
                onClick={() => setCoverPickerOpen(false)}
              >
                <X size={14} strokeWidth={2.4} />
              </button>
            </div>

            <label className={cn('redpacket-cover-search')}>
              <Search size={13} strokeWidth={2.1} aria-hidden />
              <input
                className={cn('redpacket-cover-search-input')}
                type="search"
                value={coverKeyword}
                placeholder="搜索封面名称"
                aria-label="搜索封面"
                maxLength={64}
                onChange={(event) => setCoverKeyword(event.target.value)}
              />
              {coverKeyword ? (
                <button
                  type="button"
                  className={cn('redpacket-cover-search-clear')}
                  title="清空搜索"
                  aria-label="清空搜索"
                  onClick={() => setCoverKeyword('')}
                >
                  <X size={12} strokeWidth={2.4} />
                </button>
              ) : null}
            </label>

            <div className={cn('redpacket-cover-list')}>
              {coverLoading ? (
                <div className={cn('redpacket-cover-grid')} role="status" aria-label="正在加载封面">
                  {[0, 1, 2, 3, 4, 5].map((index) => (
                    <div className={cn('redpacket-cover-skel')} key={index} aria-hidden />
                  ))}
                </div>
              ) : coverError ? (
                <div className={cn('redpacket-cover-state')} role="alert">
                  <ImageOff size={22} strokeWidth={1.7} aria-hidden />
                  <strong>{coverMineOnly ? '我的红包封面读不出来' : '封面目录读不出来'}</strong>
                  <span>
                    {coverError instanceof Error ? coverError.message : String(coverError)}
                  </span>
                  <button
                    type="button"
                    className={cn('redpacket-cover-state-btn')}
                    onClick={() => {
                      if (coverMineOnly) void ownedCoverQuery.refetch?.();
                      else void coverQuery.refetch?.();
                    }}
                  >
                    <RefreshCw size={12} strokeWidth={2.2} aria-hidden />
                    重试
                  </button>
                </div>
              ) : (
                <>
                  {coverSkins.length === 0 ? (
                    <div className={cn('redpacket-cover-state', 'is-empty')}>
                      <ImageOff size={22} strokeWidth={1.7} aria-hidden />
                      <strong>
                        {coverKeyword.trim()
                          ? '没有匹配的封面'
                          : coverMineOnly
                            ? '还没有红包封面'
                            : '封面目录是空的'}
                      </strong>
                      <span>
                        {coverKeyword.trim()
                          ? '换个关键词试试，或者清空搜索。'
                          : coverMineOnly
                            ? '先切回全部封面，挑一张喜欢的添加到账号吧。'
                            : '先用默认封面也可以。'}
                      </span>
                      {coverKeyword.trim() ? (
                        <button
                          type="button"
                          className={cn('redpacket-cover-state-btn')}
                          onClick={() => setCoverKeyword('')}
                        >
                          清空搜索
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  <div className={cn('redpacket-cover-grid')}>
                    <CoverCard
                      name="默认封面"
                      src={defaultCoverSrc}
                      active={selectedCover === null}
                      onSelect={() => chooseCover(null)}
                    />
                    {coverSkins.map((skin) => {
                      const variant = pickCoverVariant(skin.variants);
                      if (!variant) return null;
                      return (
                        <CoverCard
                          key={skin.id}
                          name={skin.name}
                          src={redPackSkinUrl(skin.id, variant)}
                          active={selectedCover?.id === skin.id}
                          onSelect={() => chooseCover(skin)}
                          onAdd={coverMineOnly ? undefined : () => void addRedPackSkin(skin)}
                          adding={addingCoverIds.has(skin.id)}
                          added={addedCoverIds.has(skin.id)}
                        />
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <div className={cn('redpacket-cover-picker-foot')}>
              <span className={cn('redpacket-cover-picker-current')} title={selectedCover?.name}>
                当前：{selectedCover ? selectedCover.name : '默认封面'}
              </span>
              <button
                type="button"
                className={cn('redpacket-cover-reset')}
                disabled={!selectedCover}
                onClick={() => chooseCover(null)}
              >
                恢复默认
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
