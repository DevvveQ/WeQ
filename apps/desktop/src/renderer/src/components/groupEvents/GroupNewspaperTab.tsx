/**
 * 群聊事件「报纸」页签：
 * - 2 套出版级版式切换（经典复古油墨报 / 现代杂志特刊）；
 * - 纯本地 0 AI 秒出档 / 可选 AI 编辑润色一键切换；
 * - 群内真实配图开关与挑图面板；
 * - 高清长图 PNG 导出（复用 analyticsShot.ts / analytics_export.ts，Web 端自动降级 Canvas PNG 下载）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Download,
  Image as ImageIcon,
  Loader2,
  MapPin,
  Newspaper,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type {
  GenerationMode,
  GroupEvent,
  GroupNewspaperDraft,
  NewspaperEditionStyle,
} from '@weq/service';
import { trpc, client } from '../../trpc/client';
import { cn } from '../../im-template/template/classNames';
import { EmptyState } from '../EmptyState';
import { canExportAnalyticsCard, exportAnalyticsCard } from '../analyticsShot';
import { useToastApi } from '../Toast.shared';
import { savedFileNotificationSource } from '../../lib/notificationNavigation.shared';
import { useViewState } from '../../state/view';
import { requestOpenSettings } from '../../lib/callSettingsBridge';
import type { ResolvedRange } from '../GroupEventsDialog.shared';
import { GroupNewspaperView } from './GroupNewspaperView';
import { GroupEventPhotoImg } from './photoUrl';
import { downloadNewspaperCanvasPng } from './newspaperCanvasExport';

export interface GroupNewspaperTabProps {
  groupId: string;
  groupName: string;
  events: readonly GroupEvent[];
  filterRange: ResolvedRange;
  textConfigured: boolean;
  onLocateSource: (messageKey: string) => void;
  onGoTimeline: () => void;
  onCloseDialog: () => void;
}

export function GroupNewspaperTab({
  groupId,
  groupName,
  events,
  filterRange,
  textConfigured,
  onLocateSource,
  onGoTimeline,
  onCloseDialog,
}: GroupNewspaperTabProps) {
  const toast = useToastApi();
  const [editionStyle, setEditionStyle] = useState<NewspaperEditionStyle>('vintage');
  const [mode, setMode] = useState<GenerationMode>('local');
  const [draft, setDraft] = useState<GroupNewspaperDraft | null>(null);
  const [showPhotos, setShowPhotos] = useState(true);
  const [photoPickerOpen, setPhotoPickerOpen] = useState(false);
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const generateMutation = trpc.account.groupEvents.generateNewspaper.useMutation();
  const mutateRef = useRef(generateMutation.mutateAsync);
  mutateRef.current = generateMutation.mutateAsync;

  const requestRange = useMemo(() => {
    if (filterRange.kind === 'bounded') {
      return { from: filterRange.from, to: filterRange.to };
    }
    return {};
  }, [filterRange]);

  const eventIds = useMemo(() => events.map((e) => e.id), [events]);
  const eventSignature = useMemo(
    () => `${groupId}:${requestRange.from ?? 0}:${requestRange.to ?? 0}:${eventIds.join(',')}`,
    [groupId, requestRange.from, requestRange.to, eventIds],
  );

  const runGenerate = useCallback(
    async (targetMode: GenerationMode, targetStyle: NewspaperEditionStyle) => {
      if (events.length === 0) return;
      setErrorMsg(null);
      try {
        const result = await mutateRef.current({
          groupId,
          groupName,
          from: requestRange.from,
          to: requestRange.to,
          eventIds,
          mode: targetMode,
          editionStyle: targetStyle,
        });
        setDraft(result);
        setSelectedPhotoIds(result.photos.map((p) => p.photo.id));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [events.length, groupId, groupName, requestRange.from, requestRange.to, eventIds],
  );

  // 首次进入或时间范围/事件变化时，零延迟自动排出纯本地 0 AI 报纸
  const lastAutoSigRef = useRef<string>('');
  useEffect(() => {
    if (events.length === 0) {
      setDraft(null);
      return;
    }
    if (lastAutoSigRef.current === eventSignature) return;
    lastAutoSigRef.current = eventSignature;
    setMode('local');
    void runGenerate('local', editionStyle);
  }, [events.length, eventSignature, editionStyle, runGenerate]);

  const handleModeSwitch = (nextMode: GenerationMode) => {
    setMode(nextMode);
    void runGenerate(nextMode, editionStyle);
  };

  const handleTogglePhoto = (photoId: string) => {
    setSelectedPhotoIds((prev) =>
      prev.includes(photoId) ? prev.filter((id) => id !== photoId) : [...prev, photoId],
    );
  };

  const handleExportPng = async () => {
    if (!draft || exporting) return;
    setExporting(true);
    try {
      const payloadData = {
        draft,
        editionStyle,
        showPhotos,
        selectedPhotoIds,
      };
      if (canExportAnalyticsCard()) {
        const account = useViewState.getState().openedUin;
        const config = await client.account.getAccountConfig.query().catch(() => null);
        const result = await exportAnalyticsCard({
          kind: 'newspaper',
          title: groupName || groupId,
          label: editionStyle === 'magazine' ? '群聊特刊' : '群聊日报',
          periodLabel: draft.rangeLabel,
          groupCode: groupId,
          groupName,
          expectedAccountUin: account ?? undefined,
          expectedAccountConfigId: config?.configId,
          data: payloadData,
        });
        if (result.taskId) {
          toast.push({
            tone: 'info',
            title: '正在导出高清长图',
            detail: '已提交至后台导出任务，完成后自动提示。',
          });
          return;
        }
        if (result.saved) {
          toast.push({
            tone: 'success',
            title: '报纸长图已保存',
            detail: result.path,
            source: savedFileNotificationSource(result.path),
          });
          return;
        }
        if (result.canceled) return;
        // 独立 Web 服务无桌面渲染引擎时，自动降级为浏览器 Canvas PNG 下载
        await downloadNewspaperCanvasPng(draft, editionStyle, showPhotos, selectedPhotoIds);
        toast.push({
          tone: 'success',
          title: '报纸长图已下载',
          detail: '已通过浏览器高清画布导出 PNG。',
        });
        return;
      }

      await downloadNewspaperCanvasPng(draft, editionStyle, showPhotos, selectedPhotoIds);
      toast.push({
        tone: 'success',
        title: '报纸长图已下载',
        detail: '已保存为高清 PNG 长图。',
      });
    } catch (err) {
      toast.push({
        tone: 'error',
        title: '导出长图失败',
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setExporting(false);
    }
  };

  if (events.length === 0) {
    return (
      <div className="weq-ge-page" role="tabpanel" aria-label="群聊报纸">
        <EmptyState
          compact
          icon={<Newspaper />}
          title="还没有可用于排版的事件"
          body="先在「时间线」整理群聊消息，就能 0 AI 秒出出版级群聊日报与杂志特刊。"
          action={
            <button
              type="button"
              className="weq-set-btn weq-set-btn-primary"
              onClick={onGoTimeline}
            >
              去时间线整理
            </button>
          }
        />
      </div>
    );
  }

  const allPhotos = draft?.allPhotos ?? [];
  const activePhotoCount = showPhotos ? selectedPhotoIds.length : 0;

  return (
    <div className="weq-ge-page weq-ge-ext-page" role="tabpanel" aria-label="群聊报纸">
      <div className="weq-ge-ext-toolbar">
        <div className="weq-ge-ext-toolbar-group">
          <div className="weq-ge-tabs weq-ge-quiet-switch" role="radiogroup" aria-label="报纸版式">
            <button
              type="button"
              role="radio"
              aria-checked={editionStyle === 'vintage'}
              className={cn('weq-ge-tab', editionStyle === 'vintage' && 'is-active')}
              onClick={() => setEditionStyle('vintage')}
            >
              <Newspaper size={13} aria-hidden />
              经典复古油墨报
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={editionStyle === 'magazine'}
              className={cn('weq-ge-tab', editionStyle === 'magazine' && 'is-active')}
              onClick={() => setEditionStyle('magazine')}
            >
              <BookOpen size={13} aria-hidden />
              现代杂志特刊
            </button>
          </div>

          <div className="weq-ge-tabs weq-ge-quiet-switch" role="radiogroup" aria-label="生成档位">
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'local'}
              disabled={generateMutation.isPending}
              className={cn('weq-ge-tab', mode === 'local' && 'is-active')}
              onClick={() => handleModeSwitch('local')}
            >
              纯本地 0 AI
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'ai'}
              disabled={generateMutation.isPending}
              className={cn('weq-ge-tab', mode === 'ai' && 'is-active')}
              title={
                textConfigured
                  ? '调用已配置文本模型按编辑部口吻润色'
                  : '未配置文本模型时将自动保留纯本地版面'
              }
              onClick={() => handleModeSwitch('ai')}
            >
              <Sparkles size={13} aria-hidden />
              AI 润色
            </button>
          </div>
        </div>

        <div className="weq-ge-ext-toolbar-group">
          <button
            type="button"
            role="switch"
            aria-checked={showPhotos}
            className={cn('weq-ge-quote-toggle', showPhotos && 'is-on')}
            onClick={() => setShowPhotos((v) => !v)}
          >
            <ImageIcon size={13} aria-hidden />
            <span>
              嵌入群图{allPhotos.length > 0 ? ` (${activePhotoCount}/${allPhotos.length})` : ''}
            </span>
            <span className="weq-ge-switch" aria-hidden>
              <span />
            </span>
          </button>

          {allPhotos.length > 0 ? (
            <button
              type="button"
              className={cn('weq-set-btn', photoPickerOpen && 'weq-set-btn-soft')}
              onClick={() => setPhotoPickerOpen((v) => !v)}
            >
              <SlidersHorizontal size={13} aria-hidden />
              挑图
            </button>
          ) : null}

          <button
            type="button"
            className="weq-set-btn"
            disabled={generateMutation.isPending}
            onClick={() => void runGenerate(mode, editionStyle)}
          >
            {generateMutation.isPending ? (
              <Loader2 size={13} className="is-spin" aria-hidden />
            ) : (
              <RefreshCw size={13} aria-hidden />
            )}
            重排
          </button>

          <button
            type="button"
            className="weq-set-btn weq-set-btn-primary"
            disabled={!draft || exporting || generateMutation.isPending}
            onClick={() => void handleExportPng()}
          >
            {exporting ? (
              <Loader2 size={13} className="is-spin" aria-hidden />
            ) : (
              <Download size={13} aria-hidden />
            )}
            {exporting ? '导出中…' : '导出高清长图'}
          </button>
        </div>
      </div>

      {draft?.aiFallbackReason ? (
        <div className="weq-group-events-banner is-warn" role="status">
          <AlertTriangle size={14} aria-hidden />
          <span>{draft.aiFallbackReason}</span>
          {!textConfigured ? (
            <button
              type="button"
              className="weq-set-btn weq-set-btn-soft"
              onClick={() => {
                onCloseDialog();
                requestOpenSettings('groupEvents');
              }}
            >
              去配置模型
            </button>
          ) : null}
        </div>
      ) : null}

      {errorMsg ? (
        <div className="weq-group-events-banner is-error" role="alert">
          <AlertTriangle size={14} aria-hidden />
          <span>编排失败：{errorMsg}</span>
        </div>
      ) : null}

      {photoPickerOpen && allPhotos.length > 0 ? (
        <section className="weq-ge-photo-picker" aria-label="挑选嵌入报纸的真实群图">
          <div className="weq-ge-photo-picker-head">
            <span>
              共从事件时段内抽取出 <strong>{allPhotos.length}</strong>{' '}
              张去重群内实拍（已自动过滤闪照与表情占位）
            </span>
            <div className="weq-ge-photo-picker-actions">
              <button
                type="button"
                className="weq-ge-inline-link"
                onClick={() => setSelectedPhotoIds(allPhotos.slice(0, 8).map((p) => p.id))}
              >
                全选前 8 张
              </button>
              <button
                type="button"
                className="weq-ge-inline-link"
                onClick={() => setSelectedPhotoIds([])}
              >
                清空
              </button>
            </div>
          </div>
          <div className="weq-ge-photo-picker-grid">
            {allPhotos.map((photo) => {
              const checked = selectedPhotoIds.includes(photo.id);
              return (
                <div
                  key={photo.id}
                  className={cn('weq-ge-photo-pick-item', checked && 'is-selected')}
                >
                  <button
                    type="button"
                    className="weq-ge-photo-pick-thumb"
                    aria-pressed={checked}
                    onClick={() => handleTogglePhoto(photo.id)}
                  >
                    <GroupEventPhotoImg photo={photo} alt={photo.captionHint} />
                    <span className="weq-ge-photo-pick-check" aria-hidden>
                      {checked ? <Check size={12} /> : null}
                    </span>
                  </button>
                  <div className="weq-ge-photo-pick-meta">
                    <span title={photo.captionHint}>{photo.senderName}</span>
                    <button
                      type="button"
                      className="weq-ge-paper-source-btn"
                      title="跳转到发送此图的原消息"
                      onClick={() => onLocateSource(photo.messageKey)}
                    >
                      <MapPin size={10} aria-hidden />
                      原消息
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {generateMutation.isPending && !draft ? (
        <div className="weq-group-events-loading">
          <Loader2 size={16} className="is-spin" aria-hidden />
          {mode === 'ai' ? '编辑部正在润色标题与图注…' : '正在抽取群图并瞬时排版…'}
        </div>
      ) : draft ? (
        <div className="weq-ge-paper-stage">
          {generateMutation.isPending ? (
            <div className="weq-ge-paper-busy-pill" role="status">
              <Loader2 size={13} className="is-spin" aria-hidden />
              <span>{mode === 'ai' ? 'AI 编辑部润色中…' : '重新排版中…'}</span>
            </div>
          ) : null}
          <GroupNewspaperView
            draft={draft}
            editionStyle={editionStyle}
            showPhotos={showPhotos}
            selectedPhotoIds={selectedPhotoIds}
            onLocateSource={onLocateSource}
          />
        </div>
      ) : null}
    </div>
  );
}
