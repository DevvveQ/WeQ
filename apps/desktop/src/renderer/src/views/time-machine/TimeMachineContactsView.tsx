import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Clock, Info, Loader2, Search, UserRound } from 'lucide-react';
import { formatDateTime, unixDate } from '@weq/time';
import { EmptyState } from '../../components/EmptyState';
import { QqAvatar } from '../../components/QqAvatar';
import type { Contact } from '../../im-template/template/types';
import { asOfSecToClock, useTimeMachineStore } from '../../state/timeMachine';
import { fetchTimeMachineProfileSnapshotAsOf } from './timeMachineApi';
import { useDebouncedAsOfSec } from './useDebouncedAsOfSec';
import type {
  TimeMachineAccountBinding,
  TimeMachineDayTimeline,
  TimeMachineFidelity,
  TimeMachineProfileSnapshot,
} from './types';

export interface TimeMachineContactEntry {
  key: string;
  uid: string;
  uin: string;
  name: string;
  avatarUrl?: string | null;
}

const FIELD_LABELS: Record<string, string> = {
  nick: '昵称',
  nickname: '昵称',
  remark: '备注',
  signature: '个性签名',
  longNick: '个性签名',
  avatar: '头像',
  avatarUrl: '头像',
  card: '群名片',
};

function fidelityBadge(fidelity: TimeMachineFidelity): string {
  switch (fidelity) {
    case 'exact':
      return '已有当时观测记录';
    case 'fallback':
      return '当前资料兜底';
    case 'unavailable':
      return '无历史观测记录';
  }
}

export interface TimeMachineContactsViewProps {
  binding?: TimeMachineAccountBinding | null;
  contacts?: readonly Contact[];
  timeline?: TimeMachineDayTimeline | null;
}

/**
 * 时光机「联系人」视图：
 * 浏览联系人并查询截至 `asOfSec` 的本地 `contact_field_history` 观测记录，
 * 当目标日期早于 WeQ 开始记录的时间时诚实提示，绝不编造历史资料。
 */
export function TimeMachineContactsView({
  binding,
  contacts = [],
  timeline,
}: TimeMachineContactsViewProps) {
  const targetDateKey = useTimeMachineStore((s) => s.targetDateKey);
  const asOfSec = useTimeMachineStore((s) => s.asOfSec);
  const playing = useTimeMachineStore((s) => s.playing);
  const debouncedAsOfSec = useDebouncedAsOfSec(targetDateKey, asOfSec, playing);

  const [query, setQuery] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<TimeMachineProfileSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const clock = useMemo(() => asOfSecToClock(targetDateKey, asOfSec), [targetDateKey, asOfSec]);

  // 合并本地好友列表与当日/基线私聊对象，去重
  const directory = useMemo<TimeMachineContactEntry[]>(() => {
    const map = new Map<string, TimeMachineContactEntry>();
    for (const contact of contacts) {
      const uid = contact.uid || contact.id;
      const uin = contact.identityLabel === 'QQ' ? contact.identityValue : '';
      const key = uin || uid;
      if (!key) continue;
      map.set(key, {
        key,
        uid,
        uin,
        name: contact.displayName || contact.username || uin || uid,
        avatarUrl: contact.avatarUrl ?? null,
      });
    }
    if (timeline) {
      for (const conv of timeline.baseConversations) {
        if (conv.kind !== 'c2c') continue;
        const key = conv.uin || conv.conv;
        if (!key || map.has(key)) continue;
        map.set(key, {
          key,
          uid: conv.conv,
          uin: conv.uin,
          name: conv.name || conv.uin || conv.conv,
          avatarUrl: conv.avatarUrl,
        });
      }
      for (const ev of timeline.events) {
        if (ev.sendTime > asOfSec || ev.kind !== 'c2c') continue;
        const key = ev.convUin || ev.conv;
        if (!key || map.has(key)) continue;
        map.set(key, {
          key,
          uid: ev.conv,
          uin: ev.convUin,
          name: ev.convName || ev.senderName || ev.conv,
          avatarUrl: ev.convAvatarUrl,
        });
      }
    }
    return [...map.values()];
  }, [contacts, timeline, asOfSec]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return directory;
    return directory.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.uin.toLowerCase().includes(q) ||
        c.uid.toLowerCase().includes(q),
    );
  }, [directory, query]);

  const activeContact = useMemo(() => {
    if (selectedKey) {
      const found = directory.find((c) => c.key === selectedKey);
      if (found) return found;
    }
    return filtered[0] ?? null;
  }, [directory, filtered, selectedKey]);

  const expectedAccountUin = binding?.expectedAccountUin;
  const expectedAccountConfigId = binding?.expectedAccountConfigId;
  const activeContactUin = activeContact?.uin;
  const activeContactUid = activeContact?.uid;
  const activeContactKey = activeContact?.key;

  useEffect(() => {
    if (!activeContactKey) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void fetchTimeMachineProfileSnapshotAsOf({
      asOfSec: debouncedAsOfSec,
      targetUin: activeContactUin || undefined,
      targetUid: activeContactUid || undefined,
      allowOnlineCache: false,
      expectedAccountUin,
      expectedAccountConfigId,
    })
      .then((res) => {
        if (!cancelled) setSnapshot(res);
      })
      .catch(() => {
        if (!cancelled) setSnapshot(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeContactKey,
    activeContactUin,
    activeContactUid,
    debouncedAsOfSec,
    expectedAccountUin,
    expectedAccountConfigId,
  ]);

  return (
    <div className="weq-tm-contacts" aria-label="时光机联系人档案">
      <aside className="weq-tm-contacts-sidebar" aria-label="联系人目录">
        <div className="weq-tm-chat-sidebar-head">
          <div className="weq-tm-search-box">
            <Search size={14} aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索联系人昵称或 QQ 号…"
              aria-label="搜索联系人"
            />
          </div>
          <div className="weq-tm-chat-sidebar-meta">
            <span>本地联系人</span>
            <span>{filtered.length} 人</span>
          </div>
        </div>

        <div className="weq-tm-conv-list" role="listbox" aria-label="联系人列表">
          {filtered.length === 0 ? (
            <div className="weq-tm-empty-mini">没有匹配的联系人</div>
          ) : (
            filtered.map((contact) => {
              const selected = activeContact?.key === contact.key;
              return (
                <button
                  key={contact.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`weq-tm-conv-row${selected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedKey(contact.key)}
                >
                  <QqAvatar
                    name={contact.name}
                    src={contact.avatarUrl ?? undefined}
                    uin={contact.uin || undefined}
                    size={36}
                  />
                  <div className="weq-tm-conv-body">
                    <div className="weq-tm-conv-top">
                      <span className="weq-tm-conv-name">{contact.name}</span>
                    </div>
                    {contact.uin ? (
                      <span className="weq-tm-conv-preview">QQ {contact.uin}</span>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="weq-tm-contacts-detail" aria-label="联系人历史资料快照">
        {!activeContact ? (
          <EmptyState
            icon={<UserRound size={28} aria-hidden />}
            title="选择一位联系人"
            body="查看截至时光机时刻的本地资料观测记录（仅展示已留存的历史变更）。"
          />
        ) : (
          <div className="weq-tm-contact-card">
            <header className="weq-tm-contact-hero">
              <QqAvatar
                name={snapshot?.nick.value || activeContact.name}
                src={snapshot?.avatarUrl.value || activeContact.avatarUrl || undefined}
                uin={activeContact.uin || undefined}
                size={64}
              />
              <div className="weq-tm-contact-hero-text">
                <h2>{snapshot?.remark.value || snapshot?.nick.value || activeContact.name}</h2>
                <div className="weq-tm-contact-ids">
                  {activeContact.uin ? <span>QQ {activeContact.uin}</span> : null}
                  <span>
                    <Clock size={12} aria-hidden />
                    观测截点：{targetDateKey} {clock.hhmm}
                  </span>
                </div>
                {snapshot ? (
                  <div className={`weq-tm-fidelity-pill is-${snapshot.fidelity}`}>
                    {snapshot.fidelity === 'exact' ? (
                      <CheckCircle2 size={12} aria-hidden />
                    ) : (
                      <Info size={12} aria-hidden />
                    )}
                    <span>{fidelityBadge(snapshot.fidelity)}</span>
                  </div>
                ) : null}
              </div>
            </header>

            {loading ? (
              <div className="weq-tm-loading-block">
                <Loader2 size={16} className="weq-tm-spin" aria-hidden />
                <span>正在检索本地资料变更记录…</span>
              </div>
            ) : snapshot ? (
              <>
                <div className="weq-tm-honest-banner" role="note">
                  <Info size={14} aria-hidden />
                  <span>
                    {snapshot.note ||
                      '联系人历史资料依赖 WeQ 本地持续观测留存；若该日期早于 WeQ 记录起始时间，以下字段将如实标注为当前兜底或无记录。'}
                  </span>
                </div>

                <dl className="weq-tm-field-list">
                  <div className="weq-tm-field-row">
                    <dt>昵称</dt>
                    <dd>
                      <span>{snapshot.nick.value || '未记录'}</span>
                      <em>{fidelityBadge(snapshot.nick.fidelity)}</em>
                    </dd>
                  </div>
                  <div className="weq-tm-field-row">
                    <dt>备注</dt>
                    <dd>
                      <span>{snapshot.remark.value || '无'}</span>
                      <em>{fidelityBadge(snapshot.remark.fidelity)}</em>
                    </dd>
                  </div>
                  <div className="weq-tm-field-row">
                    <dt>个性签名</dt>
                    <dd>
                      <span>{snapshot.signature.value || '未记录'}</span>
                      <em>{fidelityBadge(snapshot.signature.fidelity)}</em>
                    </dd>
                  </div>
                </dl>

                <div className="weq-tm-observations">
                  <h3>截至 {targetDateKey} 的本地观测变更</h3>
                  {snapshot.observedChanges.length === 0 ? (
                    <p className="weq-tm-empty-mini">
                      在 {targetDateKey} {clock.hhmm} 之前暂无本地资料变更记录。
                    </p>
                  ) : (
                    <ul className="weq-tm-obs-list">
                      {snapshot.observedChanges.map((item) => (
                        <li key={`${item.field}:${item.observedAt}:${item.value}`}>
                          <span className="weq-tm-obs-field">
                            {FIELD_LABELS[item.field] ?? item.field}
                          </span>
                          <span className="weq-tm-obs-val">{item.value}</span>
                          <time className="weq-tm-obs-time">
                            {item.observedAt > 0
                              ? formatDateTime(unixDate(item.observedAt), 'minute')
                              : ''}
                          </time>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}
