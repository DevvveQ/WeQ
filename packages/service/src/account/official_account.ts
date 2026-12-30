/**
 * QQ 公众号（103）只读入口，按 peerUid 读取 c2c_msg_table。
 * 目录与完整消息页保留全部元素类型。
 */

import type { AccountSession } from '@weq/account';
import type { RenderC2cMsg } from './msg';
import type { C2cMsg } from '@weq/db';
import { classifyChatType } from '@weq/codec';
import { feedConversationPreview } from './ark_feed';
import { toRenderElements } from './msg_view';
import { resolveC2cPartition } from './c2c_partition';
import {
  readonlyConversationDayPage,
  readonlyConversationPage,
  type ReadonlyPageRequest,
} from './readonly_conversation';
import { messageReadPosition, messageReadCursor } from '../common/client_preferences';

export interface OfficialAccountSummary {
  peerUid: string;
  displayName: string;
  avatarUrl: string | null;
  targetUin: string;
  sendTime: bigint;
  prompt: string;
  latestReadPosition: string;
}

export class OfficialAccountService {
  constructor(private readonly session: AccountSession) {}

  /**
   * 列出已登记公众号，最新记录不含 Ark 时也保留会话。
   */
  async listAccounts(): Promise<OfficialAccountSummary[]> {
    // 沿用最近会话的默认窗口。预览来自下方真实消息，目录无需读取和解码 40051。
    const recent = await this.session.recentContacts.getRecentContact(undefined, undefined, {
      summaryOnly: true,
    });
    const contacts = recent.filter((row) => classifyChatType(row.chatType) === 'official');
    if (!contacts.length) return [];

    const profiles = new Map<string, { nick: string; uin: bigint }>();
    try {
      const names = await this.session.profileInfo.memberNamesByUids(
        contacts.map((row) => row.targetUid),
      );
      for (const row of names) profiles.set(row.uid, row);
    } catch {
      // 资料库不可用时仍用最近会话里的名称和号码。
    }
    const out: OfficialAccountSummary[] = [];

    for (const c of contacts) {
      const latest = await this.session.c2cMsgs.listHistory(
        await resolveC2cPartition(this.session.uidMap, c.targetUid),
        {
          min: -(1n << 63n),
          max: (1n << 63n) - 1n,
          descending: true,
          limit: 1,
          includeSeqless: true,
        },
      );
      const rendered = latest.map((msg: C2cMsg) => this.renderC2c(msg));
      const first = rendered[0];

      const profile = profiles.get(c.targetUid);

      out.push({
        peerUid: c.targetUid,
        displayName: profile?.nick || c.targetDisplayName,
        avatarUrl: null, // 前端用 targetUin 拼接
        targetUin: String(profile?.uin || c.targetUin),
        sendTime: first?.sendTime ?? c.sendTime,
        prompt: first ? feedConversationPreview(first.elements) : '',
        latestReadPosition: first ? messageReadPosition(first) : '0:0:0',
      });
    }

    return out;
  }

  listMessages(peerUid: string, request: ReadonlyPageRequest) {
    return readonlyConversationPage(this.session, { kind: 'official', peerUid }, request);
  }
  listDayMessages(
    peerUid: string,
    range: { start: number; end: number },
    cursor?: { time: number; rowId: string },
    limit = 50,
  ) {
    return readonlyConversationDayPage(
      this.session,
      { kind: 'official', peerUid },
      range,
      cursor,
      limit,
    );
  }
  async countUnread(peerUid: string, readSeq: string) {
    return this.session.c2cMsgs.countIncomingAfter(
      await resolveC2cPartition(this.session.uidMap, peerUid),
      messageReadCursor(readSeq),
    );
  }

  private renderC2c(m: C2cMsg): RenderC2cMsg {
    return { ...m, elements: toRenderElements(m.elements) };
  }
}
