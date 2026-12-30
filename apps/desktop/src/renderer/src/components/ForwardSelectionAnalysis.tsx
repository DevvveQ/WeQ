import { useId, useMemo } from 'react';
import { formatDateTime, formatTimeRange } from '@weq/time';
import { NumericText } from './NumericText';
import { BarChart3, X } from 'lucide-react';
import type { ForwardEntry } from '../lib/forwardRecordActions';
import { Modal } from './Dialog';
import { HourlyBarChart } from './analyticsCharts';
import { summarizeForwardSelection } from './ForwardSelectionAnalysis.shared';
import '../styles/conversation-analytics.css';

export function ForwardSelectionAnalysis({
  entries,
  onClose,
}: {
  entries: ForwardEntry[];
  onClose: () => void;
}) {
  const titleId = useId();
  const report = useMemo(() => summarizeForwardSelection(entries), [entries]);
  return (
    <Modal onClose={onClose} labelledBy={titleId} width={600} className="weq-forward-analysis">
      <header className="weq-forward-analysis-head">
        <BarChart3 size={18} aria-hidden />
        <h2 id={titleId}>所选消息分析</h2>
        <button
          type="button"
          className="weq-forward-close"
          title="关闭分析"
          aria-label="关闭分析"
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </header>
      <div className="weq-forward-analysis-body">
        <p>
          <strong>
            <NumericText>{entries.length}</NumericText>
          </strong>{' '}
          条消息
          {report.people.length > 0 ? (
            <>
              ，
              <strong>
                <NumericText>{report.people.length}</NumericText>
              </strong>{' '}
              位{report.anonymousCount > 0 ? '可区分' : ''}发送者
            </>
          ) : report.anonymousCount > 0 ? (
            '（发送者已脱敏，无法区分发言人）'
          ) : (
            <>
              ，
              <strong>
                <NumericText>0</NumericText>
              </strong>{' '}
              位发送者
            </>
          )}
        </p>
        {report.last > 0 ? (
          <p>
            <NumericText>
              {report.first === report.last
                ? formatDateTime(report.first)
                : formatTimeRange(report.first, report.last)}
            </NumericText>
            （北京时间）
          </p>
        ) : null}
        {report.undated > 0 ? (
          <p>
            <NumericText>{`${report.undated} 条消息没有有效时间`}</NumericText>
          </p>
        ) : null}
        <section>
          <h3>发言排行</h3>
          {report.people.length > 0 ? (
            <ul className="weq-forward-analysis-rank">
              {report.people.map(([key, person]) => (
                <li key={key}>
                  <span>
                    {person.name}
                    {/^[1-9]\d*$/.test(person.uin) && person.uin !== person.name ? (
                      <small>{person.uin}</small>
                    ) : null}
                  </span>
                  <strong>{person.count} 条</strong>
                </li>
              ))}
            </ul>
          ) : null}
          {report.anonymousCount > 0 ? (
            <p className="weq-forward-analysis-anonymous">
              <NumericText>
                {report.people.length > 0
                  ? `另有 ${report.anonymousCount} 条发送者已脱敏消息，无法区分发言人`
                  : `${report.anonymousCount} 条发送者已脱敏消息，无法区分发言人`}
              </NumericText>
            </p>
          ) : null}
        </section>
        {report.last > 0 ? (
          <section aria-label="北京时间发言时段">
            <h3>发言时段</h3>
            <HourlyBarChart data={report.hours} />
          </section>
        ) : null}
        {report.media.size ? (
          <section>
            <h3>媒体</h3>
            <p>{[...report.media].map(([label, count]) => `${label} ${count}`).join('、')}</p>
          </section>
        ) : null}
      </div>
    </Modal>
  );
}
