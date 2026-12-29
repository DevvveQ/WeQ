import { useEffect, useState, type CSSProperties, type ReactElement } from 'react';
import type { DevicesClusterItem, DevicesLiveBuildItem, DevicesPageData } from '@weq/service';
import { reportEraLabel, reportNarrativeEra } from '@weq/service/report-time';
import { PageFrame, type ReportPageProps } from '../pageFrame';
import { usePrefersReducedMotion } from '../Odometer.shared';

function fmt(n: number): string {
  return new Intl.NumberFormat('zh-CN').format(n);
}

function pctText(share: number): string {
  if (share <= 0) return '0%';
  const pct = Math.round(share * 100);
  return pct > 0 ? `${pct}%` : '<1%';
}

function buildOriginNote(origin: DevicesLiveBuildItem['origin']): string {
  switch (origin) {
    case 'override':
      return '手动标注';
    case 'verified':
      return '已核验';
    case 'inferred':
      return '按构建号推断';
    case 'unknown':
      return '未收录';
  }
}

/**
 * 常用设备分布 —— 分别呈现「完整模式实时捕获」（精确平台与构建）与「本地消息特征参考」
 * （私聊 2/1 的 `40801` 离线端簇），保持两套来源清晰独立。
 */
export function DevicesPage({
  page,
  data,
  active,
}: ReportPageProps<DevicesPageData>): ReactElement {
  const reduce = usePrefersReducedMotion();
  const [drawn, setDrawn] = useState(false);
  const isDrawn = drawn || (active && reduce);

  useEffect(() => {
    if (!active) {
      setDrawn(false);
      return undefined;
    }
    if (reduce) {
      setDrawn(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setDrawn(true), 280);
    return () => window.clearTimeout(timer);
  }, [active, reduce]);

  const liveTop = data.live?.platforms[0] ?? null;
  const clusterTop = data.clusters.find((item) => item.count > 0) ?? null;
  const heroLabel = liveTop?.label ?? clusterTop?.label ?? '暂无记录';
  const heroShare = liveTop ? liveTop.share : (clusterTop?.share ?? 0);
  const heroSub = liveTop
    ? `完整模式实时记录（${fmt(data.live?.total ?? 0)} 条参与统计）`
    : `私聊特征参考（${fmt(data.clusterTotal)} 条消息）`;
  const hasCluster = data.clusterTotal > 0;
  const visibleClusters = data.clusters.filter((item) => item.count > 0);
  const topBuilds = data.live?.topBuilds.slice(0, 6) ?? [];

  return (
    <PageFrame page={page} active={active} ghost="OS" ghostPlacement="bottom-right">
      <div className="weq-dev" data-drawn={isDrawn ? 'yes' : 'no'}>
        <header className="weq-dev-kicker weq-report-line" style={{ '--i': 1 } as CSSProperties}>
          <span>{reportEraLabel(data.year)} / 常用设备分布</span>
          <span className="weq-dev-kicker-meta">
            {data.live ? (
              <>
                <b className="weq-number">{fmt(data.live.total)}</b> 条实时记录
                {hasCluster ? <i aria-hidden>/</i> : null}
              </>
            ) : null}
            {hasCluster ? (
              <>
                <b className="weq-number">{fmt(data.friendTotal)}</b> 位私聊好友
              </>
            ) : null}
          </span>
        </header>

        <section className="weq-dev-stage">
          <div className="weq-dev-hero weq-report-line" style={{ '--i': 2 } as CSSProperties}>
            <p className="weq-dev-lede">{reportNarrativeEra(data.year)}，对面最常拿起的设备是——</p>
            <h2 className={`weq-dev-word${heroLabel.length >= 6 ? ' is-long' : ''}`}>
              {heroLabel}
            </h2>
            <p className="weq-dev-share-line">
              <span className="weq-dev-share weq-number">{pctText(heroShare)}</span>
              <span className="weq-dev-sub">{heroSub}</span>
            </p>
            <p className="weq-dev-note">
              {liveTop
                ? '实时记录与私聊推测分开计算。群聊线索不计入私聊占比。'
                : '根据收到的私聊纯文本推测平台。群聊线索不计入占比。'}
            </p>
          </div>

          <div className="weq-dev-evidence weq-report-line" style={{ '--i': 3 } as CSSProperties}>
            {data.live ? (
              <div className="weq-dev-group">
                <div className="weq-dev-group-head">
                  <b>实时记录的发送端</b>
                  <span>
                    {fmt(data.live.total)} 条
                    {data.live.botCount > 0 || data.live.officialCount > 0
                      ? `，另含 ${[
                          data.live.botCount > 0
                            ? `${fmt(data.live.botCount)} 条机器人候选（来源 3091）`
                            : '',
                          data.live.officialCount > 0
                            ? `${fmt(data.live.officialCount)} 条公众号`
                            : '',
                        ]
                          .filter(Boolean)
                          .join('、')}`
                      : ''}
                  </span>
                </div>
                <ul className="weq-dev-bars">
                  {data.live.platforms.slice(0, 6).map((item) => (
                    <li key={item.kind} className="weq-dev-bar-row">
                      <span className="weq-dev-bar-name">{item.label}</span>
                      <span className="weq-dev-bar-track" aria-hidden>
                        <i style={{ '--ratio': Math.max(0.02, item.share) } as CSSProperties} />
                      </span>
                      <span className="weq-dev-bar-val weq-number">{pctText(item.share)}</span>
                      <span className="weq-dev-bar-count weq-number">{fmt(item.count)}</span>
                    </li>
                  ))}
                </ul>
                {topBuilds.length > 0 ? (
                  <p className="weq-dev-builds">
                    <span>高频版本：</span>
                    {topBuilds.map((item) => (
                      <span key={item.subAppId} className="weq-dev-build-item">
                        {item.label}
                        <em className="weq-number">
                          （{fmt(item.count)}，{buildOriginNote(item.origin)}）
                        </em>
                      </span>
                    ))}
                  </p>
                ) : null}
              </div>
            ) : null}

            {hasCluster ? (
              <div className="weq-dev-group">
                <div className="weq-dev-group-head">
                  <b>私聊消息特征分布</b>
                  <span>{fmt(data.c2cTotal)} 条私聊纯文本</span>
                </div>
                <ul className="weq-dev-bars">
                  {visibleClusters.map((item) => (
                    <ClusterRow key={item.key} item={item} />
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </section>

        {hasCluster || data.botTotal > 0 ? (
          <footer className="weq-dev-band weq-report-line" style={{ '--i': 4 } as CSSProperties}>
            {hasCluster ? (
              <>
                <div className="weq-dev-band-cell">
                  <span className="weq-dev-band-dt">私聊参考</span>
                  <span className="weq-dev-band-dd">
                    <b className="weq-number">{fmt(data.c2cTotal)}</b>
                    <i>条</i>
                  </span>
                </div>
                <div className="weq-dev-band-cell">
                  <span className="weq-dev-band-dt">群聊设备线索</span>
                  <span className="weq-dev-band-dd">
                    <b className="weq-number">{fmt(data.groupTotal)}</b>
                    <i>条</i>
                  </span>
                </div>
                <div className="weq-dev-band-cell">
                  <span className="weq-dev-band-dt">多端活跃好友</span>
                  <span className="weq-dev-band-dd">
                    <b className="weq-number">{fmt(data.multiDeviceFriendCount)}</b>
                    <i>位</i>
                  </span>
                </div>
              </>
            ) : null}
            {data.botTotal > 0 ? (
              <div className="weq-dev-band-cell">
                <span className="weq-dev-band-dt">离线标记的机器人消息</span>
                <span className="weq-dev-band-dd">
                  <b className="weq-number">{fmt(data.botTotal)}</b>
                  <i>条</i>
                </span>
                {data.botBySource ? (
                  <span className="weq-dev-band-sub">
                    {[
                      data.botBySource['third-party'] > 0
                        ? `第三方 ${fmt(data.botBySource['third-party'])}`
                        : '',
                      data.botBySource.xiaoq > 0 ? `小Q ${fmt(data.botBySource.xiaoq)}` : '',
                      data.botBySource['ai-agent'] > 0
                        ? `AI 智能体 ${fmt(data.botBySource['ai-agent'])}`
                        : '',
                      data.botBySource['official-other'] > 0
                        ? `其他官方 ${fmt(data.botBySource['official-other'])}`
                        : '',
                      data.botBySource['unknown-bot'] > 0
                        ? `未知来源 ${fmt(data.botBySource['unknown-bot'])}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                ) : null}
              </div>
            ) : null}
          </footer>
        ) : null}
      </div>
    </PageFrame>
  );
}

function ClusterRow({ item }: { item: DevicesClusterItem }): ReactElement {
  return (
    <li className={`weq-dev-bar-row is-cluster-${item.key}`}>
      <span className="weq-dev-bar-name">
        {item.label}
        {item.friendCount > 0 ? <em>{fmt(item.friendCount)} 位好友主力</em> : null}
      </span>
      <span className="weq-dev-bar-track" aria-hidden>
        <i style={{ '--ratio': Math.max(0.02, item.share) } as CSSProperties} />
      </span>
      <span className="weq-dev-bar-val weq-number">{pctText(item.share)}</span>
      <span className="weq-dev-bar-count weq-number">{fmt(item.count)}</span>
    </li>
  );
}
