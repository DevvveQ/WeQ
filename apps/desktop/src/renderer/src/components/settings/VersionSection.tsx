import * as timeFormat from '@weq/time';
/**
 * 设置 → 版本.
 *
 * 从「全局设置」里独立出来的一屏，集中放**与版本有关**的东西：
 *   - WeQ 版本 + Electron / Chrome / Node 运行时版本
 *   - 内置 native 组件（`nt_helper.node`）的构建时间 / 过期时间 / 剩余时间
 *   - 软件更新（检查 / 下载 / 安装）
 *
 * native 构建信息直接来自二进制自报的 `getBuildInfo()`（`bootstrap.getNativeBuildInfo`），
 * 读取前校验文件来源和密封，跳过业务初始化，过期时仍可显示截止时间。
 * **有效期天数不在前端定义**：这里只展示后端报出的时间戳并算剩余天数。
 */

import { useState, type ReactElement } from 'react';
import { Boxes, Info, Lock, RefreshCw, Shield, ShieldCheck } from 'lucide-react';
import { NumericText } from '../NumericText';
import { trpc } from '../../trpc/client';
import { useQQAutoRefresh } from '../../hooks/useQQAutoRefresh';
import { Card, SectionHeader } from './controls';
import { UpdateCard } from './UpdateCard';
import logoUrl from '@resources/brand/logo.png';
import '../../styles/native-protection.css';

/** ISO → 「2026-10-16 08:39」本地时间；无效返回 null。 */
function fmtDateTime(iso: string | null | undefined): string | null {
  return iso ? timeFormat.formatDateTime(iso) || null : null;
}

/** 剩余时间文案（天 / 小时）；已过期为负。 */
function fmtRemaining(expireMs: number): string {
  const delta = expireMs - Date.now();
  return `${delta <= 0 ? '已过期 ' : ''}${timeFormat.formatDuration(Math.abs(delta) / 1000, 'approximate')}`;
}

function H3CoF6Icon(): ReactElement {
  return (
    <svg viewBox="0 0 110 96" width="26" height="23" fill="none">
      <text
        x="55"
        y="24"
        textAnchor="middle"
        fontSize="21"
        fontWeight="600"
        fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
        fill="currentColor"
      >
        H
        <tspan dy="5" fontSize="14">
          3
        </tspan>
        <tspan dy="-5">CoF</tspan>
        <tspan dy="5" fontSize="14">
          6
        </tspan>
      </text>
      <line
        x1="56"
        y1="28"
        x2="60"
        y2="41"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <polygon
        points="13,56 41,49 52,70 43,90 15,92 5,74"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinejoin="round"
        fill="none"
      />
      <line
        x1="16"
        y1="60"
        x2="39"
        y2="54"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <line
        x1="10"
        y1="73"
        x2="18"
        y2="87"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <line
        x1="40"
        y1="86"
        x2="47"
        y2="71"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <polyline
        points="41,49 60,41 81,53 74,73"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinejoin="round"
        strokeLinecap="round"
        fill="none"
      />
      <line
        x1="52"
        y1="70"
        x2="64"
        y2="74"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <line
        x1="60"
        y1="46.5"
        x2="75.5"
        y2="55.5"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <text
        x="71"
        y="83"
        textAnchor="middle"
        fontSize="16"
        fontWeight="700"
        fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
        className="weq-nbp-molecule-n"
      >
        H
      </text>
    </svg>
  );
}

export function VersionSection(): ReactElement {
  const autoRefresh = useQQAutoRefresh(true);
  const version = trpc.bootstrap.getVersionInfo.useQuery(undefined, autoRefresh);
  const native = trpc.bootstrap.getNativeBuildInfo.useQuery(undefined, autoRefresh);

  const [refreshing, setRefreshing] = useState(false);
  const v = version.data;
  const n = native.error ? null : (native.data ?? null);

  const buildText = fmtDateTime(n?.buildTime ? new Date(n.buildTime * 1000).toISOString() : null);
  const expireText = fmtDateTime(
    n?.expireTime ? new Date(n.expireTime * 1000).toISOString() : null,
  );
  const remaining = n?.expireTime ? fmtRemaining(n.expireTime * 1000) : null;
  const expired = Boolean(n?.expireTime && n.expireTime * 1000 <= Date.now());
  const sealed = n?.sealActive === true;
  const SealIcon = sealed ? ShieldCheck : Shield;
  const sealLabel = native.isLoading
    ? '正在检查密封…'
    : sealed
      ? '密封验签通过'
      : n?.sealActive === false
        ? '未密封'
        : '密封状态未知';
  const authorization = n?.hostAuthorization;
  const hostLabel =
    authorization === 'local'
      ? '本地开发构建'
      : authorization === 'lease'
        ? '开发授权有效'
        : authorization === 'verified'
          ? '宿主已授权'
          : authorization === 'denied'
            ? '宿主未授权'
            : '宿主授权未知';

  async function onRefresh(): Promise<void> {
    setRefreshing(true);
    try {
      await Promise.all([version.refetch(), native.refetch()]);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="weq-set">
      <SectionHeader page="version" title="版本与更新" />

      {/* WeQ versions */}
      <Card>
        <div className="weq-set-hero">
          <img src={logoUrl} alt="" width={52} height={52} className="weq-set-hero-logo" />
          <div className="weq-set-hero-info">
            <span className="weq-set-hero-name">WeQ</span>
            <span className="weq-set-hero-sub">
              版本{' '}
              {v ? (
                <span className="weq-number weq-number-inherit">{v.app}</span>
              ) : version.isLoading ? (
                '…'
              ) : (
                '未知'
              )}
            </span>
            {v ? (
              <span className="weq-set-hero-sig">
                Electron <span className="weq-number weq-number-inherit">{v.electron}</span> ·
                Chrome <span className="weq-number weq-number-inherit">{v.chrome}</span> · Node{' '}
                <span className="weq-number weq-number-inherit">{v.node}</span>
              </span>
            ) : null}
          </div>
          {(version.error || native.error || (!native.isLoading && !n)) && (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              disabled={refreshing}
              onClick={() => void onRefresh()}
              title="重试读取版本与内置组件信息"
            >
              <RefreshCw
                size={14}
                strokeWidth={1.8}
                aria-hidden
                className={refreshing ? 'weq-spin' : undefined}
              />
              重试读取
            </button>
          )}
        </div>
        <p className="weq-set-note">
          <Info size={12} strokeWidth={1.9} aria-hidden /> WeQ 完全自主解密解析 QQ
          本地数据库读取聊天记录
        </p>
      </Card>

      {/* Built-in native component */}
      <Card
        title="内置组件"
        icon={<Boxes size={15} strokeWidth={1.8} />}
        settingId="builtin-components"
      >
        <div className={`weq-nbp-duo${expired ? ' weq-nbp-duo-expired' : ''}`}>
          {/* Module 1: nt_helper.node */}
          <div className="weq-nbp-mod weq-nbp-mod-host">
            <div className="weq-nbp-host-icon" aria-hidden>
              <Boxes size={20} strokeWidth={1.75} />
            </div>
            <div className="weq-nbp-info">
              <span className="weq-nbp-mod-name">nt_helper.node</span>
              <span className="weq-set-hero-sub">
                <NumericText>
                  {native.isLoading
                    ? '读取中…'
                    : n?.isDev
                      ? '开发构建，无有效期限制'
                      : buildText
                        ? `构建于 ${buildText}`
                        : '构建时间未知'}
                </NumericText>
              </span>
              {!n?.isDev && expireText ? (
                <span className={`weq-set-hero-sig${expired ? ' weq-set-note-warn' : ''}`}>
                  <NumericText>{`有效期至 ${expireText}（${remaining ?? ''}）`}</NumericText>
                </span>
              ) : null}
            </div>
          </div>

          {/* Ambient bidirectional verification animation (non-interactive) */}
          <div className="weq-nbp-bridge" aria-hidden>
            <span className="weq-nbp-molecule weq-nbp-molecule-out weq-nbp-mol-d1">
              <H3CoF6Icon />
            </span>
            <span className="weq-nbp-molecule weq-nbp-molecule-out weq-nbp-mol-d2">
              <H3CoF6Icon />
            </span>
            <span className="weq-nbp-molecule weq-nbp-molecule-out weq-nbp-mol-d3">
              <H3CoF6Icon />
            </span>
            <span className="weq-nbp-molecule weq-nbp-molecule-in weq-nbp-mol-i1">
              <H3CoF6Icon />
            </span>
            <span className="weq-nbp-molecule weq-nbp-molecule-in weq-nbp-mol-i2">
              <H3CoF6Icon />
            </span>
            <span className="weq-nbp-molecule weq-nbp-molecule-in weq-nbp-mol-i3">
              <H3CoF6Icon />
            </span>
            <div className="weq-nbp-lane">
              <span className="weq-nbp-packet weq-nbp-packet-out" />
            </div>
            <span className="weq-nbp-bridge-orb">
              <span className="weq-nbp-bridge-orb-core">
                {sealed ? <Lock size={11} strokeWidth={2.5} /> : <Shield size={11} />}
              </span>
            </span>
            <div className="weq-nbp-lane">
              <span className="weq-nbp-packet weq-nbp-packet-in" />
            </div>
            <span className="weq-nbp-bridge-caption">NineBirdProtect</span>
          </div>

          {/* Module 2: NineBirdProtect Ultimate */}
          <div className="weq-nbp-mod-guard">
            <span className="weq-nbp-rainbow-halo" aria-hidden />
            <div className="weq-nbp-guard-content">
              <span className="weq-nbp-mist" aria-hidden />
              <div className="weq-nbp-icon-wrap" aria-hidden>
                <span className="weq-nbp-icon-glow" />
                <span className="weq-nbp-icon-ring">
                  <span className="weq-nbp-icon-core">
                    <SealIcon size={19} strokeWidth={1.9} />
                  </span>
                </span>
                {sealed && (
                  <span className="weq-nbp-lock-dot">
                    <Lock size={8} strokeWidth={2.6} />
                  </span>
                )}
              </div>
              <div className="weq-nbp-info">
                <span className="weq-nbp-guard-title">NineBirdProtect Ultimate</span>
                <span className="weq-nbp-guard-sub">
                  {sealed && <Lock size={10} aria-hidden className="weq-nbp-guard-sub-lock" />}
                  {sealLabel}
                </span>
                {!native.isLoading && (
                  <div className="weq-nbp-meta-row">
                    <span
                      className={`weq-nbp-mode-tag${
                        authorization === 'denied'
                          ? ' weq-nbp-mode-tag-warn'
                          : (authorization === 'verified' || authorization === 'lease')
                            ? ''
                            : ' weq-nbp-mode-tag-dev'
                      }`}
                    >
                      {hostLabel}
                    </span>
                    {expired && (
                      <span className="weq-nbp-mode-tag weq-nbp-mode-tag-warn">已过期</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
        {!native.isLoading && !n ? (
          <p className="weq-set-note">
            <Info size={12} strokeWidth={1.9} aria-hidden /> 无法确认内置组件状态，请重试或更新
            WeQ。
          </p>
        ) : null}
        {expired ? (
          <p className="weq-set-note weq-set-note-warn">
            <Info size={12} strokeWidth={1.9} aria-hidden /> 内置组件已超过有效期，WeQ
            会拒绝进入主界面，请更新到最新版本。
          </p>
        ) : null}
      </Card>

      {/* Software update — check/download are available across clients; installing/restarting stays desktop-only. */}
      <UpdateCard />
    </div>
  );
}
