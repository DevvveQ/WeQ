/**
 * 「表情包身份证」长图组件：
 * - 可在详情弹窗中预览，也供隐藏导出窗口 `export.html`（`analyticsShot.ts` / `analytics_export.ts`）直接渲染抓图；
 * - 全部色值基于 `--weq-*` / `--weq-skin-*` 语义 token，自动契合浅/深色与各套皮肤。
 */

import { useState, type ReactElement } from 'react';
import { Award, Clock, Compass, Fingerprint, Flame, Users } from 'lucide-react';
import { FaceEmoji } from '../../components/FaceEmoji';
import { MediaPlaceholderBody } from '../../components/MediaPlaceholder';
import { QqAvatar } from '../../components/QqAvatar';
import { buildMemeImageUrls } from './memeMedia';
import {
  MEME_SUBTYPE_LABELS,
  formatBeijingDateShort,
  formatBeijingDateTime,
  formatElapsedDelta,
  memeDisplayTitle,
  type MemeIdCardExportData,
} from './types';
import './MemeMuseum.css';

export function MemeIdCard({
  data,
  exportMode = false,
}: {
  data: MemeIdCardExportData;
  exportMode?: boolean;
}): ReactElement {
  const { item, spreadChain } = data;
  const urls = buildMemeImageUrls(item, 'full');
  const [urlIndex, setUrlIndex] = useState(0);
  const currentUrl = urls[urlIndex];
  const broken = item.kind !== 'superface' && !currentUrl;

  const title = memeDisplayTitle(item);
  const subtypeLabel = MEME_SUBTYPE_LABELS[item.subtype] ?? '收录表情';
  const tierBadge =
    item.spreadConvCount >= 3 || item.msgCount >= 20
      ? '高频热梗'
      : item.spreadConvCount >= 2 || item.msgCount >= 8
        ? '跨群传播'
        : '普通收录';

  return (
    <article className={`mm-idcard${exportMode ? ' is-export' : ''}`} data-meme-idcard="true">
      <div className="mm-idcard-frame">
        <header className="mm-idcard-header">
          <div className="mm-idcard-brand">
            <div>
              <div className="mm-idcard-kicker">WeQ 表情包博物馆</div>
              <h2 className="mm-idcard-title">{title}</h2>
            </div>
          </div>
          <div className="mm-idcard-code-wrap">
            <span className="mm-idcard-tier">{tierBadge}</span>
            <code className="mm-idcard-code">{item.archiveCode}</code>
          </div>
        </header>

        <section className="mm-idcard-hero">
          <div className="mm-idcard-stage">
            {item.kind === 'superface' ? (
              <div className="mm-idcard-superface">
                <FaceEmoji
                  element={{ faceId: item.faceId, faceText: item.label }}
                  size={128}
                  animated={false}
                />
              </div>
            ) : broken ? (
              <div
                className="weq-image-placeholder mm-idcard-missing"
                data-placeholder-state="offline"
              >
                <MediaPlaceholderBody
                  state="offline"
                  reason="static"
                  label="原图"
                  interactive={false}
                />
              </div>
            ) : (
              <img
                className="mm-idcard-img"
                src={currentUrl}
                alt={title}
                onError={() => setUrlIndex((prev) => prev + 1)}
              />
            )}
          </div>

          <div className="mm-idcard-dossier">
            <div className="mm-idcard-tags">
              <span className="mm-pill is-accent">{subtypeLabel}</span>
              {item.isAnimated && <span className="mm-pill">动态表情</span>}
              {item.width > 0 && item.height > 0 && (
                <span className="mm-pill weq-number">
                  {item.width} × {item.height}
                </span>
              )}
            </div>

            <div className="mm-idcard-metrics">
              <div className="mm-idcard-metric">
                <Flame size={14} />
                <span className="mm-idcard-metric-val weq-number">{item.msgCount}</span>
                <span className="mm-idcard-metric-label">累计出场</span>
              </div>
              <div className="mm-idcard-metric">
                <Users size={14} />
                <span className="mm-idcard-metric-val weq-number">{item.uniqueSenders}</span>
                <span className="mm-idcard-metric-label">使用人数</span>
              </div>
              <div className="mm-idcard-metric">
                <Compass size={14} />
                <span className="mm-idcard-metric-val weq-number">{item.spreadConvCount}</span>
                <span className="mm-idcard-metric-label">跨会话传播</span>
              </div>
            </div>

            <div className="mm-idcard-origin-box">
              <div className="mm-idcard-origin-row">
                <Clock size={14} />
                <span className="mm-idcard-origin-k">首次现身</span>
                <span className="mm-idcard-origin-v weq-number">
                  {formatBeijingDateTime(item.firstTime)}
                </span>
              </div>
              <div className="mm-idcard-origin-row">
                <Award size={14} />
                <span className="mm-idcard-origin-k">首发人</span>
                <span className="mm-idcard-origin-person">
                  <QqAvatar uin={item.firstSenderUin || null} size={20} />
                  <span>{item.firstSenderName}</span>
                </span>
              </div>
              <div className="mm-idcard-origin-row">
                <Compass size={14} />
                <span className="mm-idcard-origin-k">首发会话</span>
                <span className="mm-idcard-origin-v">{item.firstConvName}</span>
              </div>
            </div>
          </div>
        </section>

        {spreadChain.length > 0 && (
          <section className="mm-idcard-chain">
            <div className="mm-idcard-section-title">跨群传播记录</div>
            <ol className="mm-idcard-trail-list">
              {spreadChain.map((node, index) => (
                <li
                  key={`${node.convType}:${node.convId}`}
                  className={`mm-idcard-trail-item${node.isOrigin ? ' is-origin' : ''}`}
                >
                  <span className="mm-idcard-trail-dot" aria-hidden="true">
                    {node.isOrigin ? '源' : index + 1}
                  </span>
                  <div className="mm-idcard-trail-body">
                    <div className="mm-idcard-trail-top">
                      <strong className="mm-idcard-trail-conv">{node.convName}</strong>
                      <span className="mm-idcard-trail-delta weq-number">
                        {node.isOrigin
                          ? '首发源头'
                          : formatElapsedDelta(item.firstTime, node.firstTime)}
                      </span>
                    </div>
                    <div className="mm-idcard-trail-sub">
                      <span>{node.senderName}</span>
                      <span className="weq-number">{formatBeijingDateTime(node.firstTime)}</span>
                      <span className="weq-number">本处 {node.useCount} 次</span>
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}

        <footer className="mm-idcard-footer">
          <span className="mm-idcard-fp">
            <Fingerprint size={13} />
            <span>
              {item.md5
                ? `MD5 ${item.md5.slice(0, 16).toUpperCase()}`
                : item.marketHash
                  ? `MFACE #${item.packId}`
                  : `SUPERFACE #${item.faceId}`}
            </span>
          </span>
          <span className="weq-number">
            建档日期 {formatBeijingDateShort(Math.floor(data.exportedAt / 1000))} WeQ 表情包博物馆
          </span>
        </footer>
      </div>
    </article>
  );
}
