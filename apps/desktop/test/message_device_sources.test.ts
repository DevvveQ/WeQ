import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageDeviceSourceStore } from '../src/main/message_device_sources';
import {
  inferOfflineClientCluster,
  resolveDeviceSourcePresentation,
} from '../src/shared/message_device_source';

const tempDirs: string[] = [];
function createStore() {
  const dir = mkdtempSync(join(tmpdir(), 'weq-device-src-'));
  tempDirs.push(dir);
  const path = join(dir, 'message-device-sources.sqlite');
  return { path, store: new MessageDeviceSourceStore(path) };
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return bytes;
}

function encodeLenField(tag: number, payload: number[]): number[] {
  return [...encodeVarint(tag * 8 + 2), ...encodeVarint(payload.length), ...payload];
}

function encode40801(fields: Array<[number, number]>, botType?: number): Uint8Array {
  const inner: number[] = [];
  for (const [tag, value] of fields) {
    inner.push(...encodeVarint(tag * 8), ...encodeVarint(value));
  }
  if (botType !== undefined) {
    inner.push(...encodeLenField(52346, [...encodeVarint(29101 * 8), ...encodeVarint(botType)]));
  }
  return Uint8Array.from(encodeLenField(40801, inner));
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MessageDeviceSourceStore', () => {
  it('按需建库：未写入时不创建 SQLite 文件', () => {
    const { path, store } = createStore();
    expect(existsSync(path)).toBe(false);
    expect(store.lookupBatch('group', '10001', ['1', '2']).size).toBe(0);
    expect(store.getForMessage('group', '10001', '1')).toBeNull();
    expect(store.listOverrides()).toEqual({});
    expect(existsSync(path)).toBe(false);
  });

  it('支持实时来源批量读写及手动标注增删改', () => {
    const { path, store } = createStore();
    try {
      const written = store.recordBatch([
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '42',
          msgRandom: '999',
          fromAppId: 1001,
          fromInstId: 537391628,
          capturedAt: 1766330000000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '43',
          fromAppId: 3091,
          capturedAt: 1766330001000,
        },
        {
          kind: 'group',
          conv: '10001',
          msgSeq: '0',
          fromAppId: 1001,
          fromInstId: 537391628,
          capturedAt: 1766330002000,
        },
      ]);
      expect(written).toBe(2);
      expect(existsSync(path)).toBe(true);

      const batch = store.lookupBatch('group', '10001', ['42', '43', '44']);
      expect(batch.get('42')).toEqual({ fromAppId: 1001, fromInstId: 537391628 });
      expect(batch.get('43')).toEqual({ fromAppId: 3091 });
      expect(batch.get('44')).toBeUndefined();

      expect(store.getForMessage('group', '10001', '42')).toMatchObject({
        fromAppId: 1001,
        fromInstId: 537391628,
        capturedAt: 1766330000000,
      });

      const saved = store.setOverride({
        subAppId: '537405222',
        platform: 'ios',
        label: 'iOS 测试端',
      });
      expect(saved.subAppId).toBe('537405222');
      expect(store.listOverrides()['537405222']).toMatchObject({
        platform: 'ios',
        label: 'iOS 测试端',
      });
      expect(store.deleteOverride('537405222')).toBe(true);
      expect(store.listOverrides()).toEqual({});
    } finally {
      store.dispose();
    }
  });
});

describe('resolveDeviceSourcePresentation', () => {
  it('正确呈现已核验、推断、机器人、公众号、手动标注与未知端，不暴露内部术语', () => {
    const verified = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537391628 });
    expect(verified).toMatchObject({
      iconKind: 'windows',
      originLabel: '已核验记录',
      matchKind: 'verified',
    });
    expect(verified?.menuLabel).toContain('Windows QQ');
    expect(JSON.stringify(verified)).not.toMatch(/L1|L2|confidence/i);

    const inferredIos = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537406179 });
    expect(inferredIos).toMatchObject({
      iconKind: 'ios',
      originLabel: '按同批次规则推断',
      matchKind: 'inferred',
      versionLabel: null,
    });
    expect(inferredIos?.menuLabel).toBe('iOS QQ');

    expect(resolveDeviceSourcePresentation({ fromAppId: 3091 })).toMatchObject({
      iconKind: 'bot',
      menuLabel: '机器人',
    });
    expect(resolveDeviceSourcePresentation({ fromAppId: 1016 })).toMatchObject({
      iconKind: 'official',
      menuLabel: '公众号',
    });

    const unknown = resolveDeviceSourcePresentation({ fromAppId: 1001, fromInstId: 537405222 });
    expect(unknown).toMatchObject({
      iconKind: null,
      menuLabel: '未知端 537405222',
      matchKind: 'unknown',
    });

    const overridden = resolveDeviceSourcePresentation(
      { fromAppId: 1001, fromInstId: 537405222 },
      undefined,
      {
        '537405222': {
          subAppId: '537405222',
          platform: 'ios',
          label: 'iPad QQ 实测',
          updatedAt: 1,
        },
      },
    );
    expect(overridden).toMatchObject({
      iconKind: 'ios',
      menuLabel: 'iPad QQ 实测',
      originLabel: '已手动标注',
      matchKind: 'override',
    });
  });
});

describe('inferOfflineClientCluster', () => {
  it('按 40801 字段存在性（含显式 0 值）区分端簇与机器人，排除非纯文本', () => {
    const clusterA = encode40801([
      [41511, 0],
      [41512, 0],
      [41532, 0],
    ]);
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': clusterA,
      })?.kind,
    ).toBe('android-main');

    const clusterC = encode40801([
      [41511, 0],
      [41512, 0],
    ]);
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': clusterC,
      })?.kind,
    ).toBe('ios-ipad');

    const clusterB = encode40801([[41511, 0]]);
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': clusterB,
      })?.kind,
    ).toBe('desktop');

    // 图片（2/2）或本人发送（40013=1）不套用纯文本参考端簇
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 2,
        '40013': 0,
        '40801': clusterA,
      }),
    ).toBeNull();
    expect(
      inferOfflineClientCluster('c2c_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 1,
        '40801': clusterA,
      }),
    ).toBeNull();

    // 机器人 52346.29101 标记独立生效
    expect(
      inferOfflineClientCluster('group_msg_table', {
        '40011': 2,
        '40012': 1,
        '40013': 0,
        '40801': encode40801([], 1),
      }),
    ).toMatchObject({ kind: 'bot', botType: 1 });
  });
});
