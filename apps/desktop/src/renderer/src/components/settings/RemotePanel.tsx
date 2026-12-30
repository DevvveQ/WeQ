import { AnimatedDetails } from '../AnimatedDetails';
import { FormSelect } from '../FormSelect';
import { NumericText } from '../NumericText';
import { RemoteDeviceDetails, RemoteDeviceTime } from '../RemoteDeviceDetails';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SETTINGS_PAGE_LABELS, settingDefinition } from '@weq/service/settings-catalog';
import { useTabActive } from '../RetainedTabs.shared';
import {
  ChevronRight,
  Clock3,
  Copy,
  ExternalLink,
  MonitorSmartphone,
  Network,
  Play,
  QrCode,
  Save,
  Square,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import { REPOS } from '@weq/network/repositories';
import { Card, Row, Toggle } from './controls';
import { CopyButton } from '../CopyButton';
import { RemotePairingDialog, type RemotePairingActions } from './RemotePairingDialog';
import { Modal } from '../Dialog';
import { useDialog } from '../Dialog.shared';
import { useToast } from '../Toast.shared';
import { openExternalLink } from '../../lib/openExternalLink';
import '../../styles/remote.css';
import {
  DEFAULT_REMOTE_LAN_PORT,
  normalizeTailscaleProxyUrl,
  remoteDirectAddresses,
  type RemoteConnectionMode,
  type RemotePairingAttempt,
  type RemoteTailscaleOptionsInput,
  type TailscaleDerpRegion,
  type TailscaleProxyMode,
} from '../../../../shared/remote_bootstrap';
import {
  REMOTE_ACTIVITY_WINDOW,
  type RemoteDeviceInfo,
  type RemoteConnectionInfo,
} from '../../../../shared/remote_device';

const DERP_CITY_LABELS: Record<string, string> = {
  hkg: '香港',
  sin: '新加坡',
  tok: '东京',
  sfo: '旧金山',
  lax: '洛杉矶',
  sea: '西雅图',
  den: '丹佛',
  dfw: '达拉斯',
  ord: '芝加哥',
  nyc: '纽约',
  iad: '阿什本',
  mia: '迈阿密',
  tor: '多伦多',
  fra: '法兰克福',
  nue: '纽伦堡',
  ams: '阿姆斯特丹',
  par: '巴黎',
  lhr: '伦敦',
  mad: '马德里',
  waw: '华沙',
  hel: '赫尔辛基',
  syd: '悉尼',
  bom: '孟买',
  dbi: '迪拜',
  sao: '圣保罗',
  jnb: '约翰内斯堡',
  nai: '内罗毕',
};

function formatDerpRegion(region: TailscaleDerpRegion): string {
  const city = DERP_CITY_LABELS[region.code.toLowerCase()];
  return `${city ?? region.name} (${region.code})`;
}

function formatRelayCode(
  code: string | undefined,
  regions: TailscaleDerpRegion[] | undefined,
): string {
  if (!code) return '—';
  const matched = regions?.find((region) => region.code.toLowerCase() === code.toLowerCase());
  if (matched) return formatDerpRegion(matched);
  const city = DERP_CITY_LABELS[code.toLowerCase()];
  return city ? `${city} (${code})` : code;
}

function formatProxyStatus(
  proxyMode: 'env' | 'system' | 'custom' | 'off' | 'direct' | 'bypass' | undefined,
  proxyTarget: string | undefined,
): string {
  if (!proxyMode) return '—';
  const suffix = proxyTarget ? `（${proxyTarget}）` : '';
  switch (proxyMode) {
    case 'env':
      return `环境变量代理${suffix}`;
    case 'system':
      return `跟随系统${suffix}`;
    case 'custom':
      return `自定义代理${suffix}`;
    case 'bypass':
      return `代理不可用，已直连${suffix}`;
    case 'off':
      return '已关闭代理';
    case 'direct':
      return '直连';
  }
}

export interface RemoteStatus {
  available: boolean;
  helperInstalled: boolean;
  enabled: boolean;
  lanPort?: number;
  tailscaleEnabled?: boolean;
  tailscaleProxyMode?: TailscaleProxyMode;
  tailscaleProxyUrl?: string;
  tailscalePreferredDerp?: number;
  mode?: RemoteConnectionMode;
  network: {
    state: 'starting' | 'login' | 'online' | 'offline' | 'error';
    address?: string;
    authUrl?: string;
    error?: string;
    addresses?: string[];
    relay?: string;
    proxyMode?: 'env' | 'system' | 'custom' | 'off' | 'direct' | 'bypass';
    proxyTarget?: string;
    preferredDerp?: number;
    derpRegions?: TailscaleDerpRegion[];
  };
  invitationExpiresAt: number | null;
  pairingAttempt?: RemotePairingAttempt | null;
  pending: { id: string; name: string; code: string; expiresAt: number; scope?: string }[];
  devices: {
    id: string;
    name: string;
    approvedAt: number | null;
    lastSeenAt: number | null;
    scope?: string;
    accountConfigIds?: string[];
    deviceInfo?: RemoteDeviceInfo;
    lastConnection?: RemoteConnectionInfo;
  }[];
}

const remoteEnabledLabel = settingDefinition('remote-enabled').label;
const WEQ_REMOTE_RELEASES_URL = `https://github.com/${REPOS.weqRemote}/releases/latest`;
const DOWNLOAD_QR_SIZE = 184;

async function openWeqRemoteDownload(view?: Window): Promise<void> {
  try {
    const result = await openExternalLink(WEQ_REMOTE_RELEASES_URL, view);
    if (!result.ok) throw new Error(result.error || WEQ_REMOTE_RELEASES_URL);
  } catch (error) {
    useToast.getState().push({
      tone: 'error',
      title: '无法打开下载页面',
      message: error instanceof Error ? error.message : WEQ_REMOTE_RELEASES_URL,
    });
  }
}

function RemoteDownloadDialog({ onClose }: { onClose: () => void }) {
  const [qrState, setQrState] = useState<{ svg?: string; error?: string }>({});

  useEffect(() => {
    let cancelled = false;
    QRCode.toString(WEQ_REMOTE_RELEASES_URL, {
      type: 'svg',
      margin: 1,
      width: DOWNLOAD_QR_SIZE,
    })
      .then((svg) => {
        if (!cancelled) setQrState({ svg });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setQrState({ error: error instanceof Error ? error.message : String(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Modal
      presentation="popover"
      title="获取 WeQ Remote 客户端"
      labelledBy="weq-remote-download-title"
      onClose={onClose}
      centered
      width={360}
    >
      <div className="weq-remote-download-dialog">
        <header className="weq-remote-download-head">
          <h3 id="weq-remote-download-title">获取 WeQ Remote 客户端</h3>
          <button type="button" className="weq-set-iconbtn" aria-label="关闭" onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </header>
        <div className="weq-remote-download-body">
          <div className="weq-remote-download-qr">
            {qrState.svg ? (
              <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrState.svg)}`}
                width={DOWNLOAD_QR_SIZE}
                height={DOWNLOAD_QR_SIZE}
                alt="WeQ Remote 最新版本下载二维码"
              />
            ) : qrState.error ? (
              <p className="weq-remote-error" role="alert">
                二维码生成失败，可直接点击下方按钮前往下载。
              </p>
            ) : (
              <div
                className="weq-remote-download-qr-placeholder"
                role="status"
                aria-label="正在生成二维码"
              >
                …
              </div>
            )}
          </div>
          <p className="weq-remote-download-desc">
            用手机扫码打开最新版下载页，支持 Android 8.0+（APK）与 iOS 17+（IPA）。
          </p>
          <code className="weq-remote-download-url">{WEQ_REMOTE_RELEASES_URL}</code>
        </div>
        <div className="weq-remote-pair-actions weq-remote-pair-footer">
          <button type="button" className="weq-set-btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary"
            onClick={(event) =>
              void openWeqRemoteDownload(event.currentTarget.ownerDocument.defaultView ?? undefined)
            }
          >
            <ExternalLink size={14} aria-hidden /> 前往下载
          </button>
        </div>
      </div>
    </Modal>
  );
}

function formatRemoteAddress(address: string): string {
  const url = new URL(address);
  return `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}

export function RemotePanel({
  data,
  busy,
  error,
  onToggle,
  onLanPort,
  onLogin,
  onTailscale,
  onTailscaleOptions,
  onChangeNetwork,
  onInvite,
  onReview,
  onRevoke,
  onCopy,
  accounts,
  accountError,
  onAccountAccess,
}: RemotePairingActions & {
  data?: RemoteStatus;
  busy: boolean;
  error: string | null;
  onToggle: (enabled: boolean) => void;
  onLanPort?: (port: number) => Promise<boolean>;
  onLogin: () => void;
  onTailscale?: (enabled: boolean) => void;
  onTailscaleOptions?: (options: RemoteTailscaleOptionsInput) => Promise<boolean>;
  onChangeNetwork?: () => void;
  onReview: (id: string) => void;
  onRevoke: (id: string) => void;
  accounts?: { configId: string; displayName: string; uin: string; static: boolean }[];
  accountError?: string;
  onAccountAccess?: (deviceId: string, configIds: string[]) => void;
}) {
  const active = useTabActive();
  const [now, setNow] = useState(Date.now);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [downloadQrOpen, setDownloadQrOpen] = useState(false);
  const savedLanPort = data?.lanPort ?? DEFAULT_REMOTE_LAN_PORT;
  const savedProxyMode = data?.tailscaleProxyMode ?? 'system';
  const savedProxyUrl = data?.tailscaleProxyUrl ?? '';
  const savedPreferredDerp = data?.tailscalePreferredDerp ?? 0;
  const [lanPortDraft, setLanPortDraft] = useState(String(savedLanPort));
  const [lanPortError, setLanPortError] = useState<string | null>(null);
  const [proxyModeDraft, setProxyModeDraft] = useState<TailscaleProxyMode>(savedProxyMode);
  const [proxyUrlDraft, setProxyUrlDraft] = useState(savedProxyUrl);
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null);
  const pairButton = useRef<HTMLButtonElement>(null);
  const restorePairFocus = useRef(false);
  const downloadQrButton = useRef<HTMLButtonElement>(null);
  const restoreDownloadQrFocus = useRef(false);
  useEffect(() => {
    setLanPortDraft(String(savedLanPort));
    setLanPortError(null);
  }, [savedLanPort]);
  useEffect(() => {
    setProxyModeDraft(savedProxyMode);
    setProxyUrlDraft(savedProxyUrl);
    setProxyUrlError(null);
  }, [savedProxyMode, savedProxyUrl]);
  async function confirmDeviceRemoval(
    { id, name }: RemoteStatus['devices'][number],
    ownerDocument: Document,
  ) {
    const confirmed = await useDialog
      .getState()
      .confirm(
        '删除已配对设备？',
        `删除「${name}」会撤销这台设备的访问权限并断开连接。再次连接需要重新配对。`,
        { danger: 'outline', okLabel: '删除设备', ownerDocument },
      );
    if (confirmed) onRevoke(id);
  }

  useLayoutEffect(() => {
    if (!pairingOpen && restorePairFocus.current) {
      restorePairFocus.current = false;
      pairButton.current?.focus({ preventScroll: true });
    }
  }, [pairingOpen]);
  useLayoutEffect(() => {
    if (!downloadQrOpen && restoreDownloadQrFocus.current) {
      restoreDownloadQrFocus.current = false;
      downloadQrButton.current?.focus({ preventScroll: true });
    }
  }, [downloadQrOpen]);
  const trimmedLanPort = lanPortDraft.trim();
  const parsedLanPort = trimmedLanPort ? Number(trimmedLanPort) : Number.NaN;
  const lanPortValid =
    trimmedLanPort !== '' &&
    Number.isInteger(parsedLanPort) &&
    parsedLanPort >= 1 &&
    parsedLanPort <= 65535;
  const lanPortUnchanged =
    trimmedLanPort === String(savedLanPort) || (lanPortValid && parsedLanPort === savedLanPort);
  const displayedLanPortError =
    lanPortError ??
    (trimmedLanPort !== '' && !lanPortValid ? '请输入 1–65535 之间的端口号。' : null);
  const enabled = data?.enabled ?? false;
  const tailscale = enabled && data?.tailscaleEnabled;
  const networkState = tailscale ? data.network.state : 'offline';
  const tailscaleRunning = ['starting', 'login', 'online'].includes(networkState);
  const addresses = remoteDirectAddresses(data?.network.addresses ?? [], 'lan');
  const tailscaleAddress = networkState === 'online' ? data?.network.address : undefined;
  const tailscaleAddresses = (() => {
    if (!tailscaleAddress) return [];
    const list: string[] = [];
    try {
      const embeddedHost = new URL(tailscaleAddress).hostname;
      list.push(tailscaleAddress);
      for (const candidate of data?.network.addresses ?? []) {
        try {
          const parsed = new URL(candidate);
          if (
            parsed.protocol === 'https:' &&
            parsed.hostname === embeddedHost &&
            !list.includes(candidate)
          ) {
            list.push(candidate);
          }
        } catch {
          /* 忽略无效地址 */
        }
      }
    } catch {
      /* 忽略无效地址 */
    }
    return list;
  })();
  const loginReady = !!data?.network.authUrl;
  useEffect(() => {
    if (!active || !enabled) setPairingOpen(false);
  }, [active, enabled]);
  useEffect(() => {
    if (!active) setDownloadQrOpen(false);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  const states = {
    starting: '正在启动',
    login: '等待登录',
    online: '已连接',
    offline: enabled ? '未启动' : 'WeQ Remote 连接已关闭',
    error: '连接失败',
  };
  const message = error || data?.network.error || null;
  return (
    <div className="weq-set weq-remote">
      <Card
        icon={<MonitorSmartphone size={17} />}
        title={SETTINGS_PAGE_LABELS.remote}
        resetId="remote"
      >
        <Row
          settingId="remote-enabled"
          label={remoteEnabledLabel}
          desc="新设备需要在这台电脑上确认。"
          control={
            <Toggle
              label={remoteEnabledLabel}
              checked={enabled}
              disabled={busy || !data?.helperInstalled}
              onChange={onToggle}
            />
          }
        />
        <Row
          settingId="remote-pairing"
          label="配对新设备"
          desc={enabled ? '生成配对码，用 WeQ Remote 扫码。' : '开启连接后可配对新设备。'}
          control={
            <button
              ref={pairButton}
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              disabled={busy || !enabled}
              onClick={() => setPairingOpen(true)}
            >
              <QrCode size={14} /> 配对设备
            </button>
          }
        />
        <Row
          settingId="remote-download"
          label="获取 WeQ Remote 客户端"
          desc="支持 Android 8.0+（APK）与 iOS 17+（IPA），在 GitHub Releases 获取最新版。"
          control={
            <div className="weq-remote-network-controls">
              <button
                ref={downloadQrButton}
                type="button"
                className="weq-set-btn"
                onClick={() => setDownloadQrOpen(true)}
              >
                <QrCode size={14} aria-hidden /> 扫码下载
              </button>
              <button
                type="button"
                className="weq-set-btn"
                onClick={(event) =>
                  void openWeqRemoteDownload(
                    event.currentTarget.ownerDocument.defaultView ?? undefined,
                  )
                }
              >
                <ExternalLink size={14} aria-hidden /> 前往下载
              </button>
            </div>
          }
        />
        <Row
          settingId="remote-port"
          label="局域网端口"
          desc="默认 7691；修改后会重启局域网入口，同局域网自动选路设备会自动恢复，固定地址设备需在手机端刷新或更新地址。跨网络节点仍使用内置 7691 / 7692。"
          control={
            <form
              className="weq-set-btn-group"
              onSubmit={(event) => {
                event.preventDefault();
                if (!onLanPort || busy || !data?.helperInstalled || lanPortUnchanged) return;
                if (!lanPortValid) {
                  setLanPortError('请输入 1–65535 之间的端口号。');
                  return;
                }
                setLanPortError(null);
                setLanPortDraft(String(parsedLanPort));
                void onLanPort(parsedLanPort);
              }}
            >
              <input
                className="weq-set-input weq-set-input-sm weq-number"
                value={lanPortDraft}
                inputMode="numeric"
                spellCheck={false}
                disabled={busy || !data?.helperInstalled || !onLanPort}
                onChange={(event) => {
                  setLanPortDraft(event.target.value.replace(/[^0-9]/g, ''));
                  setLanPortError(null);
                }}
                aria-label="局域网端口"
              />
              <button
                type="submit"
                className="weq-set-btn weq-set-btn-primary weq-set-btn-sm"
                disabled={
                  busy || !data?.helperInstalled || !onLanPort || lanPortUnchanged || !lanPortValid
                }
              >
                <Save size={13} aria-hidden="true" />
                保存
              </button>
            </form>
          }
        />
        {displayedLanPortError ? (
          <p className="weq-remote-error" role="alert">
            {displayedLanPortError}
          </p>
        ) : null}
        {enabled ? (
          <Row
            label="局域网地址"
            desc="同局域网 IP 或端口变化后，自动选路手机会自动发现，也可在「连接方式与地址」点「刷新并探测」找回，无需重扫二维码；点击地址可复制。"
            control={
              <div className="weq-remote-addresses">
                {addresses.length ? (
                  addresses.map((address) => {
                    const formatted = formatRemoteAddress(address);
                    return (
                      <CopyButton
                        key={address}
                        text={formatted}
                        className="weq-set-btn weq-set-btn-sm weq-remote-address-btn"
                        title={`复制 ${formatted}`}
                        aria-label={`复制局域网地址 ${formatted}`}
                      >
                        <code className="weq-number">{formatted}</code>
                        <Copy size={12} aria-hidden />
                      </CopyButton>
                    );
                  })
                ) : (
                  <span className="weq-remote-muted">
                    {data?.network.state === 'starting' ? '正在获取地址…' : '暂无可用地址'}
                  </span>
                )}
              </div>
            }
          />
        ) : null}
        {data && (!data.available || !data.helperInstalled) ? (
          <p className="weq-remote-muted">
            {!data.available ? '仅桌面端可用' : '网络辅助程序未安装'}
          </p>
        ) : null}
        {message && !pairingOpen ? (
          <p className="weq-remote-error" role="alert">
            {message}
          </p>
        ) : null}
      </Card>
      <Card
        title="跨网络连接"
        icon={<Network size={15} strokeWidth={1.8} />}
        settingId="remote-tailscale"
      >
        <Row
          label="电脑端 Tailscale"
          desc={<span role="status">{states[networkState]}</span>}
          control={
            <div className="weq-remote-network-controls">
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy || !enabled}
                onClick={() => onTailscale?.(!tailscaleRunning)}
              >
                {tailscaleRunning ? <Square size={14} /> : <Play size={14} />}
                {tailscaleRunning ? '停止 Tailscale' : '启动 Tailscale'}
              </button>
              {networkState === 'login' ? (
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary"
                  disabled={busy || !loginReady}
                  title={loginReady ? undefined : '正在等待登录链接'}
                  onClick={onLogin}
                >
                  <ExternalLink size={14} /> 登录 Tailscale
                </button>
              ) : null}
            </div>
          }
        />
        <AnimatedDetails
          className="weq-remote-network-details weq-disclosure-rows"
          data-setting-id="remote-lan"
        >
          <summary className="weq-disclosure-summary">
            <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden /> 网络详情
          </summary>
          <dl className="weq-disclosure-dl">
            <div>
              <dt>局域网地址</dt>
              <dd>
                <div className="weq-remote-addresses">
                  {addresses.length ? (
                    addresses.map((address) => (
                      <code key={address}>{formatRemoteAddress(address)}</code>
                    ))
                  ) : (
                    <span className="weq-remote-muted">
                      {enabled ? '暂无可用地址' : '服务未开启'}
                    </span>
                  )}
                </div>
              </dd>
            </div>
            <div>
              <dt>Tailscale 地址</dt>
              <dd>
                {tailscaleAddresses.length ? (
                  <div className="weq-remote-addresses">
                    {tailscaleAddresses.map((address) => (
                      <code key={address}>{formatRemoteAddress(address)}</code>
                    ))}
                  </div>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            {tailscale ? (
              <>
                <div>
                  <dt>当前中继</dt>
                  <dd>{formatRelayCode(data?.network.relay, data?.network.derpRegions)}</dd>
                </div>
                <div>
                  <dt>代理状态</dt>
                  <dd>{formatProxyStatus(data?.network.proxyMode, data?.network.proxyTarget)}</dd>
                </div>
              </>
            ) : null}
          </dl>
          {tailscale ? (
            <>
              {onTailscaleOptions ? (
                <>
                  <Row
                    label="中继区域"
                    desc="仅在该区域可达时优先使用，不可达时自动回退。"
                    control={
                      <FormSelect
                        aria-label="中继区域"
                        value={String(savedPreferredDerp)}
                        disabled={busy}
                        onChange={(event) =>
                          void onTailscaleOptions({ preferredDerp: Number(event.target.value) })
                        }
                      >
                        <option value="0">自动（推荐）</option>
                        {savedPreferredDerp > 0 &&
                        !data?.network.derpRegions?.some(
                          (region) => region.id === savedPreferredDerp,
                        ) ? (
                          <option value={String(savedPreferredDerp)}>
                            区域 #{savedPreferredDerp}
                          </option>
                        ) : null}
                        {data?.network.derpRegions?.map((region) => (
                          <option key={region.id} value={String(region.id)}>
                            {formatDerpRegion(region)}
                          </option>
                        ))}
                      </FormSelect>
                    }
                  />
                  <Row
                    label="Tailscale 代理"
                    desc="TUN 模式下系统代理为空，如需经本地代理请选自定义；关闭代理不影响 Windows 自动代理。"
                    control={
                      <FormSelect
                        aria-label="Tailscale 代理"
                        value={proxyModeDraft}
                        disabled={busy}
                        onChange={(event) => {
                          const nextMode = event.target.value as TailscaleProxyMode;
                          setProxyModeDraft(nextMode);
                          setProxyUrlError(null);
                          if (nextMode === 'custom') {
                            if (savedProxyUrl) {
                              void onTailscaleOptions({
                                proxyMode: 'custom',
                                proxyUrl: savedProxyUrl,
                              }).then((ok) => {
                                if (!ok) {
                                  setProxyModeDraft(savedProxyMode);
                                  setProxyUrlDraft(savedProxyUrl);
                                }
                              });
                            }
                            return;
                          }
                          void onTailscaleOptions({ proxyMode: nextMode }).then((ok) => {
                            if (!ok) {
                              setProxyModeDraft(savedProxyMode);
                              setProxyUrlDraft(savedProxyUrl);
                            }
                          });
                        }}
                      >
                        <option value="system">跟随系统</option>
                        <option value="off">关闭代理</option>
                        <option value="custom">自定义 HTTP 代理</option>
                      </FormSelect>
                    }
                  />
                  {proxyModeDraft === 'custom' ? (
                    <form
                      className="weq-remote-proxy-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        try {
                          const normalized = normalizeTailscaleProxyUrl(proxyUrlDraft);
                          setProxyUrlDraft(normalized);
                          setProxyUrlError(null);
                          void onTailscaleOptions({
                            proxyMode: 'custom',
                            proxyUrl: normalized,
                          }).then((ok) => {
                            if (!ok) {
                              setProxyModeDraft(savedProxyMode);
                              setProxyUrlDraft(savedProxyUrl);
                            }
                          });
                        } catch (err) {
                          setProxyUrlError(err instanceof Error ? err.message : '代理地址无效。');
                        }
                      }}
                    >
                      <input
                        type="url"
                        aria-label="自定义 HTTP 代理地址"
                        placeholder="http://127.0.0.1:7890"
                        value={proxyUrlDraft}
                        disabled={busy}
                        onChange={(event) => {
                          setProxyUrlDraft(event.target.value);
                          setProxyUrlError(null);
                        }}
                      />
                      <button
                        type="submit"
                        className="weq-set-btn weq-set-btn-primary"
                        disabled={busy}
                      >
                        保存
                      </button>
                    </form>
                  ) : null}
                  {proxyUrlError ? (
                    <p className="weq-remote-error" role="alert">
                      {proxyUrlError}
                    </p>
                  ) : null}
                </>
              ) : null}
              <button
                type="button"
                className="weq-set-btn"
                disabled={busy}
                onClick={async (event) => {
                  const confirmed = await useDialog
                    .getState()
                    .confirm(
                      '更换 Tailscale 网络？',
                      '通过旧 Tailscale 网络连接的设备会断开。登录新网络后，可以为这些设备重新配对。',
                      { okLabel: '更换网络', ownerDocument: event.currentTarget.ownerDocument },
                    );
                  if (confirmed) onChangeNetwork?.();
                }}
              >
                更换 Tailscale 网络
              </button>
            </>
          ) : null}
        </AnimatedDetails>
      </Card>
      {downloadQrOpen && active ? (
        <RemoteDownloadDialog
          onClose={() => {
            restoreDownloadQrFocus.current = true;
            setDownloadQrOpen(false);
          }}
        />
      ) : null}
      {pairingOpen && active && enabled ? (
        <RemotePairingDialog
          canPairLocally={addresses.length > 0}
          networkState={
            tailscaleAddress ? 'online' : networkState === 'online' ? 'starting' : networkState
          }
          loginReady={loginReady}
          pairingAttempt={data?.pairingAttempt}
          busy={busy}
          error={error}
          networkError={data?.network.error}
          onStart={() => onTailscale?.(true)}
          onLogin={onLogin}
          onInvite={onInvite}
          onCopy={onCopy}
          onClose={() => {
            restorePairFocus.current = true;
            setPairingOpen(false);
          }}
        />
      ) : null}
      {data?.pending.length ? (
        <Card title="待确认设备" icon={<Clock3 size={15} strokeWidth={1.8} />}>
          {data?.pending.map((request) => (
            <div className="weq-remote-request" key={request.id}>
              <Smartphone size={22} />
              <div className="weq-remote-device-main">
                <strong>{request.name}</strong>
                <span>
                  {request.scope === 'web:access'
                    ? '核对校验码并选择要授权的账号'
                    : '核对手机上的校验码（仅在线状态）'}
                </span>
                <code className="weq-remote-code">{request.code}</code>
              </div>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                disabled={busy}
                onClick={() => onReview(request.id)}
              >
                查看请求
              </button>
            </div>
          ))}
        </Card>
      ) : null}
      <Card
        title="已配对设备"
        icon={<Smartphone size={15} strokeWidth={1.8} />}
        settingId="remote-devices"
      >
        {!data?.devices.length ? (
          <p className="weq-remote-muted">暂无已配对设备</p>
        ) : (
          data.devices.map((device) => (
            <div className="weq-remote-device" key={device.id}>
              <Smartphone size={22} />
              <div className="weq-remote-device-main">
                <div className="weq-remote-device-title">
                  <strong>{device.name}</strong>
                  <span
                    className="weq-remote-activity"
                    data-active={
                      !!data.enabled &&
                      device.lastSeenAt !== null &&
                      now - device.lastSeenAt < REMOTE_ACTIVITY_WINDOW
                    }
                    title="根据最近 45 秒内的授权访问判断活跃状态"
                  >
                    {!data.enabled
                      ? '服务已关闭'
                      : device.lastSeenAt === null
                        ? '尚未访问'
                        : now - device.lastSeenAt < REMOTE_ACTIVITY_WINDOW
                          ? '近期活跃'
                          : '未活跃'}
                  </span>
                </div>
                <span>{device.scope === 'web:access' ? 'WeQ Web 访问' : '仅在线状态'}</span>
                <div className="weq-remote-device-times">
                  <span>
                    最近访问 <RemoteDeviceTime value={device.lastSeenAt} now={now} />
                  </span>
                  <span>
                    配对时间 <RemoteDeviceTime value={device.approvedAt} />
                  </span>
                </div>
                {device.scope === 'web:access' && onAccountAccess && (
                  <AnimatedDetails className="weq-remote-account-access weq-disclosure-rows">
                    <summary className="weq-disclosure-summary">
                      <ChevronRight className="weq-disclosure-chevron" size={14} aria-hidden />
                      访问权限
                    </summary>
                    {accountError && (
                      <p className="weq-remote-muted" role="alert">
                        {accountError}
                      </p>
                    )}
                    {accounts?.length === 0 && <p className="weq-remote-muted">暂无已保存账号</p>}
                    {accounts?.map((account) => {
                      const selected = device.accountConfigIds ?? [];
                      return (
                        <Row
                          key={account.configId}
                          label={
                            <span className="weq-remote-account-label">
                              <span className="weq-remote-account-name" title={account.displayName}>
                                {account.displayName}
                              </span>
                              <span className="weq-remote-account-number">
                                <NumericText>{account.uin}</NumericText>
                                {account.static ? '（静态备份）' : null}
                              </span>
                            </span>
                          }
                          control={
                            <Toggle
                              label={`允许${device.name}访问${account.displayName}`}
                              checked={selected.includes(account.configId)}
                              disabled={busy}
                              onChange={(enabled) =>
                                onAccountAccess(
                                  device.id,
                                  enabled
                                    ? [...selected, account.configId]
                                    : selected.filter((id) => id !== account.configId),
                                )
                              }
                            />
                          }
                        />
                      );
                    })}
                  </AnimatedDetails>
                )}
                <RemoteDeviceDetails device={device} />
              </div>
              <button
                data-danger="outline"
                type="button"
                className="weq-set-iconbtn"
                title="删除设备"
                aria-label={`删除 ${device.name}`}
                disabled={busy}
                onClick={(event) =>
                  void confirmDeviceRemoval(device, event.currentTarget.ownerDocument)
                }
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))
        )}
      </Card>
    </div>
  );
}
