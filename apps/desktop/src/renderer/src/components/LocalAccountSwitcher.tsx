import { useId } from 'react';
import { Database, ExternalLink, LogOut, Plus, RefreshCw, Smartphone, X } from 'lucide-react';
import { useLocalAccountSwitcher } from '../hooks/useLocalAccountSwitcher';
import { userErrorMessage } from '../lib/formatUserError';
import { NumericText } from './NumericText';
import { Modal } from './Dialog';
import { LoadingIndicator } from './LoadingIndicator';
import { QqAvatar } from './QqAvatar';
import '../styles/remote-account-switch.css';

/** 桌面端窄窗与独立 Web 竖屏共用的账号切换与退出选择页。 */
export function LocalAccountSwitcher({
  currentUin,
  onClose,
}: {
  currentUin: string;
  onClose: () => void;
}) {
  const titleId = useId();
  const {
    busy,
    configs,
    instanceConfigs,
    instanceBridge,
    instances,
    localConfigs,
    others,
    signOut,
    switchTo,
    openInInstance,
    openAccountPicker,
  } = useLocalAccountSwitcher({ enabled: true, currentUin, onClose });
  const loading = configs.isLoading || (Boolean(instanceBridge) && instanceConfigs.isLoading);

  return (
    <Modal
      labelledBy={titleId}
      onClose={onClose}
      dismissOnOutside={false}
      focusContainerOnOpen
      layerClassName="weq-remote-account-layer"
      className="weq-remote-account-picker"
    >
      <div className="weq-remote-account-tools weq-web-shell" />
      <div className="weq-remote-account-content">
        <header>
          <h1 id={titleId}>切换账号</h1>
          <div className="weq-remote-account-header-actions">
            {instanceBridge?.newWindow ? (
              <button
                type="button"
                className="weq-remote-account-close"
                aria-label="新建窗口"
                title="新建窗口"
                disabled={busy}
                onClick={() => void openAccountPicker()}
              >
                <Plus size={22} aria-hidden />
              </button>
            ) : null}
            <button
              type="button"
              className="weq-remote-account-close"
              aria-label="取消切换"
              title="取消切换"
              onClick={onClose}
            >
              <X size={24} aria-hidden />
            </button>
          </div>
        </header>
        {configs.error ? (
          <div className="weq-remote-account-error" role="alert">
            <span>账号列表读取失败：{userErrorMessage(configs.error)}</span>
            <button
              type="button"
              className="weq-set-btn"
              aria-label="重新读取账号列表"
              disabled={configs.isFetching}
              onClick={() => void configs.refetch()}
            >
              <RefreshCw size={14} className={configs.isFetching ? 'weq-spin' : undefined} />
              重试
            </button>
            {configs.data?.length ? <small>以下为上次读取的记录。</small> : null}
          </div>
        ) : null}
        {instanceConfigs.error ? (
          <div className="weq-remote-account-error" role="alert">
            <span>已打开窗口状态读取失败。</span>
            <button
              type="button"
              className="weq-set-btn"
              disabled={instanceConfigs.isFetching}
              onClick={() => void instanceConfigs.refetch()}
            >
              <RefreshCw
                size={14}
                className={instanceConfigs.isFetching ? 'weq-spin' : undefined}
              />
              重试
            </button>
          </div>
        ) : null}
        {loading ? (
          <div className="weq-remote-account-status-block" role="status">
            <LoadingIndicator />
          </div>
        ) : others.length === 0 ? (
          configs.error ? null : (
            <p className="weq-remote-account-empty">暂无其它账号</p>
          )
        ) : (
          <ul className="weq-remote-account-list">
            {others.map((cfg) => {
              const local = localConfigs.get(cfg.configId);
              const opensWindow = !local || instances.get(cfg.configId)?.running;
              const windowAction =
                opensWindow && instances.get(cfg.configId)?.running ? '转到窗口' : '在新窗口打开';
              return (
                <li key={cfg.configId} className="weq-remote-account-choice-row">
                  <button
                    type="button"
                    className="weq-remote-account-choice"
                    disabled={busy}
                    onClick={() =>
                      void (!opensWindow && local ? switchTo(local) : openInInstance(cfg.configId))
                    }
                  >
                    <span className="weq-acct-row-avatar-wrap">
                      <QqAvatar uin={cfg.uin} url={cfg.avatarUrl} size={40} />
                      {cfg.static && (
                        <span
                          className="weq-static-badge"
                          title={cfg.mobile ? 'Android 手机备份账号' : '静态离线账号'}
                          aria-label={cfg.mobile ? 'Android 手机备份账号' : '静态离线账号'}
                        >
                          {cfg.mobile ? (
                            <Smartphone size={9} strokeWidth={2.2} aria-hidden />
                          ) : (
                            <Database size={9} strokeWidth={2.2} aria-hidden />
                          )}
                        </span>
                      )}
                    </span>
                    <span className="weq-remote-account-name">
                      <strong>{cfg.displayName || cfg.uin}</strong>
                      <small>
                        <NumericText>{cfg.uin}</NumericText>
                        {cfg.static ? (cfg.mobile ? '（手机备份）' : '（静态备份）') : ''}
                      </small>
                    </span>
                    {opensWindow ? (
                      <small className="weq-remote-account-window-hint">{windowAction}</small>
                    ) : null}
                  </button>
                  {instanceBridge && cfg.uin !== currentUin ? (
                    <button
                      type="button"
                      className="weq-remote-account-row-action"
                      title={windowAction}
                      aria-label={`${windowAction}：${cfg.displayName || cfg.uin}`}
                      disabled={busy}
                      onClick={() => void openInInstance(cfg.configId)}
                    >
                      <ExternalLink size={18} aria-hidden />
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <button
          type="button"
          className="weq-remote-account-signout"
          disabled={busy}
          onClick={() => void signOut()}
        >
          <LogOut size={18} strokeWidth={1.8} aria-hidden />
          <span>退出登录</span>
        </button>
      </div>
    </Modal>
  );
}
