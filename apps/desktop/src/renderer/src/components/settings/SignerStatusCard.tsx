import * as timeFormat from '@weq/time';
/**
 * 设置 → 诊断工具 → 「签名器」卡片。
 *
 * QQ 在线能力发包要借 QQ `wrapper.node` 里的 VM / sign core 算 `SecSign`。两个入口
 * 的 RVA 随 QQ 版本变化，扫一次要 2.5–3 秒（140–200 MB 的模块），所以 WeQ 在
 * 启动期就把结果按「版本 + 文件 hash」缓存下来，命中时只 dlopen + 校验。
 *
 * 这块只做三件事：把状态摊开给用户看、说明当前走的是哪条签名路径、给一个手动的
 * 「重新扫描」。真正的扫描逻辑都在主进程（`bootstrap.signerStatus` / `rescanSigner`）。
 */

import { useState, type ReactElement } from 'react';
import type { QqSigningMode } from '@weq/platform';
import { formatQqRuntimeModuleIssue } from '@weq/platform/runtime-module-issue';
import {
  ChevronRight,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
} from 'lucide-react';
import { trpc } from '../../trpc/client';
import { IS_WEB } from '../../lib/target.shared';
import { useQQAutoRefresh } from '../../hooks/useQQAutoRefresh';
import { AnimatedDetails } from '../AnimatedDetails';
import { SegmentedControl } from '../SegmentedControl';
import { Card, Row } from './controls';
import '../../styles/signer-status.css';

/** ISO → 「2026-10-16 08:39」本地时间；无效返回 null。 */
function fmtDateTime(ms: number | null | undefined): string | null {
  return ms ? timeFormat.formatDateTime(ms) || null : null;
}

function fmtRva(rva: number | null | undefined): string {
  return typeof rva === 'number' ? `0x${rva.toString(16)}` : '未定位';
}

function SignerRvas({
  data,
}: {
  data?: { signCoreRva: number | null; vmRva: number | null; vmKind: string | null };
}) {
  return (
    <>
      <dt>sign_core RVA</dt>
      <dd className="weq-number">{fmtRva(data?.signCoreRva)}</dd>
      <dt>VM RVA</dt>
      <dd className="weq-number">
        {fmtRva(data?.vmRva)}
        {data?.vmKind ? `（${data.vmKind}）` : ''}
      </dd>
    </>
  );
}

export function QqSigningSettingsCard({ mode }: { mode?: QqSigningMode }) {
  const status = trpc.bootstrap.signerStatus.useQuery(undefined, useQQAutoRefresh(true));
  const utils = trpc.useUtils();
  const save = trpc.bootstrap.setQqSigningMode.useMutation({
    onSuccess: (mode) => {
      utils.bootstrap.getSettings.setData(undefined, (current) =>
        current ? { ...current, qqSigningMode: mode } : current,
      );
    },
  });

  return (
    <Card
      title="QQ 协议签名"
      icon={<ShieldCheck size={15} strokeWidth={1.8} />}
      resetId="qq-signing"
    >
      <Row
        settingId="qq-signing-mode"
        label="签名方式"
        desc={
          status.data?.safeMode
            ? '安全模式下暂停签名。修改后请正常重启 WeQ 以应用设置。'
            : '用于 WeQ 借用的 QQ 会话。已在线的账号会在下次刷新会话时应用。'
        }
        control={
          <SegmentedControl<QqSigningMode>
            label="签名方式"
            value={mode ?? 'vm'}
            disabled={mode === undefined || save.isPending}
            onChange={(mode) => save.mutate({ mode })}
            options={[
              { value: 'vm', label: 'VM' },
              { value: 'sign_core', label: 'sign_core' },
            ]}
          />
        }
      />
      <dl className="weq-signer-kv" aria-busy={status.isLoading}>
        <SignerRvas data={status.data} />
      </dl>
      {status.data?.runtimeIssue && (
        <p className="weq-set-note weq-set-note-warn" role="status">
          <ShieldAlert size={14} strokeWidth={1.8} aria-hidden />{' '}
          {formatQqRuntimeModuleIssue(status.data.runtimeIssue)}
        </p>
      )}
      {!status.data?.runtimeIssue && status.data?.state === 'stale' && (
        <p className="weq-set-note">当前显示上次扫描的 RVA。</p>
      )}
      {save.error && (
        <p className="weq-set-note weq-set-note-warn" role="alert">
          {save.error.message}
        </p>
      )}
      {status.error && (
        <p className="weq-set-note weq-set-note-warn" role="alert">
          {status.error.message}
        </p>
      )}
    </Card>
  );
}

/** 缓存状态 → 一行总结 + 图标。 */
function summarize(status: {
  state: 'hit' | 'stale' | 'missing';
  signCoreRva: number | null;
  vmRva: number | null;
  pathUsed: string | null;
}): { icon: ReactElement; text: string; tone: string } {
  if (status.state === 'missing' || status.signCoreRva === null)
    return {
      icon: <ShieldQuestion size={16} strokeWidth={1.8} aria-hidden />,
      text: '还没扫描过这个版本；启动时会自动扫，也可以点「重新扫描」。',
      tone: 'muted',
    };
  if (status.state === 'stale')
    return {
      icon: <ShieldQuestion size={16} strokeWidth={1.8} aria-hidden />,
      text: 'wrapper.node 已经变化（QQ 更新过），缓存失效，需要重新扫描。',
      tone: 'warn',
    };
  if (status.vmRva === null)
    return {
      icon: <ShieldAlert size={16} strokeWidth={1.8} aria-hidden />,
      text: '已定位 sign_core。选择 VM 签名时会回退到 sign_core。',
      tone: 'warn',
    };
  return {
    icon: <ShieldCheck size={16} strokeWidth={1.8} aria-hidden />,
    text: '已定位 sign_core 与 VM。可在「能力档位」选择签名方式。',
    tone: 'ok',
  };
}

export function SignerStatusCard(): ReactElement {
  const autoRefresh = useQQAutoRefresh(true);
  const status = trpc.bootstrap.signerStatus.useQuery(undefined, autoRefresh);
  const rescan = trpc.bootstrap.rescanSigner.useMutation();
  const [error, setError] = useState('');
  const restartQq = trpc.bootstrap.restartQq.useMutation({
    onSuccess: () => {
      setError('');
      void status.refetch();
    },
    onError: (err) => setError(err.message),
  });

  const data = status.data;
  const runtimeIssue = data?.runtimeIssue ?? null;
  const busy = status.isLoading || rescan.isPending || restartQq.isPending;
  const warmup = rescan.data?.warmup ?? data?.warmup ?? null;
  const summary = data && !runtimeIssue ? summarize(data) : null;

  async function onRescan(): Promise<void> {
    setError('');
    try {
      await rescan.mutateAsync();
      await status.refetch();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (data?.safeMode)
    return (
      <Card
        title="签名器（wrapper.node）"
        icon={<ShieldCheck size={15} strokeWidth={1.8} />}
        settingId="signer-status"
      >
        <p className="weq-set-note">安全模式下暂停签名器预热和扫描。正常重启 WeQ 后可重新扫描。</p>
      </Card>
    );

  const version = data?.version || runtimeIssue?.runningVersion || null;
  const actions = runtimeIssue ? (
    <>
      {!IS_WEB ? (
        <button
          type="button"
          className="weq-set-btn weq-set-btn-primary"
          disabled={busy}
          onClick={() => {
            setError('');
            restartQq.mutate();
          }}
        >
          <RefreshCw
            size={14}
            strokeWidth={1.8}
            aria-hidden
            className={restartQq.isPending ? 'weq-spin' : undefined}
          />
          {restartQq.isPending ? '正在重启 QQ…' : '重启 QQ'}
        </button>
      ) : null}
      <button
        type="button"
        className="weq-set-btn weq-set-btn-soft"
        disabled={busy}
        onClick={() => {
          setError('');
          void status.refetch();
        }}
      >
        重新检查
      </button>
    </>
  ) : (
    <button
      type="button"
      className="weq-set-btn weq-set-btn-soft"
      disabled={busy}
      onClick={() => void onRescan()}
      title="重新定位 sign core 与 VM（命中缓存时只做加载校验）"
    >
      <RefreshCw
        size={14}
        strokeWidth={1.8}
        aria-hidden
        className={busy ? 'weq-spin' : undefined}
      />
      {busy ? '扫描中…' : '重新扫描'}
    </button>
  );

  return (
    <Card
      title="签名器（wrapper.node）"
      icon={<ShieldCheck size={15} strokeWidth={1.8} />}
      settingId="signer-status"
      action={actions}
    >
      {runtimeIssue ? (
        <p className="weq-set-note weq-set-note-warn" role="status">
          <ShieldAlert size={16} strokeWidth={1.8} aria-hidden />{' '}
          {formatQqRuntimeModuleIssue(runtimeIssue)}
        </p>
      ) : summary ? (
        <p className={`weq-set-note${summary.tone === 'warn' ? ' weq-set-note-warn' : ''}`}>
          {summary.icon}{' '}
          {version ? (
            <>
              QQ <span className="weq-number">{version}</span> ·{' '}
            </>
          ) : null}
          {summary.text}
        </p>
      ) : null}

      {runtimeIssue && IS_WEB ? (
        <p className="weq-set-note" role="status">
          请在电脑端重启 QQ 后重新检查。
        </p>
      ) : null}

      {data && !data.supported ? (
        <p className="weq-set-note weq-set-note-warn">
          <Info size={12} strokeWidth={1.9} aria-hidden /> 当前内置组件不支持预热接口（较早的 native
          构建）；签名时仍会现场扫描，只是慢一些。跑一次 <code>pnpm native:fetch</code> 更新即可。
        </p>
      ) : null}

      {warmup && warmup.outcome === 'failed' ? (
        <p className="weq-set-note weq-set-note-warn">
          <Info size={12} strokeWidth={1.9} aria-hidden /> 上次扫描失败：
          {warmup.error ?? '未知原因'}
        </p>
      ) : null}

      {error ? <p className="weq-set-note weq-set-note-warn">{error}</p> : null}

      <AnimatedDetails className="weq-disclosure-rows">
        <summary className="weq-disclosure-summary">
          <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden />
          路径与偏移详情
        </summary>
        <dl className="weq-signer-kv">
          <dt>QQ 版本</dt>
          <dd>{version ? <span className="weq-number">{version}</span> : '未知'}</dd>
          <dt>文件</dt>
          <dd
            className="weq-signer-path"
            title={data?.wrapperPath ?? runtimeIssue?.mappedPath ?? ''}
          >
            {data?.wrapperPath ?? runtimeIssue?.mappedPath ?? '未找到 wrapper.node'}
          </dd>
          <dt>SHA-256</dt>
          <dd className="weq-number">
            {data?.sha256 ? `${data.sha256.slice(0, 16)}…${data.sha256.slice(-8)}` : '—'}
          </dd>
          <SignerRvas data={data} />
          <dt>上次确认</dt>
          <dd className="weq-number">{fmtDateTime(data?.verifiedAt) ?? '—'}</dd>
        </dl>
      </AnimatedDetails>
    </Card>
  );
}
