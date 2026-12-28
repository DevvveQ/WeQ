import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { trpc, client } from '../trpc/client';
import { leaveAccountForBootstrap } from '../lib/leaveAccount';
import { switchAccount, type SwitchTarget } from '../lib/switchAccount';
import { confirmMailAccountLeave } from '../state/mailDraft';
import { useDialog } from '../components/Dialog.shared';
import { shellBridge } from '../lib/target.shared';
import { accountGatewayPath, isAccountGateway, rememberRemoteAccount } from '../lib/accountGateway';
import { clearRemoteWorkspace } from '../lib/remoteWebStartup';

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 宽屏左栏菜单与竖屏「更多」账号选择页共用的本地账号读取和切换动作。 */
export function useLocalAccountSwitcher({
  enabled,
  currentUin,
  onClose,
}: {
  enabled: boolean;
  currentUin: string;
  onClose: () => void;
}) {
  const showError = useDialog((s) => s.showError);
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  // staleTime 0 + refetchOnMount always: 账号配置在 openAccount 后才落盘，
  // 需即时重拉，避免刚添加的账号在 5 分钟内不出现。
  const configs = trpc.bootstrap.listAccountConfigs.useQuery(undefined, {
    enabled: enabled && !isAccountGateway,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const instanceBridge =
    typeof window === 'undefined' ? undefined : shellBridge()?.accountInstances;
  const instanceConfigs = useQuery({
    queryKey: ['desktop-account-instances'],
    queryFn: () => instanceBridge?.list() ?? [],
    enabled: enabled && !!instanceBridge,
    staleTime: 0,
  });

  // 按 configId 识别当前账号：同一个 QQ 号可能同时有在线与静态两条记录。
  const currentConfig = trpc.account.getAccountConfig.useQuery(undefined, {
    enabled,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });
  const currentConfigId = currentConfig.data?.configId ?? null;

  const localConfigs = new Map((configs.data ?? []).map((cfg) => [cfg.configId, cfg]));
  const desktopAccounts = instanceBridge ? (instanceConfigs.data ?? []) : [];
  const instances = new Map(desktopAccounts.map((cfg) => [cfg.configId, cfg]));
  const accounts = new Map(
    [...(configs.data ?? []), ...desktopAccounts].map((cfg) => [cfg.configId, cfg]),
  );
  // configId 尚未取到时退回按 uin 过滤，避免把当前账号也列出来。
  const others = Array.from(accounts.values()).filter((c) =>
    currentConfigId ? c.configId !== currentConfigId : c.uin !== currentUin,
  );

  async function signOut(): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    if (!(await confirmMailAccountLeave())) {
      busyRef.current = false;
      setBusy(false);
      return;
    }
    if (isAccountGateway) {
      rememberRemoteAccount(undefined);
      clearRemoteWorkspace();
      await fetch(accountGatewayPath('/_weq/leave-account'), { method: 'POST' }).catch(
        () => undefined,
      );
      location.assign('/_weq/accounts');
      return;
    }
    onClose();
    try {
      await leaveAccountForBootstrap(queryClient);
    } catch (e) {
      showError('退出失败', errMsg(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  // 切号流程本体在 lib/switchAccount.ts —— 外部 MCP 触发的切换也走同一份实现。
  async function switchTo(cfg: SwitchTarget): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await switchAccount({
        queryClient,
        utils,
        target: cfg,
        currentConfigId,
        currentUin,
        onConfirmed: onClose,
        onError: (e) => showError('切换账号失败', errMsg(e)),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function openInInstance(configId: string): Promise<void> {
    if (busyRef.current || !instanceBridge) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await instanceBridge.open(configId);
      onClose();
    } catch (error) {
      showError('无法打开账号窗口', errMsg(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function openAccountPicker(): Promise<void> {
    if (busyRef.current || !instanceBridge?.newWindow) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await instanceBridge.newWindow();
      onClose();
    } catch (error) {
      showError('无法新建窗口', errMsg(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function deleteAccount(configId: string, onBefore?: () => void): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    onBefore?.();
    onClose();
    try {
      await client.bootstrap.deleteAccountConfig.mutate({ configId });
      void configs.refetch();
    } catch (e) {
      showError('删除失败', errMsg(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return {
    busy,
    configs,
    instanceConfigs,
    currentConfigId,
    instanceBridge,
    instances,
    localConfigs,
    others,
    signOut,
    switchTo,
    openInInstance,
    openAccountPicker,
    deleteAccount,
  };
}
