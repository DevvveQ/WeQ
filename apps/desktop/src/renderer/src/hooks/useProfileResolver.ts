/**
 * 统一的 profile 内存缓存 / 解析器。
 *
 * 把「按 uid 拿昵称 / 头像 / 备注」收敛成单一来源：listProfiles 的整批数据先
 * 预热，没覆盖到的 uid 通过 getProfilesByUids 批量补全，结果合并进同一个 Map。
 * 调用方只管 `resolveProfiles(uids)` —— 命中预热集与在途请求的 uid 都会被跳过，
 * 绝不对同一个 uid 重复发查询，因此可以放心地每次渲染都把整批 uid 传进来。
 *
 * 缓存活在调用组件（MainView）的生命周期内。MainView 以 openedUin 为 key，切号
 * 会整组件重挂、缓存随之清空，所以这里无需按账号手动清理。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../trpc/client';
import { reconcileResolvedRows } from '../lib/resolvedRows';

/** getProfilesByUids 的单次 uid 上限（与 IPC 层 account.getProfilesByUids 一致）。 */
const CHUNK = 200;

export interface ProfileResolver<T> {
  /** uid → profile（预热 + 按需补全合并后的只读视图）。 */
  profileByUid: Map<string, T>;
  /**
   * 确保给定 uid 的 profile 进入缓存。已在预热集 / 已补全 / 已在途的 uid 会被
   * 跳过，其余按 CHUNK 分块批量查询后回填。重复调用不会产生重复请求。
   */
  resolveProfiles: (uids: Iterable<string>) => void;
  refreshProfiles: (
    uids?: Iterable<string>,
    current?: () => boolean,
    read?: (uids: string[]) => Promise<readonly T[]>,
  ) => Promise<void>;
}

export function useProfileResolver<T extends { uid: string }>(
  primed: readonly T[] | undefined,
  fallback?: readonly T[],
): ProfileResolver<T> {
  // listProfiles 没覆盖到、按需补全回来的 profile，附带当时预热快照代次，防止旧值永久盖住新预热。
  const [resolved, setResolved] = useState<Record<string, { profile: T; primedSeq: number }>>({});
  const primedRef = useRef(primed);
  const primedSeqRef = useRef(0);
  if (primedRef.current !== primed) {
    primedRef.current = primed;
    primedSeqRef.current += 1;
  }
  const primedSeq = primedSeqRef.current;
  // 已发起过请求的 uid（含查无结果的），用于去重。用 ref 以便在同一轮
  // resolveProfiles 内即时生效，不必等 state 提交。
  const inFlightRef = useRef<Set<string>>(new Set());
  const versions = useRef(new Map<string, number>());
  // 多个面板可在同一批首屏渲染中请求资料。只放行一批，等待期间收集的 UID 合并进下一批。
  const pending = useRef(new Map<string, number>());
  const reading = useRef(false);
  useEffect(() => {
    const queue = pending.current;
    const attempted = inFlightRef.current;
    return () => {
      for (const uid of queue.keys()) attempted.delete(uid);
      queue.clear();
    };
  }, []);

  const primedMap = useMemo(() => {
    const map = new Map<string, T>();
    for (const profile of primed ?? []) map.set(profile.uid, profile);
    return map;
  }, [primed]);

  const profileByUid = useMemo(() => {
    // 持久快照只负责先显示；不阻止缺失项按需读回，也不覆盖新的本地资料。
    const map = new Map((fallback ?? []).map((profile) => [profile.uid, profile]));
    for (const [uid, profile] of primedMap) map.set(uid, profile);
    // 仅当补全/显式刷新不早于当前预热代次时覆盖预热值，否则让位给更晚刷新的 listProfiles。
    for (const entry of Object.values(resolved)) {
      if (entry.primedSeq >= primedSeq || !primedMap.has(entry.profile.uid)) {
        map.set(entry.profile.uid, entry.profile);
      }
    }
    return map;
  }, [primedMap, primedSeq, resolved, fallback]);

  const resolveProfiles = useCallback(
    (uids: Iterable<string>): void => {
      const inFlight = inFlightRef.current;
      const queue = pending.current;
      for (const uid of uids) {
        if (!uid || primedMap.has(uid) || inFlight.has(uid)) continue;
        inFlight.add(uid);
        queue.set(uid, versions.current.get(uid) ?? 0);
      }
      if (reading.current || !queue.size) return;
      reading.current = true;
      void (async () => {
        while (queue.size) {
          const captured = new Map<string, number>();
          for (const [uid, version] of queue) {
            queue.delete(uid);
            if (version !== (versions.current.get(uid) ?? 0)) continue;
            captured.set(uid, version);
            if (captured.size === CHUNK) break;
          }
          if (!captured.size) continue;
          const chunk = [...captured.keys()];
          const stampedSeq = primedSeqRef.current;
          try {
            const list = await client.account.getProfilesByUids.query({ uids: chunk });
            if (list.length > 0) {
              setResolved((prev) => {
                const rawPrev = Object.fromEntries(
                  Object.entries(prev).map(([uid, entry]) => [uid, entry.profile]),
                ) as Record<string, T>;
                const reconciled = reconcileResolvedRows(
                  rawPrev,
                  list as unknown as T[],
                  (profile) =>
                    captured.get(profile.uid) === (versions.current.get(profile.uid) ?? 0),
                );
                const next = { ...prev };
                let changed = false;
                for (const item of list as unknown as T[]) {
                  if (captured.get(item.uid) !== (versions.current.get(item.uid) ?? 0)) continue;
                  const profile = reconciled[item.uid] ?? item;
                  const existing = prev[item.uid];
                  if (existing?.profile !== profile || existing.primedSeq < stampedSeq) {
                    next[item.uid] = { profile, primedSeq: stampedSeq };
                    changed = true;
                  }
                }
                return changed ? next : prev;
              });
            }
          } catch (err) {
            console.error('[profiles] getProfilesByUids failed', err);
            // 失败的 uid 放回，允许后续重试。
            for (const uid of chunk) inFlight.delete(uid);
          }
        }
        reading.current = false;
      })();
    },
    [primedMap],
  );

  const refreshProfiles = useCallback(
    async (
      requested?: Iterable<string>,
      current?: () => boolean,
      read?: (uids: string[]) => Promise<readonly T[]>,
    ): Promise<void> => {
      const uids = [...new Set(requested ?? Object.keys(resolved))].filter(Boolean);
      const captured = new Map<string, number>();
      for (const uid of uids) {
        const version = (versions.current.get(uid) ?? 0) + 1;
        versions.current.set(uid, version);
        captured.set(uid, version);
      }
      for (let i = 0; i < uids.length; i += CHUNK) {
        if (current && !current()) return;
        const chunk = uids.slice(i, i + CHUNK);
        const stampedSeq = primedSeqRef.current;
        const list = read
          ? await read(chunk)
          : await client.account.getProfilesByUids.query({ uids: chunk });
        if (current && !current()) return;
        setResolved((previous) => {
          if (current && !current()) return previous;
          const rawPrev = Object.fromEntries(
            Object.entries(previous).map(([uid, entry]) => [uid, entry.profile]),
          ) as Record<string, T>;
          const reconciled = reconcileResolvedRows(
            rawPrev,
            list as unknown as T[],
            (profile) =>
              captured.has(profile.uid) &&
              captured.get(profile.uid) === versions.current.get(profile.uid),
          );
          const next = { ...previous };
          let changed = false;
          for (const item of list as unknown as T[]) {
            if (
              !captured.has(item.uid) ||
              captured.get(item.uid) !== versions.current.get(item.uid)
            )
              continue;
            const profile = reconciled[item.uid] ?? item;
            const existing = previous[item.uid];
            if (existing?.profile !== profile || existing.primedSeq < stampedSeq) {
              next[item.uid] = { profile, primedSeq: stampedSeq };
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      }
    },
    [resolved],
  );

  return { profileByUid, resolveProfiles, refreshProfiles };
}
