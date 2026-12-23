import { isRemoteClient } from './remoteClient';

const endpoint = '/_weq-remote-local/direct';
type DirectSource = {
  url: string;
  name: string;
  kind: 'image' | 'video' | 'file' | 'flash' | 'voice';
  size?: number;
};

function isBatch2DirectUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (host === 'grouptalk.c2c.qq.com') return true;
    if (host === 'c2cpicdw.qpic.cn' && u.pathname.startsWith('/offpic_new/')) return true;
    return (
      host === 'imgcache.qq.com' ||
      host === 'p.qpic.cn' ||
      host.endsWith('.qpic.cn') ||
      host === 'photo.store.qq.com' ||
      host.endsWith('.photo.store.qq.com') ||
      host.endsWith('.photo.qq.com') ||
      host.endsWith('.video.qq.com') ||
      host.endsWith('.gtimg.com') ||
      host.endsWith('.qzone.qq.com') ||
      host.endsWith('.myqcloud.com')
    );
  } catch {
    return false;
  }
}

export function remoteDirectMinVersion(source: { kind: string; url?: string }): 1 | 2 {
  if (source.kind !== 'url' || !source.url) return 1;
  try {
    const u = new URL(source.url, 'http://127.0.0.1');
    if (u.pathname === '/_media/flashpic' || u.pathname === '/_media/album') return 2;
    if (u.pathname === '/_media/ptt' && u.searchParams.get('format') === 'raw') return 2;
    if (
      u.protocol === 'weq-media:' &&
      (u.hostname === 'flashpic' ||
        u.hostname === 'album' ||
        (u.hostname === 'ptt' && u.searchParams.get('format') === 'raw'))
    )
      return 2;
  } catch {
    return 1;
  }
  return 1;
}

// Probe the local gateway before asking the desktop for a temporary URL. Never send it to an older proxy.
export async function tryRemoteDirect(
  resolve: () => Promise<DirectSource | null>,
  signal: AbortSignal,
  minVersion: 1 | 2 = 1,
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
    const version = Number(capability.headers.get('X-WeQ-Direct-Version') || '1') || 1;
    if (version < minVersion) return false;
    signal.throwIfAborted();
    source = await resolve();
    signal.throwIfAborted();
    if (!source) return false;
    // chat-file 需换链后才知道是否命中第二批的私聊 HTTPS 节点，旧网关不收该地址。
    if (version < 2 && (source.kind === 'voice' || isBatch2DirectUrl(source.url))) return false;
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
