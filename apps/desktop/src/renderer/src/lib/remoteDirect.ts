import { isRemoteClient } from './remoteClient';

const endpoint = '/_weq-remote-local/direct';
type DirectSource = {
  url: string;
  name: string;
  kind: 'image' | 'video' | 'file' | 'flash';
  size?: number;
};

// Probe the local gateway before asking the desktop for a temporary URL. Never send it to an older proxy.
export async function tryRemoteDirect(
  resolve: () => Promise<DirectSource | null>,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isRemoteClient() || location.hostname !== '127.0.0.1') return false;
  let file: { id: string; name: string };
  let source: DirectSource | null;
  try {
    const capability = await fetch(endpoint, {
      method: 'HEAD',
      signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (capability.status !== 204 || capability.headers.get('X-WeQ-Direct') !== '1') return false;
    signal.throwIfAborted();
    source = await resolve();
    signal.throwIfAborted();
    if (!source) return false;
    const result = await fetch(endpoint, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(source),
    });
    if (!result.ok) return false;
    file = await result.json();
    if (
      typeof file.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(file.id) ||
      typeof file.name !== 'string'
    )
      return false;
  } catch {
    signal.throwIfAborted();
    return false;
  }
  signal.throwIfAborted();
  const android = (
    window as Window & { weqRemoteLinks?: { saveDirectFile?: (id: string, name: string) => void } }
  ).weqRemoteLinks;
  if (android?.saveDirectFile) {
    android.saveDirectFile(file.id, file.name);
    return true;
  }
  const link = document.createElement('a');
  link.href = `${endpoint}/${file.id}`;
  link.download = file.name;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
  return true;
}
