/**
 * 梗起源考古卡抽屉 / 弹窗（博物馆文物档案风格）：
 * - 大图预览（支持透明底棋盘格切换）、档案编号、MD5 指纹复制；
 * - 首发时间、首发人头像与昵称、首发群/会话、出场次数/使用人数/跨群数；
 * - 可视化「跨群扩散链」时间线（每节点支持直跳原消息 / 只读预览）；
 * - 一键收藏到 QQ、高清原图导出、以及一键生成并保存「表情包身份证」PNG 长图。
 */

import { useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  Award,
  Check,
  Clock,
  Compass,
  Copy,
  Download,
  Eye,
  Fingerprint,
  Flame,
  IdCard,
  Loader2,
  LocateFixed,
  Star,
  UsersRound,
  X,
} from 'lucide-react';
import type { MemeFavoriteResult, MemeItemDetail, MemeSpreadNode } from '@weq/service';
import { FaceEmoji } from '../../components/FaceEmoji';
import { LoadingIndicator } from '../../components/LoadingIndicator';
import { MediaPlaceholderBody } from '../../components/MediaPlaceholder';
import { OverlayLayer } from '../../components/OverlayLayer';
import { QqAvatar } from '../../components/QqAvatar';
import { MemeIdCard } from './MemeIdCard';
import { buildMemeImageUrls } from './memeMedia';
import {
  MEME_SUBTYPE_LABELS,
  buildMemeIdCardData,
  formatBeijingDateTime,
  formatElapsedDelta,
  memeDisplayTitle,
  type MemeMuseumGapPreviewTarget,
  type MemeMuseumMessageLocateTarget,
} from './types';

export interface MemeArchaeologyDrawerProps {
  detail: MemeItemDetail | null;
  loading: boolean;
  accountUin?: string;
  favoriting: boolean;
  favoriteFeedback: MemeFavoriteResult | null;
  exportingImage: boolean;
  exportingIdCard: boolean;
  onClose: () => void;
  onFavorite: () => void;
  onExportOriginal: () => void;
  onExportIdCard: () => void;
  onLocateMessage?: (target: MemeMuseumMessageLocateTarget) => void;
  onOpenGapPreview?: (target: MemeMuseumGapPreviewTarget) => void;
}

export function MemeArchaeologyDrawer({
  detail,
  loading,
  accountUin,
  favoriting,
  favoriteFeedback,
  exportingImage,
  exportingIdCard,
  onClose,
  onFavorite,
  onExportOriginal,
  onExportIdCard,
  onLocateMessage,
  onOpenGapPreview,
}: MemeArchaeologyDrawerProps): ReactElement {
  const [urlIndex, setUrlIndex] = useState(0);
  const [checkerboard, setCheckerboard] = useState(true);
  const [copiedHash, setCopiedHash] = useState(false);
  const [previewIdCard, setPreviewIdCard] = useState(false);

  const item = detail?.item ?? null;
  const urls = useMemo(() => (item ? buildMemeImageUrls(item, 'full') : []), [item]);
  const currentUrl = urls[urlIndex];
  const broken = Boolean(item && item.kind !== 'superface' && !currentUrl);

  useEffect(() => {
    setUrlIndex(0);
    setCopiedHash(false);
    setPreviewIdCard(false);
  }, [item?.memeKey]);

  const handleCopyFingerprint = () => {
    if (!item) return;
    const text = item.md5 || item.marketHash || item.archiveCode;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 1800);
    });
  };

  const handleLocateNode = (node: MemeSpreadNode) => {
    onLocateMessage?.({
      kind: node.convType,
      conv: node.convId,
      msgSeq: node.msgSeq || undefined,
      msgId: node.msgId || undefined,
      sendTime: node.firstTime,
    });
  };

  const handlePreviewNode = (node: MemeSpreadNode) => {
    onOpenGapPreview?.({
      kind: node.convType,
      conv: node.convId,
      title: node.convName,
      msgSeq: node.msgSeq || undefined,
      msgId: node.msgId || undefined,
      senderUid: node.senderUid || undefined,
      senderUin: node.senderUin || undefined,
    });
  };

  const title = item ? memeDisplayTitle(item) : '正在加载详情…';
  const idCardData = useMemo(
    () => (detail ? buildMemeIdCardData(detail, accountUin) : null),
    [detail, accountUin],
  );

  return (
    <OverlayLayer className="mm-drawer-backdrop" onClose={onClose}>
      <aside
        className="mm-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="表情传播详情"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="mm-drawer-header">
          <div className="mm-drawer-head-left">
            <h2 className="mm-drawer-title">{title}</h2>
          </div>
          <div className="mm-drawer-head-right">
            {item && <code className="mm-archive-code">{item.archiveCode}</code>}
            <button type="button" className="mm-icon-btn" onClick={onClose} aria-label="关闭详情">
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="mm-drawer-scroll">
          {loading || !detail || !item ? (
            <div className="mm-drawer-loading" role="status">
              <LoadingIndicator>正在加载跨群传播记录…</LoadingIndicator>
            </div>
          ) : (
            <>
              {/* 展品大图预览 */}
              <section className="mm-exhibit-stage-wrap">
                <div
                  className={`mm-exhibit-stage${checkerboard ? ' is-checker' : ''}`}
                  onClick={() => setCheckerboard((v) => !v)}
                >
                  {item.kind === 'superface' ? (
                    <FaceEmoji
                      element={{ faceId: item.faceId, faceText: item.label }}
                      size={140}
                      animated
                    />
                  ) : broken ? (
                    <div
                      className="weq-image-placeholder mm-exhibit-missing"
                      data-placeholder-state="offline"
                    >
                      <MediaPlaceholderBody
                        state="offline"
                        reason="static"
                        label="原图"
                        interactive={false}
                        hint="可从下方传播节点回到原聊天触发缓存"
                      />
                    </div>
                  ) : (
                    <img
                      className="mm-exhibit-img"
                      src={currentUrl}
                      alt={title}
                      onError={() => setUrlIndex((i) => i + 1)}
                    />
                  )}
                </div>

                <div className="mm-exhibit-specs">
                  <span className="mm-pill is-accent">
                    {MEME_SUBTYPE_LABELS[item.subtype] ?? '收录表情'}
                  </span>
                  {item.isAnimated && <span className="mm-pill">动态表情</span>}
                  {item.width > 0 && item.height > 0 && (
                    <span className="mm-pill weq-number">
                      {item.width} × {item.height}
                    </span>
                  )}
                  <button
                    type="button"
                    className="mm-pill mm-pill-btn"
                    onClick={handleCopyFingerprint}
                    aria-label="复制数字指纹"
                  >
                    {copiedHash ? <Check size={12} /> : <Copy size={12} />}
                    <Fingerprint size={12} />
                    <span className="weq-number">
                      {item.md5
                        ? item.md5.slice(0, 12).toUpperCase()
                        : item.marketHash
                          ? `PACK ${item.packId}`
                          : `FACE #${item.faceId}`}
                    </span>
                  </button>
                </div>
              </section>

              {/* 核心操作栏 */}
              <section className="mm-drawer-actions">
                <button
                  type="button"
                  className="weq-set-btn weq-set-btn-primary mm-btn"
                  onClick={onFavorite}
                  disabled={favoriting || item.kind === 'superface'}
                  title={
                    item.kind === 'superface'
                      ? '超级表情为内置贴纸，不支持添加到自定义图片收藏'
                      : undefined
                  }
                >
                  {favoriting ? <Loader2 size={14} className="weq-spin" /> : <Star size={14} />}
                  <span>收藏到 QQ</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn mm-btn"
                  onClick={onExportOriginal}
                  disabled={exportingImage || item.kind === 'superface'}
                >
                  {exportingImage ? (
                    <Loader2 size={14} className="weq-spin" />
                  ) : (
                    <Download size={14} />
                  )}
                  <span>导出高清原图</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn mm-btn"
                  onClick={onExportIdCard}
                  disabled={exportingIdCard}
                >
                  {exportingIdCard ? (
                    <Loader2 size={14} className="weq-spin" />
                  ) : (
                    <IdCard size={14} />
                  )}
                  <span>保存身份证 PNG</span>
                </button>
                <button
                  type="button"
                  className="weq-set-btn mm-btn is-ghost"
                  onClick={() => setPreviewIdCard((v) => !v)}
                >
                  <Eye size={14} />
                  <span>{previewIdCard ? '收起身份证预览' : '预览身份证'}</span>
                </button>
              </section>

              {favoriteFeedback && (
                <div
                  className={`mm-feedback-banner${favoriteFeedback.ok ? ' is-ok' : ' is-warn'}`}
                  role="status"
                >
                  {favoriteFeedback.message}
                </div>
              )}

              {previewIdCard && idCardData && (
                <section className="mm-idcard-preview-box">
                  <MemeIdCard data={idCardData} />
                </section>
              )}

              {/* 核心战绩三联卡 */}
              <section className="mm-kpi-grid">
                <div className="mm-kpi-card">
                  <Flame size={15} />
                  <strong className="mm-kpi-num weq-number">{item.msgCount}</strong>
                  <span className="mm-kpi-label">累计出场次数</span>
                </div>
                <div className="mm-kpi-card">
                  <UsersRound size={15} />
                  <strong className="mm-kpi-num weq-number">{item.uniqueSenders}</strong>
                  <span className="mm-kpi-label">使用人数</span>
                </div>
                <div className="mm-kpi-card">
                  <Compass size={15} />
                  <strong className="mm-kpi-num weq-number">{item.spreadConvCount}</strong>
                  <span className="mm-kpi-label">跨会话传播</span>
                </div>
              </section>

              {/* 首发起源档案 */}
              <section className="mm-section">
                <h3 className="mm-section-title">首发信息</h3>
                <div className="mm-origin-card">
                  <div className="mm-origin-item">
                    <span className="mm-origin-label">
                      <Clock size={13} /> 首次出现时间
                    </span>
                    <strong className="mm-origin-val weq-number">
                      {formatBeijingDateTime(item.firstTime)}
                    </strong>
                  </div>
                  <div className="mm-origin-item">
                    <span className="mm-origin-label">
                      <Award size={13} /> 首发人
                    </span>
                    <span className="mm-origin-person">
                      <QqAvatar uin={item.firstSenderUin || null} size={22} />
                      <strong>{item.firstSenderName}</strong>
                    </span>
                  </div>
                  <div className="mm-origin-item">
                    <span className="mm-origin-label">
                      <Compass size={13} /> 首发会话
                    </span>
                    <strong className="mm-origin-val">{item.firstConvName}</strong>
                  </div>
                </div>
              </section>

              {/* 跨群扩散链时间线 */}
              <section className="mm-section">
                <div className="mm-section-head">
                  <h3 className="mm-section-title">跨群扩散链</h3>
                  <span className="mm-section-sub weq-number">
                    共出现在 {detail.spreadChain.length} 个会话（按首次出现排序）
                  </span>
                </div>

                <ol className="mm-timeline">
                  {detail.spreadChain.map((node, index) => (
                    <li
                      key={`${node.convType}:${node.convId}`}
                      className={`mm-timeline-node${node.isOrigin ? ' is-origin' : ''}`}
                    >
                      <div className="mm-timeline-rail" aria-hidden="true">
                        <span className="mm-timeline-marker">
                          {node.isOrigin ? '源' : index + 1}
                        </span>
                      </div>
                      <div className="mm-timeline-card">
                        <div className="mm-timeline-top">
                          <div className="mm-timeline-conv">
                            <strong>{node.convName}</strong>
                            <span className="mm-timeline-type">
                              {node.convType === 'group' ? '群聊' : '私聊'}
                            </span>
                          </div>
                          <span className="mm-timeline-delta weq-number">
                            {node.isOrigin
                              ? '首发源头'
                              : formatElapsedDelta(item.firstTime, node.firstTime)}
                          </span>
                        </div>

                        <div className="mm-timeline-meta">
                          <span className="mm-timeline-sender">
                            <QqAvatar uin={node.senderUin || null} size={18} />
                            <span>{node.senderName}</span>
                          </span>
                          <span className="weq-number">
                            {formatBeijingDateTime(node.firstTime)}
                          </span>
                          <span className="weq-number">本处出现 {node.useCount} 次</span>
                        </div>

                        {(onLocateMessage || onOpenGapPreview) && (
                          <div className="mm-timeline-actions">
                            {onLocateMessage && (
                              <button
                                type="button"
                                className="mm-link-btn"
                                onClick={() => handleLocateNode(node)}
                              >
                                <LocateFixed size={12} />
                                <span>直跳原消息</span>
                              </button>
                            )}
                            {onOpenGapPreview && (
                              <button
                                type="button"
                                className="mm-link-btn"
                                onClick={() => handlePreviewNode(node)}
                              >
                                <Eye size={12} />
                                <span>只读预览</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              </section>

              {/* 高频使用者 */}
              {detail.topSenders.length > 0 && (
                <section className="mm-section">
                  <h3 className="mm-section-title">常用成员</h3>
                  <div className="mm-top-senders">
                    {detail.topSenders.map((sender) => (
                      <div
                        key={sender.senderUid || sender.senderUin || sender.senderName}
                        className="mm-sender-chip"
                      >
                        <QqAvatar uin={sender.senderUin || null} size={22} />
                        <span className="mm-sender-name">{sender.senderName}</span>
                        <span className="mm-sender-count weq-number">×{sender.useCount}</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </aside>
    </OverlayLayer>
  );
}
