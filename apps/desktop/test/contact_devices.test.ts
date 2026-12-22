import { describe, expect, it } from 'vitest';
import { bundledQqClientBuildCatalog } from '@weq/codec/qq-client-builds';
import { contactDevices, sequenceEvidence } from '../src/main/contact_devices';

function series(seq: number[]) {
  return seq.map((clientSeq, i) => ({
    clientSeq,
    seq: String(i + 1),
    time: 100 + i,
    cluster: 'android-main' as const,
  }));
}
const pattern = [200, 201, 9000, 9001, 203, 204, 9003, 9004];
describe('私聊序号交替', () => {
  it('缺少构建号时仍可发现同平台交替，序号不传给名片', () => {
    expect(sequenceEvidence(series(pattern))).toEqual([
      { cluster: 'android-main', start: 100, end: 107, labels: [] },
    ]);
  });
  it('跳号、回绕、单次回切、异平台、跨日和同秒乱序均不拆分', () => {
    for (const seq of [
      [1, 2, 700, 701],
      [65534, 65535, 1, 2, 3, 4, 5, 6],
      pattern.slice(0, 7),
      [1, 2, 60, 61, 3, 4, 62, 63],
    ]) {
      expect(sequenceEvidence(series(seq))).toEqual([]);
    }
    const rows = series(pattern);
    expect(
      sequenceEvidence(
        rows.map((r) => ({ ...r, cluster: r.clientSeq > 500 ? 'desktop' : r.cluster })),
      ),
    ).toEqual([]);
    expect(sequenceEvidence(rows.map((r) => ({ ...r, time: 100 })))).toEqual([]);
    expect(
      sequenceEvidence(rows.map((r, i) => ({ ...r, time: r.time + (i >= 4 ? 90000 : 0) }))),
    ).toEqual([]);
  });
});

it('按群与消息序号去重，保留同平台两个已核验版本反复交替的记录', () => {
  const groups = pattern.map((n, i) => ({
    conv: '100',
    seq: String(i + 1),
    time: 100 + i,
    source: {
      fromAppId: 1001,
      fromInstId: n < 500 ? 537401671 : 537408668,
      liveCluster: undefined,
    },
  }));
  const summary = contactDevices(
    { privateRows: [], groupRows: series(pattern) },
    {
      recentGroupSources: () => groups,
      lookupBatch: () => new Map(),
    },
    'u_peer',
    '100',
    bundledQqClientBuildCatalog,
    {},
  );
  expect(summary.entries.map((x) => x.count)).toEqual([4, 4]);
  expect(summary.hints).toHaveLength(1);
  expect(summary.hints[0].labels).toHaveLength(2);
  const upgrade = contactDevices(
    { privateRows: [], groupRows: [] },
    {
      recentGroupSources: () => groups.slice(0, 4),
      lookupBatch: () => new Map(),
    },
    'u_peer',
    undefined,
    bundledQqClientBuildCatalog,
    {},
  );
  expect(upgrade.hints).toEqual([]);
});

it('同一构建号仍可有两组私聊序号，不能用机器人记录凑出交替', () => {
  const rows = series(pattern);
  function summarize(skip: boolean) {
    return contactDevices(
      { privateRows: rows, groupRows: [] },
      {
        recentGroupSources: () => [],
        lookupBatch: () =>
          new Map(
            rows.map((r) => [
              r.seq,
              {
                fromAppId: skip && r.clientSeq > 500 ? 3091 : 1001,
                fromInstId: 537407149,
              },
            ]),
          ),
      },
      'u_peer',
      undefined,
      bundledQqClientBuildCatalog,
      {},
    );
  }
  expect(summarize(false).hints).toMatchObject([{ platform: 'Android' }]);
  expect(summarize(true).hints).toEqual([]);
  expect(summarize(true).entries).toMatchObject([{ count: 4 }]);
});

it('同一群消息的实时记录缺少平台信息时，沿用本地特征且只计一次', () => {
  const source = { fromAppId: 1001, fromInstId: undefined, liveCluster: undefined };
  const summary = contactDevices(
    { privateRows: [], groupRows: series([30]) },
    {
      recentGroupSources: () => [{ conv: '70001', seq: '1', time: 100, source }],
      lookupBatch: () => new Map(),
    },
    'u_peer',
    '70001',
    bundledQqClientBuildCatalog,
    {},
  );
  expect(summary.entries).toMatchObject([{ kind: 'android', count: 1 }]);
});
