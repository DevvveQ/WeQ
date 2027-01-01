import { useEffect, useRef, useState } from 'react';
import { client, trpc } from '../../trpc/client';
import { RemotePanel } from './RemotePanel';
import { useTabActive } from '../RetainedTabs.shared';
import { Card, Row, Toggle, SectionHeader } from './controls';
import { useToast } from '../Toast.shared';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { SETTINGS_PAGE_ICONS } from './pageIcons.shared';
import { IS_WEB } from '../../lib/target.shared';
import { copyTextToClipboard } from '../../im-template/template/clipboard';
import { useRemotePairingReview } from '../RemoteRequests.shared';
import { SETTINGS_PAGE_LABELS } from './navigation';
import { DEFAULT_REMOTE_LAN_PORT } from '../../../../shared/remote_bootstrap';

const RemoteIcon = SETTINGS_PAGE_ICONS.remote;
const BrowserAccessIcon = SETTINGS_PAGE_ICONS['browser-access'];

export function RemoteSection() {
  return (
    <div className="weq-set weq-remote-settings">
      <SectionHeader title={SETTINGS_PAGE_LABELS.remote} page="remote" />
      {IS_WEB ? <RemoteReadOnlySummary /> : <RemoteConnectionSection />}
    </div>
  );
}

export function BrowserAccessSection() {
  return (
    <div className="weq-set weq-remote-settings">
      <SectionHeader title="浏览器访问" page="browser-access" />
      {IS_WEB ? <LocalBrowserReadOnlySummary /> : <LocalBrowserSection />}
    </div>
  );
}

function RemoteReadOnlySummary() {
  const active = useTabActive();
  const overview = trpc.bootstrap.getOverviewStatus.useQuery(undefined, {
    enabled: active,
    refetchInterval: active ? 15_000 : false,
    retry: false,
  });
  const phone = overview.data?.remote;
  const label = !phone
    ? overview.isLoading
      ? '正在读取状态…'
      : '暂无法读取状态'
    : {
        unavailable: '当前宿主不可用',
        off: '已关闭',
        ready: phone.pairedCount ? `运行中，已配对 ${phone.pairedCount} 台` : '运行中，等待配对',
        starting: '正在启动',
        error: '连接失败',
      }[phone.state];
  return (
    <Card icon={<RemoteIcon size={17} />} title={SETTINGS_PAGE_LABELS.remote}>
      <div className="weq-set-row">
        <div className="weq-set-row-main">
          <span className="weq-set-row-label">服务状态</span>
          <span className="weq-set-row-desc" role="status">
            {label}
          </span>
        </div>
      </div>
      {phone?.pendingCount ? (
        <div className="weq-set-row">
          <div className="weq-set-row-main">
            <span className="weq-set-row-label">待确认设备</span>
            <span className="weq-set-row-desc">{phone.pendingCount} 台设备等待电脑端确认</span>
          </div>
        </div>
      ) : null}
      <p className="weq-remote-muted">
        为避免断开连接或变更设备授权，启停、网络与配对管理请在电脑端操作。
      </p>
    </Card>
  );
}

function LocalBrowserReadOnlySummary() {
  const active = useTabActive();
  const web = trpc.remote.webStatus.useQuery(undefined, {
    enabled: active,
    refetchInterval: active ? 15_000 : false,
    retry: false,
  });
  const data = web.data;
  const label = !data
    ? web.isLoading
      ? '正在读取状态…'
      : '暂无法读取状态'
    : data.enabled
      ? data.url
        ? `运行中（${data.url}）`
        : '运行中'
      : '已停止';
  return (
    <Card icon={<BrowserAccessIcon size={17} />} title="本机浏览器访问">
      <div className="weq-set-row">
        <div className="weq-set-row-main">
          <span className="weq-set-row-label">服务状态</span>
          <span className="weq-set-row-desc" role="status">
            {label}
          </span>
        </div>
      </div>
      {data ? (
        <div className="weq-set-row">
          <div className="weq-set-row-main">
            <span className="weq-set-row-label">随 WeQ 启动</span>
            <span className="weq-set-row-desc">{data.autoStart ? '已开启' : '已关闭'}</span>
          </div>
        </div>
      ) : null}
      <p className="weq-remote-muted">为避免断开连接，启停与访问令牌请在电脑端管理。</p>
    </Card>
  );
}

function useEntryActions(active: boolean, refetch: () => Promise<unknown>, title: string) {
  const activity = useRef(active);
  activity.current = active;
  const actingRef = useRef(false);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pushToast = useToast((state) => state.push);
  async function act<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (actingRef.current) return;
    actingRef.current = true;
    setActing(true);
    setError(null);
    try {
      const result = await action();
      if (activity.current) await refetch();
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      pushToast({
        tone: 'error',
        title: `${title}操作失败`,
        message,
        key: title === 'WeQ Remote' ? 'remote-service-error' : 'browser-access-error',
      });
    } finally {
      actingRef.current = false;
      setActing(false);
    }
  }
  return { acting, error, act };
}

function useSecretCopy(active: boolean, title: string) {
  const activity = useRef(active);
  activity.current = active;
  const pushToast = useToast((state) => state.push);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!active) {
      setCopied(false);
      return;
    }
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied, active]);

  async function copy(read: () => Promise<string>) {
    if (copying) return;
    setCopying(true);
    setCopied(false);
    setError(null);
    try {
      const value = await read();
      if (!(await copyTextToClipboard(value))) throw new Error('clipboard unavailable');
      if (activity.current) setCopied(true);
      pushToast({ tone: 'success', title });
    } catch {
      const message = '复制失败，请确认服务仍在运行，并保持窗口处于前台后重试。';
      setError(message);
      pushToast({ tone: 'error', title: '复制失败', message });
    } finally {
      setCopying(false);
    }
  }
  return { copying, copied, error, copy };
}

function LocalBrowserSection() {
  const active = useTabActive();
  const web = trpc.remote.webStatus.useQuery(undefined, {
    enabled: active,
    refetchInterval: active ? (current) => (current?.enabled ? 10_000 : 30_000) : false,
    retry: false,
  });
  const webToggle = trpc.remote.setWebEnabled.useMutation();
  const autoStart = trpc.remote.setWebAutoStart.useMutation();
  const { acting, error, act } = useEntryActions(active, web.refetch, '本机浏览器访问');
  const secret = useSecretCopy(active, '访问令牌已复制');
  const busy = webToggle.isLoading || autoStart.isLoading || acting || secret.copying;
  const message = error || secret.error || web.error?.message || web.data?.error;
  return (
    <section className="weq-remote-web" aria-label="本机浏览器访问">
      <Card icon={<BrowserAccessIcon size={17} />} title="本机浏览器访问">
        <div className="weq-remote-web-controls">
          <Row
            settingId="web-enabled"
            label="允许本机浏览器访问"
            control={
              <Toggle
                label="允许本机浏览器访问"
                checked={web.data?.enabled ?? false}
                disabled={busy || !web.data?.assetsInstalled}
                onChange={(enabled) => void act(() => webToggle.mutateAsync({ enabled }))}
              />
            }
          />
          <Row
            settingId="web-autostart"
            label="启动 WeQ 时自动允许本机浏览器访问"
            control={
              <Toggle
                label="启动 WeQ 时自动允许本机浏览器访问"
                checked={web.data?.autoStart ?? false}
                disabled={busy || !web.data?.available}
                onChange={(enabled) => void act(() => autoStart.mutateAsync({ enabled }))}
              />
            }
          />
        </div>
        {web.data?.url ? (
          <div className="weq-remote-web-actions">
            <code className="weq-remote-web-address">{web.data.url}</code>
            <div className="weq-remote-web-buttons">
              <a
                className="weq-set-btn weq-set-btn-soft"
                href={web.data.url}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={14} />
                打开 Web
              </a>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft weq-remote-copy-token"
                disabled={busy}
                onClick={() => void secret.copy(() => client.remote.webToken.mutate())}
              >
                {secret.copied ? <Check size={14} /> : <Copy size={14} />}
                <span role="status">
                  {secret.copying ? '正在复制…' : secret.copied ? '已复制令牌' : '复制访问令牌'}
                </span>
              </button>
            </div>
          </div>
        ) : null}
        {message ? (
          <p className="weq-remote-error" role="alert">
            {message}
          </p>
        ) : null}
        {web.data && !web.data.assetsInstalled ? (
          <p className="weq-remote-error">Web 页面尚未构建</p>
        ) : null}
      </Card>
    </section>
  );
}

function RemoteConnectionSection() {
  const active = useTabActive();
  const status = trpc.remote.status.useQuery(undefined, {
    enabled: active,
    refetchInterval: active
      ? (current) => {
          if (!current) return 1_500;
          if (
            current.pending.length > 0 ||
            (current.accountRequests?.length ?? 0) > 0 ||
            current.invitationExpiresAt ||
            current.network.state === 'starting' ||
            current.network.state === 'login'
          )
            return 1_500;
          return current.enabled ? 5_000 : 15_000;
        }
      : false,
    retry: false,
  });
  const { acting, error, act } = useEntryActions(active, status.refetch, 'WeQ Remote');
  const secret = useSecretCopy(active, '配对链接已复制');
  const toggle = trpc.remote.setEnabled.useMutation();
  const lanPort = trpc.remote.setLanPort.useMutation();
  const login = trpc.remote.openLogin.useMutation();
  const tailscale = trpc.remote.setTailscaleEnabled.useMutation();
  const tailscaleOptions = trpc.remote.setTailscaleOptions.useMutation();
  const changeNetwork = trpc.remote.changeNetwork.useMutation();
  const revoke = trpc.remote.revoke.useMutation();
  const accounts = trpc.remote.accounts.useQuery(undefined, { enabled: active });
  const grant = trpc.remote.setAccountConfigIds.useMutation();
  const busy =
    toggle.isLoading ||
    lanPort.isLoading ||
    tailscale.isLoading ||
    tailscaleOptions.isLoading ||
    changeNetwork.isLoading ||
    login.isLoading ||
    revoke.isLoading ||
    grant.isLoading ||
    acting ||
    secret.copying;
  // 辅助进程的异步失败（退出、尚未就绪等）不走 mutation 抛错，只能从状态轮询里拿到。
  const pushToast = useToast((state) => state.push);
  const lastNetworkError = useRef<string | null>(null);
  useEffect(() => {
    const message = status.data?.network.error ?? null;
    if (!message) {
      lastNetworkError.current = null;
      return;
    }
    if (message === lastNetworkError.current) return;
    lastNetworkError.current = message;
    pushToast({
      tone: 'error',
      title: 'WeQ Remote 网络异常',
      message,
      key: 'remote-service-error',
    });
  }, [status.data?.network.error, pushToast]);
  return (
    <RemotePanel
      data={status.data}
      busy={busy || status.isLoading}
      error={error || secret.error || status.error?.message || null}
      onToggle={(enabled) => void act(() => toggle.mutateAsync({ enabled }))}
      onLanPort={async (port) => {
        const previousPort = status.data?.lanPort ?? DEFAULT_REMOTE_LAN_PORT;
        const result = await act(() => lanPort.mutateAsync({ port }));
        if (!result) return false;
        if (result.lanPort !== undefined && result.lanPort !== port) {
          pushToast({
            tone: 'error',
            title: '局域网端口更新失败',
            message: result.network.error || `无法监听端口 ${port}，已回退为 ${result.lanPort}`,
            key: 'remote-service-error',
          });
          return false;
        }
        pushToast({
          tone: 'success',
          title:
            result.enabled && previousPort !== port
              ? `局域网端口已更新为 ${port} 并生效`
              : `局域网端口已保存为 ${port}`,
        });
        return true;
      }}
      onLogin={() => void act(() => login.mutateAsync())}
      onTailscale={(enabled) => void act(() => tailscale.mutateAsync({ enabled }))}
      onTailscaleOptions={async (options) =>
        (await act(() => tailscaleOptions.mutateAsync(options))) !== undefined
      }
      onChangeNetwork={() => void act(() => changeNetwork.mutateAsync())}
      // 不把入网密钥和二维码留在 React Query mutation cache 中。
      onInvite={(input) => act(() => client.remote.invite.mutate(input))}
      onReview={(id) => useRemotePairingReview.setState({ id })}
      onRevoke={(id) => void act(() => revoke.mutateAsync({ id }))}
      onCopy={(url) => void secret.copy(async () => url)}
      accounts={accounts.data}
      accountError={accounts.error?.message}
      onAccountAccess={(id, configIds) => void act(() => grant.mutateAsync({ id, configIds }))}
    />
  );
}
