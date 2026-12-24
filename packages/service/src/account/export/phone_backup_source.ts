/**
 * 手机备份（msgbackup）导出源。
 *
 * 备份消息存放在解密后消息库的 `msg_1_<chatUin>`（群聊）或 `msg_3_<chatUin>`
 * （私聊 / 临时会话）表里，40900 扩展列自带已解码所需的原始元素；附件在对应的
 * `res_1_<chatUin>` / `res_3_<chatUin>` 与 `filecontext`/resfile 里，由桌面端读取后
 * 以元素索引 + 本地缓存路径交给这里。这个适配源只实现导出管线用到的 MsgService
 * 子集，让 JSON / TXT / HTML / CSV / XLSX / ChatLab 以及媒体复制原样复用，不读取
 * 当前账号的本地消息/缓存/云端媒体。
 */

import type { RenderElement } from '../msg_view';
import type { RenderC2cMsg, RenderGroupMsg } from '../msg';
import type { MessageFilter } from '../message_filter';
import type { MessageJournal } from './message_journal';

/** 随导出任务持久化的手机备份会话身份快照。 */
export interface PhoneBackupExportTaskMeta {
  backupId: string;
  /** 备份会话后缀；完整表名见 `msgTable`（群聊 `msg_1_*`、私聊/临时会话 `msg_3_*`）。 */
  chatUin: string;
  /** 解密消息库里的消息表名；旧任务缺失时按会话类型回退到 `msg_1_/_msg_3_`。 */
  msgTable?: string;
  /** 导出管线使用的会话类型。 */
  kind: 'group' | 'c2c';
  /** 群聊＝群号；私聊＝对方 uid（未知时可为空串）。 */
  peerUid: string;
  /** 群聊＝群号；私聊＝对方 QQ 号（未知时可为空串）。 */
  peerUin: string;
  /** 备份会话标题快照（仅用于展示/兜底）。 */
  title: string;
  ownerUid: string;
  ownerUin: string;
}

export interface PhoneBackupExportMessage {
  msgId: string;
  msgSeq: string;
  msgRandom: string;
  sendTime: string;
  senderUid: string;
  senderUin: string;
  senderName: string;
  elements: RenderElement[];
  /** 只指向备份附件本体；不包含当前账号缓存或云端补全文件。 */
  attachments?: Array<{ index: number; path: string }>;
}

export interface PhoneBackupExportDeps {
  /** 读取一条会话的全部消息（时间升序）。元素会由适配源按导出轮次克隆。 */
  loadConversation(meta: PhoneBackupExportTaskMeta): Promise<PhoneBackupExportMessage[]>;
}

function safeBigInt(value: string | undefined): bigint {
  return value && /^-?\d+$/.test(value) ? BigInt(value) : 0n;
}

/**
 * 手机备份消息源——实现导出管线 `MsgService` 用到的成员子集。
 * 不提供漫游/消息补全、转发缓存或附件补全；仅回放备份里已有的消息和附件。
 */
export class PhoneBackupMsgSource {
  exportJournal?: MessageJournal;
  exportFilter?: MessageFilter;
  exportSignal?: AbortSignal;
  readonly salvage = undefined;

  private loaded: Promise<PhoneBackupExportMessage[]> | null = null;
  private readonly mediaPaths = new WeakMap<RenderElement, string>();

  constructor(
    private readonly deps: PhoneBackupExportDeps,
    private readonly meta: PhoneBackupExportTaskMeta,
    filter?: MessageFilter,
    signal?: AbortSignal,
  ) {
    this.exportFilter = filter;
    this.exportSignal = signal;
  }

  private messages(): Promise<PhoneBackupExportMessage[]> {
    if (!this.loaded) this.loaded = this.deps.loadConversation(this.meta);
    return this.loaded;
  }

  /** 给媒体扫描阶段查询：当前导出元素对应哪个备份附件文件。 */
  mediaPathOf(element: RenderElement): string | undefined {
    return this.mediaPaths.get(element);
  }

  private renderGroup(message: PhoneBackupExportMessage): RenderGroupMsg {
    const base = this.toRenderBase(message);
    return {
      ...base,
      targetGroupCode: this.meta.chatUin,
    };
  }

  private renderC2c(message: PhoneBackupExportMessage): RenderC2cMsg {
    const base = this.toRenderBase(message);
    return {
      ...base,
      targetUid: this.meta.peerUid || this.meta.chatUin,
      targetUin: safeBigInt(this.meta.peerUin),
    };
  }

  private toRenderBase(message: PhoneBackupExportMessage) {
    // 每轮导出都克隆元素：各格式导出器会原地写 exportPath / 展开发送者信息等字段，
    // 复用同一批对象会让并行格式互相串改。
    const elements = structuredClone(message.elements) as RenderElement[];
    for (const attachment of message.attachments ?? []) {
      const element = elements[attachment.index];
      if (element) this.mediaPaths.set(element, attachment.path);
    }
    return {
      msgId: safeBigInt(message.msgId),
      msgSeq: safeBigInt(message.msgSeq),
      sendTime: safeBigInt(message.sendTime),
      senderUid: message.senderUid,
      senderUin: safeBigInt(message.senderUin),
      elements,
      ...(message.msgRandom && /^\d+$/.test(message.msgRandom)
        ? { msgRandom: BigInt(message.msgRandom) }
        : {}),
      ...(message.senderName
        ? {
            senderName: message.senderName,
            senderAtTime: { name: message.senderName, kind: 'nickname' as const },
          }
        : {}),
    };
  }

  /** 群聊：按备份中的时间顺序一次给出全部消息（保留损坏容错管线之外的稳定顺序）。 */
  async *exportGroupMessages(
    _groupCode: string,
    _pageSize: number,
  ): AsyncGenerator<RenderGroupMsg> {
    const messages = await this.messages();
    for (const message of messages) {
      this.exportSignal?.throwIfAborted();
      yield this.renderGroup(message);
    }
  }

  /** 私聊：同群聊，直接回放备份消息表。 */
  async *exportC2cMessages(_peerUid: string, _pageSize: number): AsyncGenerator<RenderC2cMsg> {
    const messages = await this.messages();
    for (const message of messages) {
      this.exportSignal?.throwIfAborted();
      yield this.renderC2c(message);
    }
  }

  /** 历史接口兜底；正式导出走 exportGroupMessages/exportC2cMessages。 */
  async getGroupAfter(): Promise<RenderGroupMsg[]> {
    return [];
  }

  async getC2cAfter(): Promise<RenderC2cMsg[]> {
    return [];
  }

  async getGroupSeqlessAfterRowId(): Promise<Array<RenderGroupMsg & { rowId: bigint }>> {
    return [];
  }

  async getC2cSeqlessAfterRowId(): Promise<Array<RenderC2cMsg & { rowId: bigint }>> {
    return [];
  }

  async getC2cSeqDesc(): Promise<{ seqs: bigint[]; below: bigint | null; above: bigint | null }> {
    return { seqs: [], below: null, above: null };
  }

  async getGroupSeqDesc(): Promise<{ seqs: bigint[]; below: bigint | null; above: bigint | null }> {
    return { seqs: [], below: null, above: null };
  }

  takeSalvageSkips(): [] {
    return [];
  }

  async countConv(
    _kind: string,
    _conv: string,
    range?: { startTime?: number; endTime?: number },
  ): Promise<number> {
    const messages = await this.messages();
    if (!range || (range.startTime === undefined && range.endTime === undefined)) {
      return messages.length;
    }
    return messages.filter((message) => {
      const time = Number(message.sendTime);
      if (range.startTime !== undefined && time < range.startTime) return false;
      if (range.endTime !== undefined && time > range.endTime) return false;
      return true;
    }).length;
  }

  async getRawElements(): Promise<{ elements: RenderElement[]; kind: 'group' | 'c2c' } | null> {
    return null;
  }

  async getMsgDecoration(): Promise<null> {
    return null;
  }

  async listForward(): Promise<never[]> {
    return [];
  }

  async setPttTranscript(): Promise<boolean> {
    return false;
  }
}
