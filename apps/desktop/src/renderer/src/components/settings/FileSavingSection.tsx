import type { ReactElement } from 'react';
import { FolderDown, FolderOpen, Info, RotateCcw } from 'lucide-react';
import type { ExportSaveMode } from '@weq/service';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';
import { SegmentedControl } from '../SegmentedControl';
import { useToast } from '../Toast.shared';
import { IS_WEB } from '../../lib/target.shared';
import { Card, QueryError, Row, SectionHeader } from './controls';
import { SETTINGS_PAGE_LABELS } from './navigation';
import '../../styles/save-preferences.css';

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function FileSavingSection(): ReactElement {
  const active = useTabActive();
  const pushToast = useToast((state) => state.push);
  const utils = trpc.useUtils();
  const settings = trpc.bootstrap.getSettings.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const pickExportDir = trpc.bootstrap.pickDefaultExportDir.useMutation();
  const pickExportSaveDir = trpc.bootstrap.pickExportSaveDirectory.useMutation();
  const setExportDir = trpc.bootstrap.setDefaultExportDir.useMutation();
  const setExportMode = trpc.bootstrap.setExportSaveMode.useMutation();
  const setExportDefaults = trpc.bootstrap.setExportSaveDefaults.useMutation();

  const ready = Boolean(settings.data) && !settings.error;
  const mode: ExportSaveMode = settings.data?.exportSaveMode ?? 'before';
  const defaultDir = settings.data?.defaultExportDir ?? null;
  const busy =
    pickExportDir.isLoading ||
    pickExportSaveDir.isLoading ||
    setExportDir.isLoading ||
    setExportMode.isLoading ||
    setExportDefaults.isLoading;
  const controlsDisabled = settings.isLoading || !ready || busy;

  function showError(title: string, detail: string): void {
    pushToast({ tone: 'error', title, message: detail });
  }

  async function refreshSettings(): Promise<void> {
    await Promise.allSettled([settings.refetch(), utils.bootstrap.getSettings.invalidate()]);
  }

  async function onPickExportDir(): Promise<void> {
    if (!ready) return;
    try {
      const picked = await pickExportDir.mutateAsync();
      if (!picked) return;
    } catch (error) {
      showError('选择默认保存目录失败', errMsg(error));
      return;
    }
    await refreshSettings();
    pushToast({ tone: 'success', title: '默认保存目录已更新' });
  }

  async function onChangeExportMode(nextMode: ExportSaveMode): Promise<void> {
    if (!ready || nextMode === mode) return;
    try {
      if (nextMode === 'preset' && !defaultDir) {
        const picked = await pickExportSaveDir.mutateAsync();
        if (!picked) return;
        await setExportDefaults.mutateAsync({ mode: 'preset', directory: picked });
      } else {
        await setExportMode.mutateAsync({ mode: nextMode });
      }
    } catch (error) {
      showError('更新默认保存方式失败', errMsg(error));
      return;
    }
    await refreshSettings();
  }

  async function onResetExportDir(): Promise<void> {
    if (!ready || !defaultDir) return;
    const switchedToAsk = mode === 'preset';
    try {
      await setExportDir.mutateAsync({ dir: null });
    } catch (error) {
      showError('清除默认保存目录失败', errMsg(error));
      return;
    }
    await refreshSettings();
    pushToast({
      tone: 'success',
      title: switchedToAsk ? '已清除默认保存目录，保存方式已切回每次询问' : '已清除默认保存目录',
    });
  }

  return (
    <div className="weq-set weq-save-preferences">
      <SectionHeader title={SETTINGS_PAGE_LABELS.saving} page="saving" />

      {settings.error ? (
        <QueryError
          message={`读取文件保存设置失败：${errMsg(settings.error)}`}
          retryLabel="重试读取文件保存设置"
          retrying={settings.isFetching}
          onRetry={() => void settings.refetch()}
        />
      ) : null}

      <Card
        title="默认保存"
        icon={<FolderDown size={15} strokeWidth={1.8} />}
        settingId="default-save"
        resetId="file-saving"
      >
        <Row
          settingId="default-save-mode"
          label="默认保存方式"
          desc={
            mode === 'preset'
              ? '导出和另存文件时直接保存到下方默认文件夹，不再每次询问。'
              : '导出和另存文件前弹出位置选择，记住上次同类保存位置。'
          }
          control={
            <SegmentedControl
              label="默认导出保存方式"
              value={mode}
              disabled={controlsDisabled}
              onChange={(next) => void onChangeExportMode(next)}
              options={[
                { value: 'before', label: '每次询问' },
                { value: 'preset', label: '自动保存' },
              ]}
            />
          }
        />

        <Row
          settingId="default-save-dir"
          label="默认保存目录"
          desc={
            defaultDir ? (
              <span className="weq-set-path" title={defaultDir}>
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden />
                <span className="weq-set-path-txt">{defaultDir}</span>
              </span>
            ) : settings.isLoading ? (
              '读取中…'
            ) : !ready ? (
              '设置暂不可用'
            ) : IS_WEB ? (
              '未设置，自动保存时默认使用服务器导出目录。'
            ) : (
              '未设置默认文件夹'
            )
          }
          control={
            <div className="weq-set-btn-group">
              <button
                type="button"
                className="weq-set-btn"
                disabled={controlsDisabled}
                onClick={() => void onPickExportDir()}
              >
                <FolderOpen size={14} strokeWidth={1.8} aria-hidden />
                {IS_WEB ? '使用服务器目录' : '选择目录'}
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-soft"
                disabled={controlsDisabled || !defaultDir}
                onClick={() => void onResetExportDir()}
              >
                <RotateCcw size={14} strokeWidth={1.8} aria-hidden />
                清除设置
              </button>
            </div>
          }
        />
      </Card>

      <div className="weq-set-note">
        <Info size={14} aria-hidden />
        <span>
          {IS_WEB
            ? '浏览器访问模式下，这里控制服务器端的保存位置；文件下载到本机的位置仍由浏览器决定。'
            : '适用于消息导出、媒体与群文件另存、相册导出、数据库解密导出等任务；通话录音目录请在「聊天 → 通话与录音」中单独设置。'}
        </span>
      </div>
    </div>
  );
}
