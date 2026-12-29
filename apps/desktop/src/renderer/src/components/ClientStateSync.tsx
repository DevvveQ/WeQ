import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useToast } from './Toast.shared';
import { displayPreferenceKeys } from '@weq/service/client-preferences';
import type { SettingsChange } from '@weq/service/settings-changes';
import { client, trpc } from '../trpc/client';
import { useViewState } from '../state/view';
import { useWorkspaceMenu } from '../state/workspaceMenu';
import { useNotificationPolicy } from '../lib/notificationPolicy';
import {
  remoteWorkspaceCheckPending,
  subscribeRemoteWorkspaceCheck,
} from '../lib/remoteWorkspaceCheck';
import { isWebTransportError } from '../lib/webTransportError';
import {
  acceptAccountState,
  acceptPreferences,
  accountReadFailed,
  bindAccountState,
  initializePreferences,
  invalidateAccountNotifications,
  markAccountReadFailed,
  migrateAccountState,
  RETRY_ACCOUNT_STATE,
  retryAccountRead,
  retryPreferences,
  startAccountRead,
  subscribeAccountRecords,
  useClientPreferences,
} from '../lib/clientPreferences';

function coalesceSnapshotReads(read: () => Promise<void>) {
  let running = false;
  let pending = false;
  let disposed = false;
  async function flush() {
    running = true;
    try {
      while (pending) {
        pending = false;
        await read();
      }
    } finally {
      running = false;
    }
  }
  return {
    request() {
      if (disposed) return;
      pending = true;
      if (!running) void flush();
    },
    dispose() {
      disposed = true;
      pending = false;
    },
  };
}

type SettingsUtils = ReturnType<typeof trpc.useUtils>;
const displaySettings = new Set<string>(displayPreferenceKeys);

function invalidateModelSettings(utils: SettingsUtils) {
  void utils.bootstrap.getAgentLabDefaultModel.invalidate();
  void utils.bootstrap.getDefaultVisionModel.invalidate();
  void utils.bootstrap.getDefaultEmbeddingModel.invalidate();
  void utils.bootstrap.getDefaultImageModel.invalidate();
}

function invalidateSettingsChange(utils: SettingsUtils, change?: SettingsChange) {
  void utils.bootstrap.getSettings.invalidate();
  void utils.settingsReset.presetMatch.invalidate();
  if (!change || change.fields.includes('dressToolsEnabled')) {
    void utils.bootstrap.getDevelopmentFeatures.invalidate();
  }
  if (
    !change ||
    change.fields.includes('qqCapabilityMode') ||
    change.fields.includes('autoAttachQq')
  ) {
    void utils.bootstrap.getFullModeState.invalidate();
    void utils.bootstrap.getQqClientSyncStatus.invalidate();
    void utils.account.getGroupAlbumAccessState.invalidate();
  }
  if (!change) {
    // 恢复、配置重读和旧宿主未提供字段时，保留完整校准。
    void utils.bootstrap.getOverviewStatus.invalidate();
    invalidateModelSettings(utils);
    void utils.bootstrap.localModelResources.invalidate();
    void utils.bootstrap.getLocalEngine.invalidate();
    void utils.settings.invalidate();
    void utils.account.intentSense.getStatus.invalidate();
    void utils.account.groupEvents.getStatus.invalidate();
    void utils.account.groupEvents.getGroupSettings.invalidate();
    void utils.account.groupEvents.getGroupState.invalidate();
    void utils.account.antiRecall.getStatus.invalidate();
    void utils.account.antiRecall.getTriggerNotice.invalidate();
    void utils.account.getAssistantConfig.invalidate();
    void utils.account.getAccountConfig.invalidate();
    void utils.account.dressup.getState.invalidate();
    void utils.account.annualReport.getManifest.invalidate();
    void utils.mail.preferences.invalidate();
    return true;
  }
  const { fields, groups, clientFields } = change;
  const models = fields.includes('agentLab');
  const notifications = fields.includes('notificationEvents');
  if (
    fields.some((field) =>
      [
        'qqCapabilityMode',
        'agentLab',
        'modelResources',
        'mcp',
        'oneBotByUin',
        'updateCheckPrerelease',
      ].includes(field),
    ) ||
    groups.includes('intent') ||
    groups.includes('groupEvents') ||
    groups.includes('antiRecall')
  ) {
    void utils.bootstrap.getOverviewStatus.invalidate();
  }
  if (models) invalidateModelSettings(utils);
  if (fields.includes('modelResources') || fields.includes('ocr')) {
    void utils.bootstrap.localModelResources.invalidate();
  }
  if (fields.includes('modelResources')) void utils.bootstrap.getLocalEngine.invalidate();
  if (models || fields.includes('modelResources') || groups.includes('intent')) {
    void utils.settings.intent.getStatus.invalidate();
    void utils.account.intentSense.getStatus.invalidate();
  }
  if (models || groups.includes('groupEvents')) {
    void utils.settings.groupEvents.getStatus.invalidate();
    void utils.account.groupEvents.getStatus.invalidate();
    void utils.account.groupEvents.getGroupSettings.invalidate();
    void utils.account.groupEvents.getGroupState.invalidate();
  }
  if (notifications || groups.includes('antiRecall')) {
    void utils.settings.antiRecall.getStatus.invalidate();
    void utils.account.antiRecall.getStatus.invalidate();
  }
  if (groups.includes('antiRecall')) void utils.account.antiRecall.getTriggerNotice.invalidate();
  if (groups.includes('assistant')) {
    void utils.settings.assistant.getConfig.invalidate();
    void utils.account.getAssistantConfig.invalidate();
  }
  if (groups.includes('dress')) {
    void utils.settings.dress.get.invalidate();
    void utils.account.dressup.getState.invalidate();
  }
  if (groups.includes('annualReport')) {
    void utils.settings.annualReport.get.invalidate();
    void utils.account.annualReport.getManifest.invalidate();
  }
  if (notifications || groups.includes('mail')) {
    void utils.settings.mail.get.invalidate();
    void utils.mail.preferences.invalidate();
  }
  if (clientFields.some((field) => field.startsWith('dataSaver'))) {
    void utils.settings.dataSaver.status.invalidate();
    void utils.settings.networkCost.invalidate();
  }
  return (
    notifications ||
    groups.includes('client') ||
    groups.includes('order') ||
    fields.some((field) => displaySettings.has(field))
  );
}

/** 应用只保留一份订阅；消息与首屏无需等待同步服务。 */
export function ClientStateSync() {
  const checkingWorkspace = useSyncExternalStore(
    subscribeRemoteWorkspaceCheck,
    remoteWorkspaceCheckPending,
  );
  const notificationSettings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: !checkingWorkspace,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (notificationSettings.data?.notificationEvents)
      useNotificationPolicy.getState().setEvents(notificationSettings.data.notificationEvents);
  }, [notificationSettings.data?.notificationEvents]);
  const utils = trpc.useUtils();
  const uin = useViewState((state) => state.openedUin);
  const config = trpc.account.getAccountConfig.useQuery(undefined, { enabled: Boolean(uin) });
  const saveError = useClientPreferences((state) => state.error);
  const accountUnavailable = useSyncExternalStore(subscribeAccountRecords, accountReadFailed);
  const [readFailures, setReadFailures] = useState(0);
  const refreshPreferences = useRef<(() => void) | null>(null);
  const configId = config.data?.uin === uin ? config.data.configId : undefined;
  useEffect(() => {
    // 离线工作区先可见，此时传输层尚不允许读取共享设置。
    if (checkingWorkspace) return;
    let active = true;
    let initialize = false;
    let initFailed = false;
    const snapshots = coalesceSnapshotReads(async () => {
      if (initialize) {
        initialize = false;
        await initializePreferences().then(
          () => {
            initFailed = false;
            if (active) setReadFailures(0);
          },
          (error) => {
            initFailed = true;
            if (active && !remoteWorkspaceCheckPending() && !isWebTransportError(error))
              setReadFailures((count) => count + 1);
          },
        );
      } else {
        await client.clientState.snapshot
          .query()
          .then((snapshot) => {
            if (active) {
              acceptPreferences(snapshot);
              setReadFailures(0);
            }
          })
          .catch(() => {});
      }
    });
    const refresh = (invalidate: boolean) => {
      if (!active || remoteWorkspaceCheckPending()) return;
      initialize = true;
      snapshots.request();
      if (invalidate) {
        void utils.bootstrap.getSettings.invalidate();
        void utils.bootstrap.getDevelopmentFeatures.invalidate();
        void utils.settingsReset.presetMatch.invalidate();
        invalidateModelSettings(utils);
      }
    };
    refreshPreferences.current = () => refresh(true);
    refresh(false);
    let startedOnce = false;
    const sub = client.clientState.changed.subscribe(undefined, {
      onStarted: () => {
        if (!startedOnce) {
          startedOnce = true;
          if (!initFailed) return;
        }
        refresh(true);
      },
      onData: (event) => {
        if (active && invalidateSettingsChange(utils, event.settings)) snapshots.request();
      },
    });
    return () => {
      active = false;
      refreshPreferences.current = null;
      snapshots.dispose();
      sub.unsubscribe();
    };
  }, [checkingWorkspace, utils]);
  useEffect(() => {
    const refresh = () => {
      const state = useWorkspaceMenu.getState();
      if (state.taskScope) state.syncTasks(state.taskScope, state.taskItems);
    };
    window.addEventListener('weq-shared-account-state', refresh);
    return () => window.removeEventListener('weq-shared-account-state', refresh);
  }, []);
  useEffect(() => {
    if (!uin || !configId) {
      bindAccountState(null);
      return;
    }
    const binding = { expectedAccountUin: uin, expectedAccountConfigId: configId };
    bindAccountState(binding);
    let active = true;
    const snapshots = coalesceSnapshotReads(async () => {
      const request = startAccountRead();
      await client.clientState.accountSnapshot
        .query(binding)
        .then(
          async (snapshot) => {
            if (active && acceptAccountState(snapshot, binding, request)) {
              await migrateAccountState(binding);
            }
          },
          () => {
            if (active) markAccountReadFailed(request);
          },
        )
        .catch(() => {});
    });
    snapshots.request();
    window.addEventListener(RETRY_ACCOUNT_STATE, snapshots.request);
    const sub = client.clientState.accountChanged.subscribe(binding, {
      onStarted: snapshots.request,
      onData: (event) => {
        if (!active) return;
        if (event.section === 'notifications') invalidateAccountNotifications();
        if (event.section === 'assistantSessions') {
          void utils.account.listAssistantSessions.invalidate();
          return;
        }
        if (event.section === 'reads') {
          const keys = event.changedKeys?.map((key) =>
            key.startsWith('unread:') ? key.slice('unread:'.length) : key,
          );
          if (!keys?.length) {
            void utils.account.listAssistantSessions.invalidate();
            void utils.account.listAgentLabPersonas.invalidate();
            void utils.account.listAgentLabGroups.invalidate();
            void utils.account.listOfficialAccounts.invalidate();
            void utils.account.listServiceAccounts.invalidate();
            void utils.account.guildDirectListSessions.invalidate();
          } else {
            const scopes = new Set<string>();
            let unknown = false;
            for (const key of keys) {
              if (key.startsWith('assistant:')) scopes.add('assistant');
              else if (key.startsWith('persona:')) scopes.add('persona');
              else if (key.startsWith('clone-group:')) scopes.add('clone-group');
              else if (key.startsWith('official:')) scopes.add('official');
              else if (key.startsWith('service:')) scopes.add('service');
              else if (key.startsWith('guild:')) scopes.add('guild');
              else unknown = true;
            }
            if (unknown || scopes.has('assistant'))
              void utils.account.listAssistantSessions.invalidate();
            if (unknown || scopes.has('persona'))
              void utils.account.listAgentLabPersonas.invalidate();
            if (unknown || scopes.has('clone-group'))
              void utils.account.listAgentLabGroups.invalidate();
            if (unknown || scopes.has('official'))
              void utils.account.listOfficialAccounts.invalidate();
            if (unknown || scopes.has('service'))
              void utils.account.listServiceAccounts.invalidate();
            if (unknown || scopes.has('guild'))
              void utils.account.guildDirectListSessions.invalidate();
          }
        }
        if (event.section === 'drafts') {
          window.dispatchEvent(new Event('weq-shared-drafts'));
          const key = event.draftKey;
          if (!key) {
            void utils.account.listDrafts.invalidate();
            void utils.mergeForward.workspaceDrafts.invalidate();
            void utils.mergeForward.archiveList.invalidate();
            void utils.account.listAssistantSessions.invalidate();
            void utils.account.listAgentLabPersonas.invalidate();
            void utils.account.listAgentLabGroups.invalidate();
          } else if (key.startsWith('virtual:clone:persona:')) {
            void utils.account.listAgentLabPersonas.invalidate();
          } else if (key.startsWith('virtual:clone:group:')) {
            void utils.account.listAgentLabGroups.invalidate();
          } else if (key.startsWith('assistant:')) {
            void utils.account.listAssistantSessions.invalidate();
          } else if (
            key.startsWith('composition:') ||
            key.startsWith('merge-forward') ||
            key.includes('mergeForward')
          ) {
            void utils.mergeForward.workspaceDrafts.invalidate();
            void utils.mergeForward.archiveList.invalidate();
          } else {
            void utils.account.listDrafts.invalidate();
          }
        } else snapshots.request();
      },
    });
    return () => {
      active = false;
      window.removeEventListener(RETRY_ACCOUNT_STATE, snapshots.request);
      snapshots.dispose();
      sub.unsubscribe();
      bindAccountState(null);
    };
  }, [uin, configId, utils]);
  useEffect(() => {
    const key = 'client-preferences-sync';
    const toast = useToast.getState();
    if (!saveError && (checkingWorkspace || (!readFailures && !accountUnavailable))) return;
    toast.push({
      key,
      appWide: true,
      system: false,
      tone: 'error',
      event: 'failure',
      title: saveError
        ? '设置未保存'
        : accountUnavailable
          ? '账号设置读取失败'
          : '共享设置读取失败',
      summary: saveError
        ? '已保留你的更改，请重试。'
        : accountUnavailable
          ? '群消息提醒已暂停，请检查连接后重试。'
          : '请检查连接后重试。',
      detail: saveError || undefined,
      ttl: 0,
      action: {
        label: '重试',
        showLabel: true,
        keepOpen: true,
        run: () => {
          if (saveError) retryPreferences();
          if (accountUnavailable) retryAccountRead();
          if (saveError || readFailures) refreshPreferences.current?.();
        },
      },
      onManualDismiss: () => {
        setReadFailures(0);
        if (saveError) useClientPreferences.setState({ error: '' });
      },
    });
    return () => toast.resolve(key);
  }, [saveError, checkingWorkspace, readFailures, accountUnavailable]);
  return null;
}
