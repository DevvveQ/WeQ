import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useViewState } from '../state/view';
import { trpc } from '../trpc/client';
import { getCloneTasks, subscribeCloneTasks } from '../views/agentlab/cloneTaskStore';

/** 由主界面订阅完成态，切出克隆工作区后仍定向刷新完成的克隆体缓存。 */
export function useCloneTaskRefresh(): void {
  const accountId = useViewState((state) => state.openedUin);
  const utils = trpc.useUtils();
  const seenByAccount = useRef(new Map<string, Set<string>>());
  const doneTaskIds = useSyncExternalStore(subscribeCloneTasks, () =>
    JSON.stringify(
      getCloneTasks()
        .filter((task) => task.accountId === accountId && task.status === 'done')
        .map((task) => [task.personaId, task.revision]),
    ),
  );
  useEffect(() => {
    if (!accountId || doneTaskIds === '[]') return;
    const entries = JSON.parse(doneTaskIds) as Array<[string, number]>;
    let seen = seenByAccount.current.get(accountId);
    if (!seen) {
      seen = new Set<string>();
      seenByAccount.current.set(accountId, seen);
    }
    const newlyDone = new Set<string>();
    for (const [personaId, revision] of entries) {
      const key = `${personaId}:${revision}`;
      if (seen.has(key)) continue;
      seen.add(key);
      newlyDone.add(personaId);
    }
    if (!newlyDone.size) return;
    void utils.account.listAgentLabPersonas.invalidate();
    for (const personaId of newlyDone) {
      void utils.account.getAgentLabPersonaDetail.invalidate({ personaId });
      void utils.account.getAgentLabPersona.invalidate({ personaId });
    }
  }, [accountId, doneTaskIds, utils]);
}
