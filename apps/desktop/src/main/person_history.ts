import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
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
import {
  alternatingVersions,
  neighborPlatform,
  type SequenceSample,
} from '../shared/device_sequences';
import { privateSequenceSample, sequenceEvidence } from './contact_devices';
import {
  accountRuntimeCacheRoot,
  getAppContext,
  requirePlatform,
  type AccountServices,
} from './context/app_context';
import { onAccountClosing } from './context/account_runtime';
import { getClientBuildOverrideStore } from './message_device_sources';
import { getQqClientBuildCatalogCached } from './qq_client_builds';
import { PersonHistoryStore, type Observation } from './person_history_store';

const stores = new WeakMap<AccountSession, PersonHistoryStore>();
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
  const withChannel = (base: string) => (channel ? `${base} · ${channel}` : base);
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

export function historyStore(services: AccountServices) {
  const session = sessionFor(services);
  let store = stores.get(session);
  if (!store) {
    const root = accountRuntimeCacheRoot(getAppContext());
    const file = statSync(session.msgDbPath);
    const id = createHash('sha256')
      .update(
        JSON.stringify([
          // 索引存有计算后的平台、形态、渠道和版本。规则更换时按需重建，避免复用旧判断。
          'device-evidence-v6',
          session.context.uin,
          services.accountConfig.getRecord()?.configId,
          session.msgDbPath,
          file.dev,
          file.ino,
          file.birthtimeMs,
        ]),
      )
      .digest('hex');
    store = new PersonHistoryStore(
      root ? join(root, 'person-history', `${id}.sqlite`) : ':memory:',
    );
    stores.set(session, store);
  }
  return store;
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

function observations(services: AccountServices, rows: PersonHistoryRow[]) {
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
  const output: Observation[] = [];
  const matches = new Map<string, ReturnType<typeof resolveDeviceSourcePresentation>>();
  for (const [conv, list] of conversations) {
    const kind = list[0]!.kind;
    const live = services.deviceSources.lookupBatch(
      kind,
      conv,
      list.map((r) => r.seq),
    );
    const privatePeer = kind === 'c2c' && !list[0]!.isSelf;
    const eligible = new Map<string, SequenceSample>();
    if (privatePeer) {
      list.sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const row of list) {
        const sample = privateSequenceSample(row, live.get(row.seq), (source, cluster) =>
          resolveDeviceSourcePresentation(source, catalog, overrides, cluster),
        );
        if (sample) eligible.set(row.msgId, sample);
      }
    }
    const samples = [...eligible.values()];
    let index = 0;
    for (const r of list) {
      let source: MessageDeviceSourceWire | undefined = live.get(r.seq);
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
      ].join('/');
      if (!matches.has(key)) {
        matches.set(
          key,
          resolveDeviceSourcePresentation(source, catalog, overrides, r.cluster, {
            isSelf: r.isSelf && (r.sendType !== 1 || !!r.cluster || !!source?.liveCluster),
            sendType: r.sendType,
          }),
        );
      }
      const m = matches.get(key);
      const row: Observation = { ...r, cluster: sample?.cluster };
      if (m?.iconKind && m.iconKind !== 'official' && m.menuLabel) {
        const form = deviceFormOf(m);
        const channel = deviceChannelOf(m);
        row.icon = m.iconKind;
        row.form = form;
        row.channel = channel;
        row.inferred = !['verified', 'override', 'host-platform', 'local-client'].includes(
          m.matchKind,
        );
        row.platform =
          m.iconKind === 'unknown' ? m.menuLabel : historyPlatformLabel(m, form, channel);
        row.version = m.versionLabel || '版本未知';
        row.verifiedVersion =
          (m.matchKind === 'verified' && m.autoBuild?.versions?.length === 1) ||
          (m.matchKind === 'inferred' &&
            Boolean(row.version && row.version !== '版本未知' && !row.version.includes(' / ')));
      }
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
        batch: { kind, restart, previous, next, rows: observations(services, page.rows) },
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
  return { done, count, scanned: batches.map((b) => b.progress) };
}

async function readRecent(services: AccountServices, target: HistoryTarget) {
  const batches = await Promise.all(
    sources(services, target).map(async (request) => {
      const rows = await services.msgs.personHistoryRecent({ ...request, limit: 4096 });
      if (request.kind === 'group' && !request.self && !request.groupCode) {
        const groupSources = services.deviceSources.recentGroupSources(request.uid);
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
      return { kind: request.kind, rows: observations(services, rows) };
    }),
  );
  await historyStore(services).call('write', target, batches);
}

function deviceHints(recent: Record<string, unknown>[], self: boolean) {
  const versions = new Map<string, { time: number; label: string }[]>();
  const privateSamples: SequenceSample[] = [];
  for (const r of recent) {
    const time = Number(r.time);
    if (!self && r.kind === 'c2c')
      privateSamples.push({
        time,
        clientSeq: Number(r.clientSeq),
        cluster: r.cluster as OfflineClientClusterKind | undefined,
      });
    if (!r.verified) continue;
    const platform = String(r.platform);
    const list = versions.get(platform) ?? [];
    list.push({ time, label: String(r.version) });
    versions.set(platform, list);
  }
  const hints = sequenceEvidence(privateSamples).map(({ cluster, start, end, groupCount }) => ({
    platform: resolveDeviceSourcePresentation(null, undefined, undefined, cluster)?.menuLabel ?? '',
    start,
    end,
    groupCount,
    labels: [] as string[],
  }));
  for (const [platform, list] of versions) {
    const pair = alternatingVersions(list);
    if (pair) hints.push({ platform, ...pair, groupCount: pair.labels.length });
  }
  return hints;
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
  return { ...summary, hints: deviceHints(samples, self) };
}
