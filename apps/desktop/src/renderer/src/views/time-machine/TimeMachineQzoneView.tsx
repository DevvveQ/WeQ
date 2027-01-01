import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CloudOff,
  Compass,
  Loader2,
  Lock,
  MessageCircle,
  RefreshCw,
  Share2,
  Sparkles,
} from 'lucide-react';
import { formatDateTime, unixDate } from '@weq/time';
import { EmptyState } from '../../components/EmptyState';
import { QqAvatar } from '../../components/QqAvatar';
import { formatBeijingDateLabel, useTimeMachineStore } from '../../state/timeMachine';
import { fetchTimeMachineQzoneAsOf } from './timeMachineApi';
import type { TimeMachineAccountBinding, TimeMachineQzoneResult } from './types';

function sourceBadgeLabel(source: 'memories' | 'msglist' | 'cache'): string {
  switch (source) {
    case 'memories':
      return '空间那年今日';
    case 'msglist':
      return '个人动态检索';
    default:
      return '本地缓存';
  }
}

export interface TimeMachineQzoneViewProps {
  binding?: TimeMachineAccountBinding | null;
}

/**
 * 时光机「空间」视图（按需懒加载 + 诚实降级）：
 * - 进入该标签时先读取本地缓存；提供显式按钮按需在线检索当日说说/那年今日
 * - 明确区分 `loaded / empty / offline / out_of_range` 四种状态，绝不伪造动态
 */
export function TimeMachineQzoneView({ binding }: TimeMachineQzoneViewProps) {
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const [result, setResult] = useState<TimeMachineQzoneResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dateLabel = useMemo(() => formatBeijingDateLabel(targetDateKey), [targetDateKey]);

  const loadQzone = useCallback(
    async (allowOnline: boolean) => {
      if (allowOnline) setOnlineLoading(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetchTimeMachineQzoneAsOf({
          dateKey: targetDateKey,
          allowOnline,
          ...binding,
        });
        setResult(res);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : '读取空间历史失败');
      } finally {
        setLoading(false);
        setOnlineLoading(false);
      }
    },
    [targetDateKey, binding],
  );

  // 切换日期时默认先尝试本地缓存（不自动阻塞/扫在线接口），命中即刻渲染
  useEffect(() => {
    setResult(null);
    void loadQzone(false);
  }, [loadQzone]);

  return (
    <section className="weq-tm-page" aria-label="时光机空间动态">
      <div className="weq-tm-page-inner">
        <header className="weq-tm-page-header">
          <div>
            <h1 className="weq-tm-page-title">当时的空间</h1>
            <p className="weq-tm-page-sub">
              {dateLabel.full} 的 QQ 空间动态（优先本地缓存，支持按需在线检索 · 只读）
            </p>
          </div>
          <button
            type="button"
            className="weq-tm-action-pill"
            disabled={loading || onlineLoading}
            onClick={() => void loadQzone(true)}
          >
            {onlineLoading ? (
              <Loader2 size={14} className="weq-tm-spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            <span>{onlineLoading ? '在线检索中…' : '在线检索当日动态'}</span>
          </button>
        </header>

        {loading && !result ? (
          <div className="weq-tm-loading-block">
            <Loader2 size={18} className="weq-tm-spin" aria-hidden />
            <span>正在检查 {dateLabel.short} 的本地空间缓存…</span>
          </div>
        ) : error ? (
          <EmptyState
            icon={<CloudOff size={28} aria-hidden />}
            title="空间动态读取失败"
            body={error}
          />
        ) : result && result.status === 'loaded' && result.posts.length > 0 ? (
          <div className="weq-tm-qzone-list">
            {result.note ? <p className="weq-tm-honest-note">{result.note}</p> : null}
            {result.posts.map((post) => {
              const displayTime =
                post.timeText ||
                (post.time > 0 ? formatDateTime(unixDate(post.time), 'minute') : '');
              return (
                <article key={post.tid} className="weq-tm-qzone-card">
                  <header className="weq-tm-qzone-head">
                    <QqAvatar
                      name={post.authorName || post.authorUin || '空间'}
                      uin={post.authorUin}
                      size={36}
                    />
                    <div className="weq-tm-qzone-author">
                      <strong>{post.authorName || post.authorUin || '我'}</strong>
                      <time>{displayTime}</time>
                    </div>
                    <div className="weq-tm-qzone-badges">
                      {post.isPrivate ? (
                        <span className="weq-tm-kind-chip">
                          <Lock size={11} aria-hidden />
                          仅自己可见
                        </span>
                      ) : null}
                      <span className="weq-tm-kind-chip">{sourceBadgeLabel(post.source)}</span>
                    </div>
                  </header>

                  {post.content ? <p className="weq-tm-qzone-content">{post.content}</p> : null}

                  {post.repost?.content ? (
                    <blockquote className="weq-tm-qzone-repost">
                      {post.repost.nickname || post.repost.authorName ? (
                        <strong>@{post.repost.nickname || post.repost.authorName}：</strong>
                      ) : null}
                      <span>{post.repost.content}</span>
                    </blockquote>
                  ) : null}

                  {post.images.length > 0 ? (
                    <div className="weq-tm-qzone-images">
                      {[...new Set(post.images)].slice(0, 9).map((src) => (
                        <img
                          key={`${post.tid}:${src}`}
                          src={src}
                          alt=""
                          loading="lazy"
                          className="weq-tm-qzone-img"
                        />
                      ))}
                    </div>
                  ) : null}

                  {post.videos.length > 0 ? (
                    <div className="weq-tm-qzone-images">
                      {post.videos
                        .filter((v) => Boolean(v.coverUrl))
                        .slice(0, 4)
                        .map((video) => (
                          <img
                            key={`${post.tid}:video:${video.coverUrl}`}
                            src={video.coverUrl}
                            alt=""
                            loading="lazy"
                            className="weq-tm-qzone-img"
                          />
                        ))}
                    </div>
                  ) : null}

                  {post.commentNum !== null || typeof post.forwardNum === 'number' ? (
                    <footer className="weq-tm-qzone-foot">
                      {post.commentNum !== null ? (
                        <span>
                          <MessageCircle size={13} aria-hidden />
                          {post.commentNum} 评论
                        </span>
                      ) : null}
                      {typeof post.forwardNum === 'number' ? (
                        <span>
                          <Share2 size={13} aria-hidden />
                          {post.forwardNum} 转发
                        </span>
                      ) : null}
                    </footer>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : result?.status === 'offline' ? (
          <EmptyState
            icon={<CloudOff size={28} aria-hidden />}
            title="当前未联机 · 无当日空间缓存"
            body={
              result.note ||
              `${dateLabel.short} 在本地暂无空间缓存。连接在线 QQ 后，可点击右上角「在线检索当日动态」按需查询。`
            }
          />
        ) : result?.status === 'out_of_range' ? (
          <EmptyState
            icon={<Compass size={28} aria-hidden />}
            title="该日期超出在线分页检索范围"
            body={
              result.note ||
              `在线说说翻页已达安全上限，暂未能回溯到 ${dateLabel.short}。${
                result.pagesScanned ? `（已检查 ${result.pagesScanned} 页）` : ''
              }`
            }
          />
        ) : (
          <EmptyState
            icon={<Sparkles size={28} aria-hidden />}
            title={`${dateLabel.short} 暂无空间动态`}
            body={
              result?.note ||
              '本地缓存中未找到该日的空间动态。若当前已连接在线 QQ，可点击「在线检索当日动态」尝试拉取。'
            }
            action={
              <button
                type="button"
                className="weq-tm-action-pill"
                disabled={onlineLoading}
                onClick={() => void loadQzone(true)}
              >
                <RefreshCw size={14} aria-hidden />
                <span>尝试在线检索</span>
              </button>
            }
          />
        )}
      </div>
    </section>
  );
}
