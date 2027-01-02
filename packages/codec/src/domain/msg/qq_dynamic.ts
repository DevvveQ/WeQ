/**
 * QQ 豆腐块 / 动态提示卡（elementType=26 / QQ_DYNAMIC, QQ 内部名 TOFU）共享解析与语义层。
 *
 * 协议事实经真机 `nt_msg.db` 与 Android QQ 9.5.0（`TofuRecordElement` /
 * `AIOTofuContentComponent` / `tofu/view/*` / `oidb_0xe9b`）交叉验证：
 *   - `48172` = `busiid`（业务类型），`48174` = `beancurstyle`（展示模板号）
 *   - `48175` = `descriptionContent`（主描述块，`48179` 为十六进制色值而非副标题）
 *   - `48176` = `contentlist`（repeated `TofuContent`，多段带色正文）
 *   - `48182` = `uinlist`（repeated `uint64` 相关方列表，并非恒为发布者）
 *   - `48183` = `busiExtra`（空串 / JSON / `busiid=11` 下为 base64 编码的 `oidb_0xe9b$RspBody`）
 */

import { BinaryReader, WireType } from '@protobuf-ts/runtime';

export interface QqDynamicDescBlock {
  mainDesc?: string;
  subDesc?: string;
}

export interface QqDynamicTagItem {
  flag48191?: boolean;
  tagId?: number;
  tagContent?: string;
}

export interface QqDynamicMiniCardBasic {
  age?: number;
  gender?: 'male' | 'female';
  place?: string;
  addFriendSource?: string;
  commonFriendCount?: number;
}

export interface QqDynamicMiniCardQzone {
  spaceName?: string;
  updateContent?: string;
  imageUrls: string[];
}

export interface QqDynamicMiniCardQuest {
  id?: string;
  question: string;
  answer: string;
  time?: number;
}

export interface QqDynamicMiniCard {
  basic?: QqDynamicMiniCardBasic;
  labels: string[];
  qzone?: QqDynamicMiniCardQzone;
  selectedPics: string[];
  signatures: string[];
  quests: QqDynamicMiniCardQuest[];
  circleImages: string[];
}

export interface QqDynamicLikeData {
  dynamicType?: number;
  dynamicFlag48174?: number;
  dynamicId?: string;
  dynamicDesc?: QqDynamicDescBlock;
  dynamicDesc2?: QqDynamicDescBlock;
  dynamicContents?: ReadonlyArray<QqDynamicDescBlock>;
  dynamicCoverUrl?: string;
  dynamicZoneLogoUrl?: string;
  dynamicPublisherUin?: ReadonlyArray<string | number | bigint>;
  dynamicPublisherUid?: string;
  dynamicMeta?: string;
  dynamicTags?: ReadonlyArray<QqDynamicTagItem>;
}

export interface QqDynamicSubject {
  uin?: string;
  uid?: string;
  name?: string;
  avatarUrl?: string | null;
}

export interface QqDynamicSubjectInput {
  dynamicType?: number;
  dynamicFlag48174?: number;
  dynamicId?: string;
  publisherUin?: ReadonlyArray<string | number | bigint>;
  peer?: QqDynamicSubject;
  selfUin?: string;
}

/** 实测并核对 Android 9.5.0 后的 `busiid`（`dynamicType`）可读标题。 */
export const QQ_DYNAMIC_TYPE_LABELS: Readonly<Record<number, string>> = {
  1: '个性签名',
  2: '说说动态',
  6: '生日提醒',
  11: '好友资料卡',
  13: '匿名问答',
  15: '节日提醒',
  16: '点赞提醒',
  17: '装扮变更',
  18: '互动提醒',
  22: '密友绑定',
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function isQqDynamicMiniCard(input: {
  dynamicType?: number;
  dynamicFlag48174?: number;
}): boolean {
  return input.dynamicType === 11 || input.dynamicFlag48174 === 6;
}

export function qqDynamicTypeLabel(dynamicType?: number, style?: number): string {
  if (isQqDynamicMiniCard({ dynamicType, dynamicFlag48174: style })) return '好友资料卡';
  if (dynamicType !== undefined && QQ_DYNAMIC_TYPE_LABELS[dynamicType]) {
    return QQ_DYNAMIC_TYPE_LABELS[dynamicType]!;
  }
  return 'QQ动态';
}

function normalizeUin(value: string | number | bigint | undefined | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = typeof value === 'bigint' ? value.toString() : String(value).trim();
  if (!/^\d+$/.test(s) || s === '0') return undefined;
  return s;
}

function dedupeStrings(items: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function decodeBase64ToBytes(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return null;
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(normalized)) return null;
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  try {
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  } catch {
    return null;
  }
  return null;
}

function readUtf8(bytes: Uint8Array): string {
  try {
    return utf8Decoder.decode(bytes).replace(/\0/g, '').trim();
  } catch {
    return '';
  }
}

function isHttpUrl(text: string): boolean {
  return /^https?:\/\//i.test(text);
}

/**
 * 解析 QQ 个性签名 `RichStatus` TLV 字节流（`oidb_0xe9b.rpt_bytes_longnick`）。
 *
 * TLV 帧格式为 `[type: uint8][length: uint8][payload: length bytes]`：
 *   - `0x02`：动作文案（actionText）
 *   - `0x04`：对象文案（dataText）
 *   - `0x03`：正文纯文本（plainText）
 * 其余 tag（如 `0x90` feedId、`0x91`/`0x92` 模板 ID、`0x95` 等）为元数据，不输出。
 */
export function parseQqRichStatusText(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 2) return '';
  let pos = 0;
  let actionText = '';
  let dataText = '';
  const plainParts: string[] = [];

  while (pos + 2 <= bytes.length) {
    const tag = bytes[pos]!;
    const len = bytes[pos + 1]!;
    pos += 2;
    if (pos + len > bytes.length) return '';
    const slice = bytes.subarray(pos, pos + len);
    pos += len;
    if (tag === 0x02) {
      actionText = readUtf8(slice);
    } else if (tag === 0x04) {
      dataText = readUtf8(slice);
    } else if (tag === 0x03) {
      const text = readUtf8(slice);
      if (text) plainParts.push(text);
    }
  }

  const head = [actionText, dataText].filter(Boolean).join('');
  const body = plainParts.join('');
  return [head, body].filter(Boolean).join(' ').trim();
}

function parseBasicProfile(bytes: Uint8Array): QqDynamicMiniCardBasic | undefined {
  const reader = new BinaryReader(bytes);
  const out: QqDynamicMiniCardBasic = {};
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.Varint) {
      const age = reader.uint32();
      if (age > 0) out.age = age;
    } else if (fieldNo === 2 && wireType === WireType.Varint) {
      const g = reader.uint32();
      if (g === 1) out.gender = 'male';
      else if (g === 2) out.gender = 'female';
    } else if (fieldNo === 3 && wireType === WireType.LengthDelimited) {
      const place = readUtf8(reader.bytes());
      if (place) out.place = place;
    } else if (fieldNo === 4 && wireType === WireType.LengthDelimited) {
      const src = readUtf8(reader.bytes());
      if (src) out.addFriendSource = src;
    } else if (fieldNo === 5 && wireType === WireType.Varint) {
      const count = reader.uint32();
      if (count > 0) out.commonFriendCount = count;
    } else {
      reader.skip(wireType);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseLabelInfo(bytes: Uint8Array): string {
  const reader = new BinaryReader(bytes);
  let name = '';
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      name = readUtf8(reader.bytes());
    } else {
      reader.skip(wireType);
    }
  }
  return name;
}

function parseQzoneInfo(bytes: Uint8Array): QqDynamicMiniCardQzone | undefined {
  const reader = new BinaryReader(bytes);
  let spaceName: string | undefined;
  let updateContent: string | undefined;
  const imageUrls: string[] = [];
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      const v = readUtf8(reader.bytes());
      if (v) spaceName = v;
    } else if (fieldNo === 2 && wireType === WireType.LengthDelimited) {
      const v = readUtf8(reader.bytes());
      if (v) updateContent = v;
    } else if (fieldNo === 3 && wireType === WireType.LengthDelimited) {
      const u = readUtf8(reader.bytes());
      if (isHttpUrl(u)) imageUrls.push(u);
    } else {
      reader.skip(wireType);
    }
  }
  const dedupedUrls = dedupeStrings(imageUrls);
  if (!spaceName && !updateContent && dedupedUrls.length === 0) return undefined;
  return {
    ...(spaceName ? { spaceName } : {}),
    ...(updateContent ? { updateContent } : {}),
    imageUrls: dedupedUrls,
  };
}

function parseSelectedPic(bytes: Uint8Array): string | undefined {
  const reader = new BinaryReader(bytes);
  let small = '';
  let medium = '';
  let big = '';
  let ori = '';
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (wireType === WireType.LengthDelimited && fieldNo >= 1 && fieldNo <= 4) {
      const u = readUtf8(reader.bytes());
      if (isHttpUrl(u)) {
        if (fieldNo === 1) small = u;
        else if (fieldNo === 2) medium = u;
        else if (fieldNo === 3) big = u;
        else if (fieldNo === 4) ori = u;
      }
    } else {
      reader.skip(wireType);
    }
  }
  return medium || big || small || ori || undefined;
}

function parseQuest(bytes: Uint8Array): QqDynamicMiniCardQuest | undefined {
  const reader = new BinaryReader(bytes);
  let id: string | undefined;
  let question = '';
  let answer = '';
  let time: number | undefined;
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      const v = readUtf8(reader.bytes());
      if (v) id = v;
    } else if (fieldNo === 2 && wireType === WireType.LengthDelimited) {
      question = readUtf8(reader.bytes());
    } else if (fieldNo === 4 && wireType === WireType.Varint) {
      const t = Number(reader.uint64().toString());
      if (Number.isFinite(t) && t > 0) time = t;
    } else if (fieldNo === 5 && wireType === WireType.LengthDelimited) {
      answer = readUtf8(reader.bytes());
    } else {
      reader.skip(wireType);
    }
  }
  if (!question && !answer) return undefined;
  return {
    ...(id ? { id } : {}),
    question,
    answer,
    ...(time !== undefined ? { time } : {}),
  };
}

function parseQCircleImages(bytes: Uint8Array): string[] {
  const reader = new BinaryReader(bytes);
  const urls: string[] = [];
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    // field 1 = rpt_msg_imgs (QcircleImg), field 2 = ext (内部开关 JSON，不渲染)
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      const raw = reader.bytes();
      const direct = readUtf8(raw);
      if (isHttpUrl(direct)) {
        urls.push(direct);
        continue;
      }
      try {
        const sub = new BinaryReader(raw);
        while (sub.pos < sub.len) {
          const [, swt] = sub.tag();
          if (swt === WireType.LengthDelimited) {
            const u = readUtf8(sub.bytes());
            if (isHttpUrl(u)) urls.push(u);
          } else {
            sub.skip(swt);
          }
        }
      } catch {
        /* 容忍未知 QcircleImg 形态，不影响其余资料块 */
      }
    } else {
      reader.skip(wireType);
    }
  }
  return dedupeStrings(urls);
}

/**
 * 解析 `dynamicType = 11` / `beancurstyle = 6` 新好友迷你资料卡的 `dynamicMeta`（`oidb_0xe9b$RspBody`）。
 * 严格按字段号解析，单个子块异常隔离，不泄露 `Quest.str_id` 或 `QCircle.ext`（如 `{"qzone_first":true}`）等内部字段。
 */
export function parseQqDynamicMiniCard(meta: string | undefined): QqDynamicMiniCard | null {
  if (!meta) return null;
  const bytes = decodeBase64ToBytes(meta);
  if (!bytes || bytes.length === 0) return null;
  const trySub = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  try {
    const reader = new BinaryReader(bytes);
    let basic: QqDynamicMiniCardBasic | undefined;
    const labels: string[] = [];
    let qzone: QqDynamicMiniCardQzone | undefined;
    const selectedPics: string[] = [];
    const signatures: string[] = [];
    const quests: QqDynamicMiniCardQuest[] = [];
    const circleImages: string[] = [];

    while (reader.pos < reader.len) {
      const [fieldNo, wireType] = reader.tag();
      if (fieldNo === 2 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        basic = trySub(() => parseBasicProfile(raw)) ?? basic;
      } else if (fieldNo === 3 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        const label = trySub(() => parseLabelInfo(raw));
        if (label) labels.push(label);
      } else if (fieldNo === 4 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        qzone = trySub(() => parseQzoneInfo(raw)) ?? qzone;
      } else if (fieldNo === 5 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        const url = trySub(() => parseSelectedPic(raw));
        if (url) selectedPics.push(url);
      } else if (fieldNo === 6 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        const sig = trySub(() => parseQqRichStatusText(raw));
        if (sig) signatures.push(sig);
      } else if (fieldNo === 7 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        const quest = trySub(() => parseQuest(raw));
        if (quest) quests.push(quest);
      } else if (fieldNo === 8 && wireType === WireType.LengthDelimited) {
        const raw = reader.bytes();
        const imgs = trySub(() => parseQCircleImages(raw));
        if (imgs) circleImages.push(...imgs);
      } else {
        reader.skip(wireType);
      }
    }

    const result: QqDynamicMiniCard = {
      ...(basic ? { basic } : {}),
      labels: dedupeStrings(labels),
      ...(qzone ? { qzone } : {}),
      selectedPics: dedupeStrings(selectedPics),
      signatures: dedupeStrings(signatures),
      quests,
      circleImages: dedupeStrings(circleImages),
    };

    const hasAny =
      Boolean(result.basic) ||
      result.labels.length > 0 ||
      Boolean(result.qzone) ||
      result.selectedPics.length > 0 ||
      result.signatures.length > 0 ||
      result.quests.length > 0 ||
      result.circleImages.length > 0;
    return hasAny ? result : null;
  } catch {
    return null;
  }
}

/**
 * 统一抽取 `48176`（`contentlist`）正文段落；兼容只传入单块 `dynamicDesc2` 的旧载荷。
 */
export function extractQqDynamicContentBlocks(input: {
  dynamicContents?: ReadonlyArray<QqDynamicDescBlock>;
  dynamicDesc2?: QqDynamicDescBlock;
}): QqDynamicDescBlock[] {
  if (Array.isArray(input.dynamicContents) && input.dynamicContents.length > 0) {
    return input.dynamicContents.filter((item): item is QqDynamicDescBlock =>
      Boolean(item?.mainDesc?.trim()),
    );
  }
  if (input.dynamicDesc2?.mainDesc?.trim()) return [input.dynamicDesc2];
  return [];
}

/** 拼接 `48176` 正文纯文本，严格忽略 `48179`（`subDesc`，实际是十六进制色值）。 */
export function qqDynamicContentText(input: {
  dynamicContents?: ReadonlyArray<QqDynamicDescBlock>;
  dynamicDesc2?: QqDynamicDescBlock;
}): string {
  const blocks = extractQqDynamicContentBlocks(input);
  if (blocks.length === 0) return '';
  if (blocks.length === 1) return blocks[0]!.mainDesc?.trim() ?? '';
  return blocks
    .map((b) => b.mainDesc ?? '')
    .join('')
    .trim();
}

/**
 * 解析 TOFU 卡片的展示主体身份（单人或双人）。
 *
 * 规则对照 Android QQ 9.5.0 `AIOTofuContentComponent.u2` 与各 `tofu/view/*`：
 *   - `beancurstyle = 6`（`busiid = 11` 迷你资料卡）、`beancurstyle = 9`（`busiid = 18`）、
 *     `beancurstyle = 8`：官方直接取 `MsgRecord.peerUid/peerUin`，不读 `48182`（`uinlist`
 *     在 `busiid = 11` 下恒为 `[自己]`）。无会话上下文时从 `busiuuid = <peerUin>_<selfUin>`
 *     提取对方，绝不把本人当成卡片主体。
 *   - 双人卡（`uinlist` 含 2 个及以上有效 uin，如 `busiid = 22` 密友绑定、`15` 纪念日提醒）：
 *     保留双方，并在已知 `selfUin` 时把对方排在前面，避免只取 `[0]` 丢失另一方或顺序错位。
 *   - 其余单人发布者卡（说说/个签/生日/装扮等）：取 `uinlist[0]`，缺失时回落 `peer`。
 */
export function resolveQqDynamicSubjects(input: QqDynamicSubjectInput): QqDynamicSubject[] {
  const selfUin = normalizeUin(input.selfUin);
  const peerUin = normalizeUin(input.peer?.uin);
  const peerUid = input.peer?.uid?.trim() || undefined;
  const peerSubject: QqDynamicSubject | undefined =
    peerUin || peerUid
      ? {
          ...(peerUin ? { uin: peerUin } : {}),
          ...(peerUid ? { uid: peerUid } : {}),
          ...(input.peer?.name ? { name: input.peer.name } : {}),
          ...(input.peer?.avatarUrl !== undefined ? { avatarUrl: input.peer.avatarUrl } : {}),
        }
      : undefined;

  const uins = dedupeStrings(
    (input.publisherUin ?? []).map((u) => normalizeUin(u)).filter((u): u is string => Boolean(u)),
  );

  const isMiniCard = isQqDynamicMiniCard(input);
  if (isMiniCard) {
    if (peerSubject) return [peerSubject];
    const idPair = input.dynamicId?.trim().match(/^(\d{5,})_(\d{5,})$/);
    if (idPair) {
      const first = normalizeUin(idPair[1]);
      const second = normalizeUin(idPair[2]);
      // MiniCard 的 48182（uinlist）恒装自己；缺 selfUin 时也能用它交叉排除本人。
      const excluded = new Set<string>([...(selfUin ? [selfUin] : []), ...uins]);
      if (first && !excluded.has(first)) return [{ uin: first }];
      if (second && !excluded.has(second)) return [{ uin: second }];
      if (!selfUin && uins.length === 0 && first) return [{ uin: first }];
    }
    const nonSelf = selfUin ? uins.find((u) => u !== selfUin) : undefined;
    return nonSelf ? [{ uin: nonSelf }] : [];
  }

  const isOtherPeerAnchored =
    input.dynamicType === 18 || input.dynamicFlag48174 === 9 || input.dynamicFlag48174 === 8;

  if (isOtherPeerAnchored) {
    if (peerSubject) return [peerSubject];
    const candidate = selfUin ? uins.find((u) => u !== selfUin) : uins[0];
    return candidate ? [{ uin: candidate }] : [];
  }

  if (uins.length >= 2) {
    const ordered = peerSubject?.uin
      ? [...uins.filter((u) => u === peerSubject.uin), ...uins.filter((u) => u !== peerSubject.uin)]
      : selfUin
        ? [...uins.filter((u) => u !== selfUin), ...uins.filter((u) => u === selfUin)]
        : uins;
    return ordered
      .slice(0, 2)
      .map((uin) => (peerSubject && peerSubject.uin === uin ? peerSubject : { uin }));
  }

  if (uins.length === 1) {
    const uin = uins[0]!;
    return [peerSubject && peerSubject.uin === uin ? peerSubject : { uin }];
  }

  return peerSubject ? [peerSubject] : [];
}

/**
 * 为纯文本复制、导出、搜索预览、MCP 与 AI 摘要生成可读内容行（绝不混入 `subDesc` 颜色码或内部字段）。
 */
export function qqDynamicPlainParts(data: QqDynamicLikeData): {
  label: string;
  headline?: string;
  body?: string;
  details: string[];
} {
  const label = qqDynamicTypeLabel(data.dynamicType, data.dynamicFlag48174);
  const headline = data.dynamicDesc?.mainDesc?.trim() || undefined;
  const body = qqDynamicContentText(data) || undefined;
  const details: string[] = [];

  if (isQqDynamicMiniCard(data)) {
    const mini = parseQqDynamicMiniCard(data.dynamicMeta);
    if (mini) {
      const basicParts: string[] = [];
      if (mini.basic?.gender === 'male') basicParts.push('男');
      else if (mini.basic?.gender === 'female') basicParts.push('女');
      if (mini.basic?.age) basicParts.push(`${mini.basic.age}岁`);
      if (mini.basic?.place) basicParts.push(mini.basic.place);
      if (mini.basic?.addFriendSource) basicParts.push(`来自${mini.basic.addFriendSource}`);
      if (basicParts.length > 0) details.push(basicParts.join(' · '));
      if (mini.labels.length > 0) details.push(mini.labels.join(' · '));
      if (mini.signatures.length > 0) details.push(`个签「${mini.signatures[0]}」`);
      if (mini.quests.length > 0) {
        const q = mini.quests[0]!;
        const qa = [q.question, q.answer].filter(Boolean).join('：');
        if (qa) details.push(qa);
      }
      if (mini.qzone?.spaceName) details.push(`空间「${mini.qzone.spaceName}」`);
      const photoCount =
        (mini.qzone?.imageUrls.length ?? 0) + mini.selectedPics.length + mini.circleImages.length;
      if (photoCount > 0 && details.length === 0) details.push(`${photoCount} 张空间照片`);
    }
  }

  return { label, headline, body, details };
}

/** 单行摘要（供导出、HTML、搜索预览、MCP、AI 提示词共用）。 */
export function qqDynamicSummaryText(data: QqDynamicLikeData): string {
  const { label, headline, body, details } = qqDynamicPlainParts(data);
  const title = headline || (details.length > 0 || body ? label : '');
  const payload = [body, ...details].filter(Boolean).join(' · ');
  if (title && payload) return `${title}：${payload}`;
  return title || payload || '';
}
