import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountSession } from '@weq/account';
import type { PersonHistoryRow } from '@weq/db';
import type { HistoryTarget, HistoryPoint } from '../shared/person_history';
import {
  formatDeviceChannels,
  PLATFORM_LABELS,
  resolveDeviceSourcePresentation,
  type DeviceSourceForm,
  type DeviceSourcePresentation,
  type MessageDeviceSourceWire,
  type OfflineClientClusterKind,
} from '../shared/message_device_source';
import { neighborPlatform, type SequenceSample } from '../shared/device_sequences';
import { privateSequenceSample, sequenceEvidence } from './contact_devices';
import {
  accountRuntimeCacheRoot,
  getAppContext,
  requirePlatform,
  type AccountServices,
} from './context/app_context';
import { onAccountClosing } from './context/account_runtime';
import {
  getClientBuildOverrideStore,
  matchesDeviceSourceIdentity,
  type StoredDeviceSourceEntry,
} from './message_device_sources';
import { getQqClientBuildCatalogCached } from './qq_client_builds';
import {
  PersonHistoryStore,
  type DeviceFieldUpdate,
  type Observation,
} from './person_history_store';

const stores = new WeakMap<AccountSession, PersonHistoryStore>();
let overrideEpoch = 0;
const recentOverrideSubAppIds: Array<{ epoch: number; subAppId: string }> = [];
onAccountClosing((session) => {
  if (session) {
    stores.get(session)?.close();
    stores.delete(session);
  }
});

function sessionFor(services: AccountServices) {
  const { account, services: current } = getAppContext();
  if (!account || services !== current) throw new Error('账号或数据源已切换');
  return account;
}
const VENDOR_CHANNELS = new Set(['小米', '华为', '荣耀', 'vivo', 'OPPO', '三星']);

function deviceFormOf(m: DeviceSourcePresentation): DeviceSourceForm | undefined {
  if (m.matchKind === 'override') return m.override?.form ?? m.iconForm;
  if (m.matchKind === 'verified' || m.matchKind === 'inferred') {
    const forms = m.autoBuild?.forms;
    if (forms?.length === 1 && (forms[0] === 'phone' || forms[0] === 'pad')) return forms[0];
  }
  return m.iconForm;
}

function deviceChannelOf(m: DeviceSourcePresentation): string | undefined {
  if (m.matchKind !== 'verified' && m.matchKind !== 'inferred') return undefined;
  const build = m.autoBuild;
  return build && 'channels' in build
    ? (formatDeviceChannels(build.channels) ?? undefined)
    : undefined;
}

function formatDevicePlatformLabel(
  platform: keyof typeof PLATFORM_LABELS,
  product: string | undefined,
  form: DeviceSourceForm | undefined,
  singleVendor: string | undefined,
  channel: string | undefined,
  fallback: string,
): string {
  const formWord = form === 'pad' ? '平板' : form === 'phone' ? '手机' : '';
  const withChannel = (base: string) => (channel ? `${base}（${channel}）` : base);
  if (product === 'watch') return withChannel('QQ 手表');
  if (product === 'tim') {
    if (platform === 'android' || platform === 'ios' || platform === 'harmonyos') {
      const base = formWord
        ? `${PLATFORM_LABELS[platform]} ${singleVendor ?? ''}${formWord} TIM`
        : `${PLATFORM_LABELS[platform]} TIM`;
      return singleVendor && formWord ? base : withChannel(base);
    }
    return withChannel(fallback);
  }
  if (product === 'hd') {
    if (platform === 'android' || platform === 'ios' || platform === 'harmonyos') {
      const base = formWord
        ? `${PLATFORM_LABELS[platform]} ${singleVendor ?? ''}${formWord} QQ HD`
        : `${PLATFORM_LABELS[platform]} QQ HD`;
      return singleVendor && formWord ? base : withChannel(base);
    }
    return withChannel(fallback);
  }
  if (platform === 'ios') {
    const base = form === 'phone' ? 'iPhone QQ' : form === 'pad' ? 'iPad QQ' : 'iOS QQ';
    return withChannel(base);
  }
  if (platform === 'android' || platform === 'harmonyos') {
    if (formWord) {
      const base = `${PLATFORM_LABELS[platform]} ${singleVendor ?? ''}${formWord}`;
      return singleVendor ? base : withChannel(base);
    }
    return withChannel(`${PLATFORM_LABELS[platform]} QQ`);
  }
  return withChannel(fallback);
}

function historyPlatformLabel(
  m: DeviceSourcePresentation,
  form: DeviceSourceForm | undefined,
  channel: string | undefined,
): string {
  if (m.matchKind === 'verified' || m.matchKind === 'inferred') {
    const build = m.autoBuild;
    if (build) {
      const rawChannels = 'channels' in build ? build.channels : undefined;
      const singleVendor =
        rawChannels?.length === 1 && VENDOR_CHANNELS.has(rawChannels[0]!)
          ? rawChannels[0]!
          : undefined;
      return formatDevicePlatformLabel(
        build.platform,
        build.product,
        form,
        singleVendor,
        channel,
        m.platformLabel,
      );
    }
  }
  if (m.matchKind === 'override' && m.override) {
    return formatDevicePlatformLabel(
      m.override.platform,
      m.override.product,
      form,
      undefined,
      undefined,
      m.platformLabel,
    );
  }
  const base = m.platformLabel.replace(/ 主线特征$| 特征$| 客户端$/, '');
  return base === 'Android' ? 'Android QQ' : base;
}

function applyDevicePresentation(
  row: Pick<
    Observation,
    'platform' | 'version' | 'icon' | 'form' | 'channel' | 'inferred' | 'verifiedVersion'
  >,
  m: DeviceSourcePresentation | null | undefined,
): void {
  if (m?.entityKind) {
    row.platform = m.platformLabel;
    row.icon = m.iconKind ?? undefined;
    row.inferred = m.inferred;
  } else if (m?.iconKind && m.menuLabel) {
    const form = deviceFormOf(m);
    const channel = deviceChannelOf(m);
    row.icon = m.iconKind;
    row.form = form;
    row.channel = channel;
    row.inferred = m.inferred;
    row.platform = m.iconKind === 'unknown' ? m.menuLabel : historyPlatformLabel(m, form, channel);
    row.version = m.versionLabel || '版本未知';
    row.verifiedVersion =
      (m.matchKind === 'verified' && m.autoBuild?.versions?.length === 1) ||
      (m.matchKind === 'inferred' &&
        m.autoBuild?.versions?.length === 1 &&
        Boolean(row.version && row.version !== '版本未知' && !row.version.includes(' / ')));
  }
}

function historyStorePath(services: AccountServices) {
  const session = sessionFor(services);
  const root = accountRuntimeCacheRoot(getAppContext());
  const file = statSync(session.msgDbPath);
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        // 索引存有计算后的平台、形态、渠道和版本。规则或表结构更换时按需重建，避免复用旧判断。
        'device-evidence-v14',
        session.context.uin,
        services.accountConfig.getRecord()?.configId,
        session.msgDbPath,
        file.dev,
        file.ino,
        file.birthtimeMs,
      ]),
    )
    .digest('hex');
  return root ? join(root, 'person-history', `${id}.sqlite`) : ':memory:';
}

export function historyStore(services: AccountServices) {
  const session = sessionFor(services);
  let store = stores.get(session);
  if (!store) {
    store = new PersonHistoryStore(historyStorePath(services));
    stores.set(session, store);
  }
  return store;
}

async function applySubAppIdOverride(services: AccountServices, subAppId: string): Promise<number> {
  const session = sessionFor(services);
  let store = stores.get(session);
  if (!store) {
    let path: string;
    try {
      path = historyStorePath(services);
    } catch {
      return 0;
    }
    if (path === ':memory:' || !existsSync(path)) return 0;
    store = new PersonHistoryStore(path);
    stores.set(session, store);
  }
  const rows = await store.call('messagesBySubAppId', subAppId);
  if (!rows.length) return 0;
  const root = requirePlatform().appDataRoot();
  const catalog = getQqClientBuildCatalogCached(root);
  const overrides = getClientBuildOverrideStore(root).listOverrides();
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.kind}:${r.conv}`;
    const list = groups.get(k) ?? [];
    if (!list.length) groups.set(k, list);
    list.push(r);
  }
  const updates: DeviceFieldUpdate[] = [];
  const subAppNum = Number(subAppId);
  for (const list of groups.values()) {
    const { kind, conv } = list[0]!;
    const live = await services.deviceSources.lookupBatch(
      kind,
      conv,
      list.map((r) => r.seq),
    );
    for (const r of list) {
      const source = live.get(r.seq) ?? { fromInstId: subAppNum };
      const cluster = (r.cluster as OfflineClientClusterKind | null) ?? null;
      const m = resolveDeviceSourcePresentation(source, catalog, overrides, cluster);
      const next: DeviceFieldUpdate = { uid: r.uid, kind: r.kind, conv: r.conv, id: r.id };
      applyDevicePresentation(next, m);
      updates.push(next);
    }
  }
  return store.call('updateDeviceFields', updates);
}

/** 修改或清除构建号手动标注后，原地刷新已缓存的名片与客户端历史记录。 */
export async function refreshHistoryDeviceOverride(
  services: AccountServices,
  subAppId: string,
): Promise<number> {
  overrideEpoch += 1;
  recentOverrideSubAppIds.push({ epoch: overrideEpoch, subAppId });
  if (recentOverrideSubAppIds.length > 64) {
    recentOverrideSubAppIds.splice(0, recentOverrideSubAppIds.length - 64);
  }
  return applySubAppIdOverride(services, subAppId);
}

async function replayConcurrentOverrides(
  services: AccountServices,
  sinceEpoch: number,
): Promise<void> {
  if (overrideEpoch === sinceEpoch) return;
  const changed = new Set<string>();
  for (const item of recentOverrideSubAppIds) {
    if (item.epoch > sinceEpoch) changed.add(item.subAppId);
  }
  for (const subAppId of changed) {
    await applySubAppIdOverride(services, subAppId);
  }
}
function sources(services: AccountServices, target: HistoryTarget) {
  const session = sessionFor(services);
  const self =
    target.uid === session.selfUid ||
    session.uidMap.uinByUid(target.uid)?.toString() === session.context.uin;
  const kinds: HistoryPoint['kind'][] =
    target.scope === 'all' ? ['c2c', 'group'] : [target.scope === 'c2c' ? 'c2c' : 'group'];
  return kinds.map((kind) => ({
    kind,
    uid: target.uid,
    self,
    groupCode: target.scope === 'current' ? target.groupCode : undefined,
  }));
}

async function observations(services: AccountServices, rows: PersonHistoryRow[]) {
  if (!rows.length) return [];
  const root = requirePlatform().appDataRoot();
  const catalog = getQqClientBuildCatalogCached(root);
  const overrides = getClientBuildOverrideStore(root).listOverrides();
  const conversations = new Map<string, PersonHistoryRow[]>();
  for (const row of rows) {
    const list = conversations.get(row.conv) ?? [];
    if (!list.length) conversations.set(row.conv, list);
    list.push(row);
  }
  const record = services.accountConfig?.getRecord?.();
  const allowLocalSendType = !(record?.static || record?.mobile);
  const output: Observation[] = [];
  const matches = new Map<string, ReturnType<typeof resolveDeviceSourcePresentation>>();
  for (const [conv, list] of conversations) {
    const kind = list[0]!.kind;
    const seqs = list.map((r) => r.seq);
    const entries: Map<string, StoredDeviceSourceEntry> =
      typeof services.deviceSources.lookupBatchEntries === 'function'
        ? await services.deviceSources.lookupBatchEntries(kind, conv, seqs)
        : new Map(
            Array.from(
              await services.deviceSources.lookupBatch(kind, conv, seqs),
              ([seq, source]) => [seq, { source, ...(source.sentFromWeq ? { isSelf: true } : {}) }],
            ),
          );
    const liveForRow = (row: PersonHistoryRow): MessageDeviceSourceWire | undefined => {
      const entry = entries.get(row.seq);
      if (!entry) return undefined;
      return matchesDeviceSourceIdentity(kind, entry, {
        msgRandom: row.msgRandom,
        clientSeq: kind === 'c2c' ? row.clientSeq : undefined,
        sendType: row.sendType,
        isSelf: row.isSelf,
        msgType: row.msgType,
      })
        ? entry.source
        : undefined;
    };
    const privatePeer = kind === 'c2c' && !list[0]!.isSelf;
    const eligible = new Map<string, SequenceSample>();
    if (privatePeer) {
      list.sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const row of list) {
        const sample = privateSequenceSample(row, liveForRow(row), (source, cluster) =>
          resolveDeviceSourcePresentation(source, catalog, overrides, cluster),
        );
        if (sample) eligible.set(row.msgId, sample);
      }
    }
    const samples = [...eligible.values()];
    let index = 0;
    for (const r of list) {
      let source: MessageDeviceSourceWire | undefined = liveForRow(r);
      const sample = eligible.get(r.msgId);
      if (sample) {
        const hint = !source?.fromInstId ? neighborPlatform(samples, index) : undefined;
        if (hint) source = { ...source, sequenceHint: hint };
        index++;
      }
      const key = [
        source?.fromAppId,
        source?.fromInstId,
        source?.liveCluster,
        source?.sentFromWeq,
        source?.hostPlatform,
        source?.sequenceHint?.platform,
        r.cluster,
        r.sendType,
        allowLocalSendType,
      ].join('/');
      if (!matches.has(key)) {
        matches.set(
          key,
          resolveDeviceSourcePresentation(source, catalog, overrides, r.cluster, {
            isSelf:
              r.isSelf &&
              (!allowLocalSendType || r.sendType !== 1 || !!r.cluster || !!source?.liveCluster),
            sendType: r.sendType,
            allowLocalSendType,
          }),
        );
      }
      const m = matches.get(key);
      const row: Observation = {
        ...r,
        cluster: sample?.cluster,
        subAppId: source?.fromInstId ? String(source.fromInstId) : undefined,
      };
      applyDevicePresentation(row, m);
      output.push(row);
    }
  }
  return output;
}

export async function scanHistoryBatch(
  services: AccountServices,
  target: HistoryTarget,
  restart = false,
  skipKinds?: ReadonlySet<HistoryPoint['kind']>,
) {
  const store = historyStore(services);
  const startEpoch = overrideEpoch;
  const active = sources(services, target).filter(
    (request) => restart || !skipKinds?.has(request.kind),
  );
  const batches = await Promise.all(
    active.map(async (request) => {
      const { kind } = request;
      const previous = await store.call('cursor', target, kind);
      const progress = restart ? {} : previous;
      const page = await services.msgs.personHistoryPage({
        ...request,
        limit: 1024,
        after: progress.after,
        cursor: progress.cursor,
        indexed: progress.indexed,
      });
      sessionFor(services);
      const resetFromIndexed = Boolean(progress.indexed && page.indexed === false);
      const indexed = resetFromIndexed ? false : (page.indexed ?? progress.indexed);
      const prevHigh = resetFromIndexed ? undefined : progress.high;
      const prevAfter = resetFromIndexed ? undefined : progress.after;
      const high = prevHigh ?? page.highWater ?? prevAfter ?? (indexed ? '0:0' : '0');
      const next = page.nextCursor
        ? {
            after: prevAfter,
            cursor: page.nextCursor,
            high,
            ...(indexed ? { indexed: true } : {}),
          }
        : { after: high, ...(indexed ? { indexed: true } : {}) };
      return {
        batch: { kind, restart, previous, next, rows: await observations(services, page.rows) },
        progress: {
          kind,
          scanned: page.scanned,
          ...(page.scannedTime !== undefined ? { scannedTime: page.scannedTime } : {}),
          done: !page.nextCursor,
        },
      };
    }),
  );
  const done = batches.every((b) => b.progress.done);
  const count = await store.call(
    'write',
    target,
    batches.map((b) => b.batch),
  );
  await replayConcurrentOverrides(services, startEpoch);
  return { done, count, scanned: batches.map((b) => b.progress) };
}

async function readRecent(services: AccountServices, target: HistoryTarget) {
  const startEpoch = overrideEpoch;
  const batches = await Promise.all(
    sources(services, target).map(async (request) => {
      const rows = await services.msgs.personHistoryRecent({ ...request, limit: 4096 });
      if (request.kind === 'group' && !request.self && !request.groupCode) {
        const groupSources = await services.deviceSources.recentGroupSources(request.uid);
        if (groupSources.length) {
          const recent = await services.msgs.personHistoryRecent({
            ...request,
            limit: 2048,
            groupSources,
          });
          rows.push(...recent);
        }
      }
      sessionFor(services);
      return { kind: request.kind, rows: await observations(services, rows) };
    }),
  );
  await historyStore(services).call('write', target, batches);
  await replayConcurrentOverrides(services, startEpoch);
}

function deviceHints(recent: Record<string, unknown>[], self: boolean) {
  if (self) return [];
  const privateSamples = recent.map((r) => ({
    time: Number(r.time),
    clientSeq: Number(r.clientSeq),
    cluster: r.cluster as OfflineClientClusterKind | undefined,
  }));
  return sequenceEvidence(privateSamples).map(({ cluster, start, end, groupCount }) => ({
    platform: resolveDeviceSourcePresentation(null, undefined, undefined, cluster)?.menuLabel ?? '',
    start,
    end,
    groupCount,
  }));
}

export async function historySummary(
  services: AccountServices,
  target: HistoryTarget,
  recent: boolean,
  confirmed: boolean,
) {
  const store = historyStore(services);
  if (recent) await readRecent(services, target);
  const { recent: samples, ...summary } = await store.call(
    'summary',
    target,
    confirmed,
    services.msgs.hiddenNativeMessageIds(),
  );
  const codes = [...new Set(summary.rows.flatMap((r) => (r.groupCode ? [r.groupCode] : [])))];
  const names = new Map<string, string>();
  for (let i = 0; i < codes.length; i += 500) {
    const chunk = codes.slice(i, i + 500).map((c) => BigInt(c));
    const groups = await services.groupInfo.listAllGroups(chunk.length, 0, chunk);
    for (const group of groups)
      names.set(
        String(group.groupCode),
        group.remark?.trim() || group.groupName?.trim() || String(group.groupCode),
      );
  }
  for (const row of summary.rows) if (row.groupCode) row.groupName = names.get(row.groupCode);
  const self = sources(services, target)[0]!.self;
  const hints = deviceHints(samples, self);
  for (const h of hints) {
    const root = summary.rows.find(
      (row) => row.value === (h.platform === 'iOS / iPad' ? 'iOS' : h.platform),
    );
    if (root) root.detail = `私聊中有 ${h.groupCount} 组消息序号交替递增，无法据此确定设备数量`;
  }
  return { ...summary, hints };
}
