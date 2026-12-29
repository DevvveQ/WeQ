import { useContext, useEffect, useState, type ReactElement } from 'react';
import { RefreshCw } from 'lucide-react';
import { qqCapabilityAllowsOnline } from '@weq/service/qq-capability-mode';
import { trpc } from '../../trpc/client';
import { useViewState } from '../../state/view';
import { BeforeLoginSettingsContext } from './controls.shared';
import { Row, Toggle } from './controls';
import { describeProfileDecorationsSyncResult } from './ProfileDecorationsSettings.shared';

export function ProfileDecorationsSettings(): ReactElement {
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const openedUin = useViewState((s) => s.openedUin);
  const utils = trpc.useUtils();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const setAutoRefresh = trpc.bootstrap.setProfileDecorationsAutoRefresh.useMutation({
    onSuccess: () => utils.bootstrap.getSettings.invalidate(),
  });
  const syncNow = trpc.account.refreshProfileDecorations.useMutation();
  const [syncNotice, setSyncNotice] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    setSyncNotice(null);
  }, [openedUin]);

  const mode = settings.data?.qqCapabilityMode;
  const autoRefresh = settings.data?.profileDecorationsAutoRefresh === true;
  const canOnlineSync =
    mode !== undefined &&
    (qqCapabilityAllowsOnline(mode) ||
      ((mode === 'local' || mode === 'read-only') &&
        settings.data?.ptLoginCredentialsEnabled === true));
  const accountOpen = !beforeLogin && Boolean(openedUin);

  async function runSync(): Promise<void> {
    const startUin = openedUin;
    setSyncNotice(null);
    try {
      const result = await syncNow.mutateAsync();
      await Promise.all([
        utils.account.getHomeDress.invalidate(),
        utils.account.getSelfVip.invalidate(),
        utils.account.dressup.getState.invalidate(),
      ]);
      if (useViewState.getState().openedUin !== startUin) return;
      setSyncNotice(describeProfileDecorationsSyncResult(result));
    } catch (error) {
      if (useViewState.getState().openedUin !== startUin) return;
      setSyncNotice({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return (
    <>
      <Row
        settingId="profile-decorations-auto-refresh"
        label="自动更新装扮和会员徽章"
        desc="默认关闭。开启后，WeQ 可按现有在线权限在后台查询本人的装扮和会员徽章（7 天缓存）。关闭后保留已有资料，仍可手动同步。"
        control={
          <Toggle
            label="自动更新装扮和会员徽章"
            checked={autoRefresh}
            disabled={!settings.data || setAutoRefresh.isLoading}
            onChange={(enabled) => setAutoRefresh.mutate({ enabled })}
          />
        }
      />
      {setAutoRefresh.isError && (
        <p className="weq-set-note weq-set-note-warn" role="alert">
          设置未能保存，请重试。
        </p>
      )}
      {accountOpen && (
        <>
          <Row
            settingId="profile-decorations-sync-now"
            label="手动同步本人装扮和会员徽章"
            desc={
              canOnlineSync
                ? '立即按当前在线权限向 QQ 查询一次本人的装扮快照和会员徽章，不开启自动更新也可使用。'
                : '当前 QQ 能力档位未启用在线能力，需在「QQ → 能力档位」开启在线能力或低档位 pt_login 凭据后才能同步。'
            }
            control={
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                disabled={!canOnlineSync || syncNow.isLoading}
                onClick={() => void runSync()}
              >
                <RefreshCw
                  size={14}
                  className={syncNow.isLoading ? 'weq-spin' : undefined}
                  aria-hidden
                />
                {syncNow.isLoading ? '正在同步…' : '立即同步'}
              </button>
            }
          />
          {syncNotice && (
            <p
              className={syncNotice.ok ? 'weq-set-note' : 'weq-set-note weq-set-note-warn'}
              role={syncNotice.ok ? 'status' : 'alert'}
            >
              {syncNotice.message}
            </p>
          )}
        </>
      )}
    </>
  );
}
