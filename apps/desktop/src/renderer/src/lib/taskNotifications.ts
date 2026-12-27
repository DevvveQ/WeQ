import { useWorkspaceMenu } from '../state/workspaceMenu';
import { accountBinding } from './clientPreferences';

type StartListener = (scope: string, id: string) => void;
const listeners = new Set<StartListener>();

export function subscribeTaskStarts(listener: StartListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const recentStarts = new Map<string, number>();
const START_LIMIT = 128;
const START_TTL = 60_000;

/** 受理与首份任务快照可能交错，完成提醒仍取自真实结果。 */
export function rememberTaskCreated(id: string) {
  const binding = accountBinding();
  const scope = binding
    ? JSON.stringify([binding.expectedAccountUin, binding.expectedAccountConfigId])
    : useWorkspaceMenu.getState().taskScope;
  if (!scope) return;
  const taskId = `export:${id}`;
  recentStarts.set(JSON.stringify([scope, taskId]), Date.now());
  if (recentStarts.size > START_LIMIT) recentStarts.delete(recentStarts.keys().next().value!);
  for (const listener of listeners) listener(scope, taskId);
}

export function takeTaskStarts(scope: string, ids: readonly string[]) {
  const started = new Set<string>();
  const now = Date.now();
  for (const id of ids) {
    const key = JSON.stringify([scope, id]);
    const at = recentStarts.get(key);
    if (at === undefined) continue;
    recentStarts.delete(key);
    if (now - at < START_TTL) started.add(id);
  }
  return started;
}
