/**
 * RecalledPokeStore — 按账号隔离保存 WeQ 撤回戳一戳（OIDB 0xf51_1）前的原灰条快照。
 *
 * 背景：QQNT 收到本端自撤戳一戳的下行推送后，会在 `nt_msg.db` 原 `40001` 行上
 * 原地覆写 `40800` 为 142 字节的兼容提示灰条（「若对方QQ版本过低，可能无法撤回。」），
 * 擦除原参与者、动作图标与自定义后缀。WeQ 不修改 QQ 原库，而是在 `0xf51_1` 确认
 * 成功后将原灰条快照存进本文件；读取消息遇到该兼容提示灰条时按 `msgId` 还原原内容
 * 并打上 `recalledPoke: true`，供界面淡化展示并附加「（已撤回）」标记。
 */

import { JsonStore } from '../common/json_store';

/** 单条撤回戳一戳的原文快照（仅保留渲染和摘要需要的字段）。 */
export interface RecalledPokeOriginal {
  actionId?: number;
  detailedId?: number;
  typeFlag?: number;
  grayTipXmlContent?: string;
  businessId?: number;
  actionUniqueId?: string;
  tipJson?: string;
  grayTipPlainText?: string;
  tipType?: number;
  actionInitiator?: { uid?: string; nickname?: string };
  actionTarget?: { uid?: string; nickname?: string };
  actionAttributes?: Array<{ key?: string; value?: string }>;
  grayTipReserved?: string;
}

export interface RecalledPokeRecord {
  kind: 'c2c' | 'group';
  conv: string;
  /** 撤回时间戳（unix 秒）。 */
  recalledAt: number;
  original: RecalledPokeOriginal;
}

const MAX_RECORDS = 2000;

function normalizeOriginal(raw: unknown): RecalledPokeOriginal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const str = (key: string) => (typeof src[key] === 'string' ? (src[key] as string) : undefined);
  const num = (key: string) =>
    typeof src[key] === 'number' && Number.isFinite(src[key]) ? (src[key] as number) : undefined;
  const idStr = (key: string) => {
    const value = src[key];
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim();
    return undefined;
  };
  const person = (key: string) => {
    const value = src[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const rec = value as Record<string, unknown>;
    return {
      ...(typeof rec.uid === 'string' ? { uid: rec.uid } : {}),
      ...(typeof rec.nickname === 'string' ? { nickname: rec.nickname } : {}),
    };
  };
  const attrs = Array.isArray(src.actionAttributes)
    ? src.actionAttributes
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object'),
        )
        .map((item) => ({
          ...(typeof item.key === 'string' ? { key: item.key } : {}),
          ...(typeof item.value === 'string' ? { value: item.value } : {}),
        }))
    : undefined;
  const original: RecalledPokeOriginal = {
    ...(num('actionId') !== undefined ? { actionId: num('actionId') } : {}),
    ...(num('detailedId') !== undefined ? { detailedId: num('detailedId') } : {}),
    ...(num('typeFlag') !== undefined ? { typeFlag: num('typeFlag') } : {}),
    ...(str('grayTipXmlContent') !== undefined
      ? { grayTipXmlContent: str('grayTipXmlContent') }
      : {}),
    ...(num('businessId') !== undefined ? { businessId: num('businessId') } : {}),
    ...(idStr('actionUniqueId') !== undefined ? { actionUniqueId: idStr('actionUniqueId') } : {}),
    ...(str('tipJson') !== undefined ? { tipJson: str('tipJson') } : {}),
    ...(str('grayTipPlainText') !== undefined ? { grayTipPlainText: str('grayTipPlainText') } : {}),
    ...(num('tipType') !== undefined ? { tipType: num('tipType') } : {}),
    ...(person('actionInitiator') ? { actionInitiator: person('actionInitiator') } : {}),
    ...(person('actionTarget') ? { actionTarget: person('actionTarget') } : {}),
    ...(attrs ? { actionAttributes: attrs } : {}),
    ...(str('grayTipReserved') !== undefined ? { grayTipReserved: str('grayTipReserved') } : {}),
  };
  return original.grayTipXmlContent || original.tipJson || original.grayTipPlainText
    ? original
    : null;
}

/** 从已解码的戳一戳灰条元素 data 抽取可持久化的原文快照。 */
export function extractRecalledPokeOriginal(data: unknown): RecalledPokeOriginal | null {
  return normalizeOriginal(data);
}

export class RecalledPokeStore {
  private readonly store: JsonStore<Record<string, RecalledPokeRecord>>;

  constructor(filePath: string) {
    this.store = new JsonStore(filePath, () => ({}), {
      normalize: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const out: Record<string, RecalledPokeRecord> = {};
        for (const [msgId, entry] of Object.entries(raw as Record<string, unknown>)) {
          if (!msgId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          if (
            (rec.kind !== 'c2c' && rec.kind !== 'group') ||
            typeof rec.conv !== 'string' ||
            typeof rec.recalledAt !== 'number' ||
            !Number.isFinite(rec.recalledAt)
          ) {
            continue;
          }
          const original = normalizeOriginal(rec.original);
          if (!original) continue;
          out[msgId] = {
            kind: rec.kind,
            conv: rec.conv,
            recalledAt: rec.recalledAt,
            original,
          };
        }
        return out;
      },
    });
  }

  get(msgId: string): RecalledPokeRecord | undefined {
    return this.store.data[msgId];
  }

  has(msgId: string): boolean {
    return this.store.data[msgId] !== undefined;
  }

  add(msgId: string, record: RecalledPokeRecord): void {
    const next: Record<string, RecalledPokeRecord> = {
      ...this.store.data,
      [msgId]: record,
    };
    const entries = Object.entries(next);
    if (entries.length > MAX_RECORDS) {
      entries.sort((a, b) => b[1].recalledAt - a[1].recalledAt);
      const trimmed: Record<string, RecalledPokeRecord> = {};
      for (const [key, value] of entries.slice(0, MAX_RECORDS)) {
        trimmed[key] = value;
      }
      this.store.replace(trimmed);
      return;
    }
    this.store.replace(next);
  }
}
