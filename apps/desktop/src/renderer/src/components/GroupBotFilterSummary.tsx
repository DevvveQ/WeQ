import type { GroupStatsReport } from '@weq/service';
import { NumericText } from './NumericText';

export function GroupBotFilterSummary({
  summary,
}: {
  summary: NonNullable<GroupStatsReport['botFilter']>;
}) {
  const { bySource, excluded, duplicates, candidates, conflicts, profileOnly, unavailable } =
    summary;
  const labels = { profile: '本地资料', group: '群成员身份', message: '离线消息标记' };
  const sources = [
    bySource['third-party'] && `第三方机器人 ${bySource['third-party']} 条`,
    bySource.xiaoq && `小Q ${bySource.xiaoq} 条`,
    bySource['ai-agent'] && `AI 智能体 ${bySource['ai-agent']} 条`,
    bySource['official-other'] && `其他官方机器人 ${bySource['official-other']} 条`,
    bySource['unknown-bot'] && `未知来源候选 ${bySource['unknown-bot']} 条`,
  ].filter(Boolean);
  const notes = [
    candidates && `保留候选消息 ${candidates} 条`,
    conflicts && `保留证据冲突的消息 ${conflicts} 条`,
    profileOnly?.excluded &&
      `仅凭当前资料排除 ${profileOnly.excluded} 条，其中 ${profileOnly.unknownJoinTime} 条无法核对入群时间`,
    summary.beforeJoin && `保留入群前或时间不明的消息 ${summary.beforeJoin} 条`,
    summary.withoutSender && `${summary.withoutSender} 条缺少发送者，仅计入消息统计`,
    summary.withoutTime && `${summary.withoutTime} 条缺少时间，不计入关系图`,
    unavailable.length && `${unavailable.map((key) => labels[key]).join('、')}不可用`,
  ].filter(Boolean);
  return (
    <section className="ca-block">
      <header className="ca-block-head">
        <h3>消息筛选</h3>
        <small>
          <NumericText>{`合并重复副本 ${duplicates} 条`}</NumericText>
        </small>
      </header>
      <NumericText>{`排除 ${excluded} 条${sources.length ? `（${sources.join('、')}）` : ''}`}</NumericText>
      {notes.length > 0 ? (
        <small>
          <NumericText>{`${notes.join('。')}。`}</NumericText>
        </small>
      ) : null}
    </section>
  );
}
