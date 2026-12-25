import { z } from 'zod/v3';

export const remoteConnectionMode = z.enum(['lan', 'existing', 'tailscale']);
export type RemoteConnectionMode = z.infer<typeof remoteConnectionMode>;

export const DEFAULT_REMOTE_LAN_PORT = 7691;
export const remoteLanPortSchema = z.number().int().min(1).max(65535);

export const tailscaleProxyMode = z.enum(['system', 'off', 'custom']);
export type TailscaleProxyMode = z.infer<typeof tailscaleProxyMode>;

export const tailscaleDerpRegion = z.object({
  id: z.number().int().min(1).max(65535),
  code: z.string().min(1).max(32),
  name: z.string().min(1).max(128),
});
export type TailscaleDerpRegion = z.infer<typeof tailscaleDerpRegion>;

export function normalizeTailscaleProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed))
    throw new Error('代理地址无效，请填写 http://主机:端口 或 https://主机:端口。');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('代理地址无效，请填写 http://主机:端口 或 https://主机:端口。');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  )
    throw new Error('代理地址无效，请填写 http://主机:端口 或 https://主机:端口。');
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('代理端口必须在 1 到 65535 之间。');
  }
  parsed.pathname = '';
  return parsed.toString().replace(/\/$/, '');
}

export const remoteTailscaleOptionsInput = z
  .object({
    proxyMode: tailscaleProxyMode.optional(),
    proxyUrl: z.string().max(512).nullable().optional(),
    preferredDerp: z.number().int().min(0).max(65535).optional(),
  })
  .strict();
export type RemoteTailscaleOptionsInput = z.infer<typeof remoteTailscaleOptionsInput>;

/** 将 Chromium resolveProxy 返回的 PAC 串转换为 Go httpproxy 可用的 HTTP/HTTPS 代理地址。 */
export function parseChromiumProxyResult(raw: string): string | undefined {
  for (const part of raw.split(';')) {
    if (/^\s*DIRECT\s*$/i.test(part)) return undefined;
    const match = /^\s*(PROXY|HTTPS)\s+([^\s]+)\s*$/i.exec(part);
    if (!match) continue;
    const scheme = match[1]!.toUpperCase() === 'HTTPS' ? 'https' : 'http';
    try {
      return normalizeTailscaleProxyUrl(`${scheme}://${match[2]!}`);
    } catch {
      /* 跳过不兼容或无效的系统代理项。 */
    }
  }
  return undefined;
}

export interface RemotePairingAttempt {
  id: string;
  state: 'waiting' | 'pending' | 'approved' | 'denied' | 'expired';
}

export const remoteAccountAccessDecisionInput = z.object({
  id: z.string().uuid(),
  approve: z.boolean(),
});

export const remotePairingDecisionInput = remoteAccountAccessDecisionInput.extend({
  configIds: z.array(z.string()).max(256).optional(),
});

export function remoteDirectAddresses(
  addresses: readonly string[],
  mode: 'lan' | 'existing',
): string[] {
  return [...new Set(addresses)].filter((address) => {
    try {
      const url = new URL(address);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      )
        return false;
      const parts = url.hostname.split('.');
      if (parts.length !== 4 || !parts.every((part) => /^\d+$/.test(part) && Number(part) <= 255))
        return false;
      const a = Number(parts[0]);
      const b = Number(parts[1]);
      return mode === 'existing'
        ? a === 100 && b >= 64 && b <= 127
        : a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    } catch {
      return false;
    }
  });
}

// Key 的一次性、标签和有效期由 Tailscale 控制面决定，客户端只能检查格式。
export const remoteAuthKeySchema = z
  .string()
  .regex(/^tskey-auth-[A-Za-z0-9_-]{20,200}$/, '请输入有效的 Tailscale Auth Key。')
  .refine((value) => !/\s/.test(value), '入网密钥不能包含空白字符。');

export const remoteInviteInput = z
  .union([
    z
      .object({
        mode: z.literal('tailscale').optional(),
        authKey: remoteAuthKeySchema,
        singleUseConfirmed: z.literal(true).optional(),
      })
      .strict(),
    z.object({ endpoint: z.string().url() }).strict(),
    z.object({ mode: z.enum(['lan', 'existing']) }).strict(),
  ])
  .optional();

export type RemoteInviteInput = z.infer<typeof remoteInviteInput>;
