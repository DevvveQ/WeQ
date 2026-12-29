import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import { AlertTriangle, FileCode2, FileImage, FileText, LoaderCircle, Share2 } from 'lucide-react';
import type { EndPageData, ExportSavePolicy } from '@weq/service';
import { isAllTimeYear, reportPeriodLabel } from '@weq/service/report-time';
import { client } from '../../../trpc/client';
import { useToast } from '../../../components/Toast.shared';
import { Modal } from '../../../components/Dialog';
import { PageFrame, type ReportPageProps } from '../pageFrame';
import { useReportView } from '../reportContext';
import type { ExportSlide, ReportHtmlBubbleSkin } from '../exportHtml';
import { QzoneShareLightbox } from '../QzoneShareLightbox';
import type { AnalysisScope } from '../../analysis/model';
import { useExportSavePolicy } from '../../../hooks/useExportSavePolicy';
import { ServerSavePrompt } from '../../../components/ServerSavePrompt';
import { IS_WEB } from '../../../lib/target.shared';
import { clientSurface } from '../../../lib/clientSurface';
import { useWorkspaceMenu } from '../../../state/workspaceMenu';
import {
  annualReportExportOutput,
  estimateLongImageHeightPx,
  LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD,
} from '../../../../../shared/annual_report_export';
import '../../../styles/annual-report-save.css';

type ExportKind = 'long' | 'html' | 'pdf';
type DeckSummary = { total: number; ready: number; pending: number; failed: number };

const EXPORT_KIND_LABEL: Record<ExportKind, string> = {
  long: '长图',
  html: 'HTML',
  pdf: 'PDF',
};

function fmt(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(n);
}

/** 判断一条导出协议 URL 是否请求装扮字体字节。 */
function isDressFontAssetUrl(url: string): boolean {
  return /(?:^weq-media:\/\/|\/_media\/)dressfont\b/i.test(url);
}

/** 一条协议 URL → base64 → data URI（同时支持图片与装扮字体 ttf/otf/woff）。 */
async function resolveAssetDataUri(url: string, scope?: AnalysisScope): Promise<string | null> {
  const base64 = await client.account.annualReport.resolveMediaBase64.mutate({ url, ...scope });
  if (!base64) return null;
  if (isDressFontAssetUrl(url)) {
    const mime = base64.startsWith('T1RUTw')
      ? 'font/otf'
      : base64.startsWith('d09GMg')
        ? 'font/woff2'
        : base64.startsWith('d09GRg')
          ? 'font/woff'
          : 'font/ttf';
    return `data:${mime};base64,${base64}`;
  }
  // 按 base64 前缀挑 MIME：png / jpeg / gif / webp（协议层只回图片字节）。
  const mime = base64.startsWith('iVBOR')
    ? 'image/png'
    : base64.startsWith('/9j/')
      ? 'image/jpeg'
      : base64.startsWith('R0lGOD')
        ? 'image/gif'
        : base64.startsWith('UklGR')
          ? 'image/webp'
          : 'image/png';
  return `data:${mime};base64,${base64}`;
}

const EXPORT_OPTIONS: Array<{
  kind: ExportKind;
  label: string;
  hint: string;
  icon: typeof FileImage;
}> = [
  { kind: 'long', label: '长图', hint: '拼成一张分享图', icon: FileImage },
  { kind: 'html', label: 'HTML', hint: '离线可打开', icon: FileCode2 },
  { kind: 'pdf', label: 'PDF', hint: 'A4 逐页排版', icon: FileText },
];

/**
 * 结尾页 —— 一句收束的话 + 把报告带走的三个出口。
 * 与开篇同一套排印语言：出血描边字衬底、发丝线、逐层浮现。
 */
export function EndPage({ page, data, active }: ReportPageProps<EndPageData>): ReactElement {
  const reportView = useReportView();
  const { year, slides, readScope, overlayHostRef } = reportView;
  const reportFontId = reportView.reportFontId ?? 0;
  const deckSummary = (reportView as typeof reportView & { deckSummary?: DeckSummary }).deckSummary;
  const standalone = clientSurface() === 'standalone-web';
  const exportOptions = standalone
    ? EXPORT_OPTIONS.filter(({ kind }) => kind === 'html')
    : EXPORT_OPTIONS;
  const save = useExportSavePolicy();
  const identity = useMemo(
    () => JSON.stringify([year, readScope?.expectedAccountUin, readScope?.expectedAccountConfigId]),
    [year, readScope],
  );
  const latest = useRef<string | null>(identity);
  latest.current = identity;
  const cancelLocation = useRef(save.chooseServerLocation);
  cancelLocation.current = save.chooseServerLocation;
  useEffect(() => {
    latest.current = identity;
    const dismiss = cancelLocation.current;
    return () => {
      latest.current = null;
      dismiss(null);
    };
  }, [identity]);
  const pending = useRef(false);
  const source = useRef<{ identity: string; scope: AnalysisScope | null }>({
    identity,
    scope: readScope ?? save.binding,
  });
  if (source.current.identity !== identity)
    source.current = { identity, scope: readScope ?? save.binding };
  if (!source.current.scope && save.binding) source.current.scope = { ...save.binding };
  const reportScope = source.current.scope;
  const scopeMatches = Boolean(
    reportScope &&
      save.binding &&
      reportScope.expectedAccountUin === save.binding.expectedAccountUin &&
      reportScope.expectedAccountConfigId === save.binding.expectedAccountConfigId,
  );
  const pushToast = useToast((s) => s.push);
  const [busy, setBusy] = useState<ExportKind | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [pendingConfirmKind, setPendingConfirmKind] = useState<ExportKind | null>(null);
  const confirmTitleId = useId();
  /** QQ 是否在线。分享走 qzone web cgi，需要在线实例和可用域名凭据。 */
  const [qqOnline, setQqOnline] = useState(false);
  const allTime = isAllTimeYear(year);

  const deckIncomplete = Boolean(
    deckSummary &&
      deckSummary.total > 0 &&
      (deckSummary.pending > 0 || deckSummary.failed > 0 || deckSummary.ready < deckSummary.total),
  );

  /**
   * 分享按钮固定常驻，避免异步探测在线态时挤动右侧导出按钮；仅 QQ 在线时可点击。
   */
  useEffect(() => {
    if (!active || standalone) return;
    let cancelled = false;
    void client.account.getGroupAlbumAccessState
      .query()
      .then((state) => {
        if (!cancelled) setQqOnline(state.qqOnline);
      })
      .catch(() => {
        if (!cancelled) setQqOnline(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, standalone, identity]);

  // 仅在保存位置确认或提交分享后读取图片、字体并拼装文档。
  async function buildHtmlWithAssets(
    selectedSlides: ExportSlide[],
    isCurrent?: () => boolean,
  ): Promise<string> {
    const { buildReportHtml, preloadReportAssets } = await import('../exportHtml');
    const bubbleSkins = new Map<number, ReportHtmlBubbleSkin>();
    const dressSlide = selectedSlides.find((s) => s.page.id === 'dress');
    const prefetchDress = client.account.annualReport.prefetchDress;
    if (prefetchDress && (dressSlide || reportFontId > 0)) {
      const dressData = (dressSlide?.data ?? {}) as {
        outfits?: Array<{ bubbleId?: number; fontId?: number; widgetId?: number }>;
        bubble?: { items?: Array<{ itemId?: number }> };
        font?: { items?: Array<{ itemId?: number }> };
        widget?: { items?: Array<{ itemId?: number }> };
      };
      const hero = dressData.outfits?.[0];
      const bubbles = [
        ...new Set([
          hero?.bubbleId ?? 0,
          ...(dressData.bubble?.items ?? []).slice(0, 5).map((i) => Number(i.itemId ?? 0)),
        ]),
      ].filter((id) => id > 0);
      const fonts = [
        ...new Set([
          reportFontId,
          hero?.fontId ?? 0,
          ...(dressData.font?.items ?? []).slice(0, 5).map((i) => Number(i.itemId ?? 0)),
        ]),
      ].filter((id) => id > 0);
      const widgets = [
        ...new Set([
          hero?.widgetId ?? 0,
          ...(dressData.widget?.items ?? []).slice(0, 5).map((i) => Number(i.itemId ?? 0)),
        ]),
      ].filter((id) => id > 0);
      if (bubbles.length > 0 || fonts.length > 0 || widgets.length > 0) {
        try {
          const resolved = await prefetchDress.mutate({ bubbles, fonts, widgets });
          if (resolved?.bubbles) {
            for (const [id, skin] of Object.entries(resolved.bubbles)) {
              if (skin && typeof skin === 'object' && 'slice' in skin) {
                bubbleSkins.set(Number(id), skin as ReportHtmlBubbleSkin);
              }
            }
          }
        } catch {
          // 离线或单款资源缺失时静默降级，继续导出。
        }
      }
    }
    if (isCurrent && !isCurrent()) return '';
    let selfUin = reportScope?.expectedAccountUin || undefined;
    let selfNick: string | undefined;
    if (dressSlide && client.account.getSelfProfile) {
      try {
        const profile = await client.account.getSelfProfile.query();
        if (profile?.uin) selfUin = String(profile.uin);
        if (profile?.nick) selfNick = profile.nick;
      } catch {
        // 资料读取失败时使用当前账号 UIN 与默认首字兜底。
      }
    }
    if (isCurrent && !isCurrent()) return '';
    const assets = await preloadReportAssets(
      selectedSlides,
      (url) => resolveAssetDataUri(url, reportScope ?? undefined),
      isCurrent,
      {
        reportFontId: reportFontId > 0 ? reportFontId : undefined,
        selfUin,
      },
    );
    return isCurrent && !isCurrent()
      ? ''
      : buildReportHtml(year, selectedSlides, assets, {
          reportFontId: reportFontId > 0 ? reportFontId : undefined,
          selfUin,
          selfNick,
          bubbleSkins: bubbleSkins.size > 0 ? bubbleSkins : undefined,
        });
  }

  function requestExport(kind: ExportKind): void {
    if (pending.current || !scopeMatches || !reportScope) return;
    if (deckIncomplete) {
      setPendingConfirmKind(kind);
      return;
    }
    void runExport(kind);
  }

  async function runExport(kind: ExportKind, intent?: ExportSavePolicy): Promise<void> {
    if (pending.current || !scopeMatches || !reportScope) return;
    pending.current = true;
    setBusy(kind);
    const current = () => latest.current === identity && save.isCurrent();
    const selected = { year, ...reportScope };
    try {
      const output = annualReportExportOutput(year, kind === 'long' ? 'png' : kind);
      const policy = await save.prepareSave(intent, {
        kind: 'file',
        name: output.name,
        format: output.extension,
      });
      if (!policy || !current()) return;
      const exportSlides = [...slides];
      const payload = await buildHtmlWithAssets(exportSlides, current);
      if (!current()) return;
      const input = { ...selected, html: payload, savePolicy: policy };
      const taskId =
        kind === 'html'
          ? await client.account.annualReport.exportHtml.mutate(input)
          : kind === 'pdf'
            ? await client.account.annualReport.exportPdf.mutate(input)
            : await client.account.annualReport.exportLongImage.mutate(input);
      if (taskId && current()) {
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const estimatedHeight =
          kind === 'long' ? estimateLongImageHeightPx(exportSlides.length, dpr) : 0;
        const tallHint =
          kind === 'long' && estimatedHeight > LONG_IMAGE_COMPRESS_HEIGHT_THRESHOLD
            ? `长图预计高约 ${fmt(estimatedHeight)} px，直接转发微信/QQ 易被压缩，建议用原图或文件发送。`
            : '已加入任务列表，可继续导出其他格式';
        pushToast({
          tone: 'info',
          title: `已提交 ${EXPORT_KIND_LABEL[kind]} 导出任务`,
          summary: tallHint,
          action: {
            label: '查看任务',
            icon: 'task',
            run: () => useWorkspaceMenu.getState().focusTask(taskId),
          },
        });
      }
    } catch (error) {
      if (current())
        pushToast({
          tone: 'error',
          title: '导出失败',
          detail: error instanceof Error ? error.message : String(error),
        });
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  const takeLabel = isAllTimeYear(data.year)
    ? '把这份历史回忆带走'
    : `把这份 ${reportPeriodLabel(data.year)} 带走`;

  return (
    <PageFrame page={page} active={active} ghost="FIN" ghostPlacement="center">
      <div
        className="weq-end"
        onWheelCapture={(event) => {
          // 画布仍可滚动时，保留原生滚动，不交给报告舞台翻页。
          const canvas = event.currentTarget.parentElement;
          if (
            canvas &&
            ((event.deltaY > 0 &&
              canvas.scrollTop + canvas.clientHeight < canvas.scrollHeight - 1) ||
              (event.deltaY < 0 && canvas.scrollTop > 0))
          )
            event.stopPropagation();
        }}
      >
        <p className="weq-end-line weq-report-line" style={{ '--i': 1 } as React.CSSProperties}>
          {allTime ? '你说过的话，全都替你收好了。' : '这一年的话，都说到这里了。'}
        </p>
        <h2 className="weq-end-title weq-report-line" style={{ '--i': 2 } as React.CSSProperties}>
          The End
        </h2>
        <p className="weq-end-sub weq-report-line" style={{ '--i': 3 } as React.CSSProperties}>
          聊天记录只留在这台电脑上，哪儿也不去。
          <br />
          {allTime ? '往后的日子，我们继续写。' : '明年今天，愿你带着更好的故事再来。'}
        </p>

        <div className="weq-end-take weq-report-line" style={{ '--i': 4 } as React.CSSProperties}>
          <span className="weq-end-take-label">{takeLabel}</span>
          {deckIncomplete && deckSummary ? (
            <p className="weq-end-deck-notice" role="status">
              <AlertTriangle size={13} aria-hidden />
              <span>
                当前已就绪 {deckSummary.ready} / {deckSummary.total} 页
                {deckSummary.pending > 0 ? `（${deckSummary.pending} 页加载中）` : ''}
                {deckSummary.failed > 0 ? `（${deckSummary.failed} 页失败）` : ''}
              </span>
            </p>
          ) : null}
          <div className="weq-end-take-row">
            {!standalone ? (
              <button
                type="button"
                className="weq-end-take-btn"
                disabled={busy != null || !scopeMatches || !qqOnline}
                title={!qqOnline ? '需要 QQ 在线后才能分享到空间' : undefined}
                onClick={() => setShareOpen(true)}
              >
                <Share2 size={17} aria-hidden />
                <span className="weq-end-take-name">分享到空间</span>
                <span className="weq-end-take-hint">
                  {qqOnline ? '一页一图发说说' : 'QQ 在线后可分享'}
                </span>
              </button>
            ) : null}
            {exportOptions.map((option) => {
              const Icon = option.icon;
              const isBusy = busy === option.kind;
              return (
                <div key={option.kind} className="weq-save-action-group">
                  <button
                    type="button"
                    className="weq-end-take-btn"
                    disabled={busy != null || !scopeMatches || save.settings.isLoading}
                    onClick={() => requestExport(option.kind)}
                  >
                    {isBusy ? (
                      <LoaderCircle className="weq-report-spin" size={17} aria-hidden />
                    ) : (
                      <Icon size={17} aria-hidden />
                    )}
                    <span className="weq-end-take-name">{option.label}</span>
                    <span className="weq-end-take-hint">
                      {IS_WEB ? '保存到服务器' : option.hint}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {save.serverLocation && (
        <ServerSavePrompt
          name={save.serverLocation.name}
          onChoose={save.chooseServerLocation}
          portalTarget={overlayHostRef.current}
        />
      )}
      {pendingConfirmKind && deckSummary ? (
        <Modal
          title="报告尚未全部就绪"
          labelledBy={confirmTitleId}
          width={400}
          centered
          className="weq-end-incomplete-modal"
          onClose={() => setPendingConfirmKind(null)}
          portalTarget={
            overlayHostRef.current?.closest(':fullscreen') ? overlayHostRef.current : undefined
          }
        >
          <div className="weq-end-incomplete-dialog">
            <h3 id={confirmTitleId} className="weq-end-incomplete-title">
              <AlertTriangle size={17} aria-hidden />
              报告尚未全部就绪
            </h3>
            <p className="weq-end-incomplete-body">
              当前仅就绪 <b>{deckSummary.ready}</b> / <b>{deckSummary.total}</b> 页
              {deckSummary.pending > 0 ? `（仍有 ${deckSummary.pending} 页正在计算）` : ''}
              {deckSummary.failed > 0 ? `（${deckSummary.failed} 页加载失败）` : ''}
              。现在导出 {EXPORT_KIND_LABEL[pendingConfirmKind]} 将只包含已就绪页面，确定继续吗？
            </p>
            <div className="weq-end-incomplete-actions">
              <button
                type="button"
                className="weq-set-btn"
                onClick={() => setPendingConfirmKind(null)}
              >
                再等等
              </button>
              <button
                type="button"
                className="weq-set-btn weq-set-btn-primary"
                onClick={() => {
                  const nextKind = pendingConfirmKind;
                  setPendingConfirmKind(null);
                  void runExport(nextKind);
                }}
              >
                仍要导出
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
      {shareOpen ? (
        <QzoneShareLightbox
          year={year}
          slides={slides}
          getHtml={(targetSlides) => buildHtmlWithAssets(targetSlides)}
          onClose={() => setShareOpen(false)}
        />
      ) : null}
    </PageFrame>
  );
}
