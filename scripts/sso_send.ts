/**
 * 通用 SSO 发包脚本：借同机在线 QQ 的凭据，直发一包**自己指定**的 SSO / OIDB 请求，
 * 把服务端回包按 hex 打出来。一条链路全部复用现有模块，不重写任何底层能力：
 *
 *   1. 探测 pid / 第一个登录的 uin —— `login.db` 解出账号表（uin + uid + 昵称），
 *      再用每个账号 `nt_msg.db` 的写锁反查 pid（`platform.resolveQqPid`），
 *      取第一个真正在线的账号。
 *   2. 扫描内存拿发包凭据 —— `scanSessionMaterial(pid)` 读出该会话的 a2 / d2 / d2key。
 *   3. 扫描需要的数据 —— 设备 guid（`readDeviceGuid`，离线读 QQ 数据根，不要权限）、
 *      `subAppId`（`resolveSubAppId`，扫运行中 QQ 的 `major.node`）。
 *   4. 按平台取配置 —— win32 / darwin / linux 各自的 `create*Platform`（数据根、
 *      `wrapper.node` / `major.node`、账号目录派生规则）。
 *   5. 登记 SSO 会话 —— `registerSsoSession`（native 的 `setSsoSession`，只存不连）。
 *   6. 发包 —— OIDB 走 `sendOidbPacket`，trpc 原始命令走 `sendPacket`；
 *      回包是解出来的内层 body，这里按 hex 原样打印。
 *
 * 用法：
 *   # OIDB：命令字 + 内层 body
 *   pnpm tsx scripts/sso_send.ts --cmd 0x9067_202 --body 0a 02 12 00
 *   # 抓包整帧直接贴进来（脚本自己剥 4 字节长度前缀 + OIDB 信封）
 *   pnpm tsx scripts/sso_send.ts --cmd OidbSvc.0xe07_0 --body "00 00 00 F8 08 87 1C ..."
 *   # 加签名 / 走 UIN-form / 指定账号 / 只看不发
 *   pnpm tsx scripts/sso_send.ts --cmd 0x9082_1 --body-file body.hex --sign --is-uid
 *   pnpm tsx scripts/sso_send.ts --cmd OidbSvc.0xe07_0 --body-file body.hex --dry-run
 *   pnpm tsx scripts/sso_send.ts --list
 *   # trpc 原始命令（不套 OIDB 信封）
 *   pnpm tsx scripts/sso_send.ts --cmd QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.GetMediaList --body 0a 02 12 00
 *
 * 权限：读别的进程内存 = ptrace attach。Linux 要 root（或 `ptrace_scope=0` /
 * `CAP_SYS_PTRACE`），macOS 要 root 且 SIP 关掉，Windows 要管理员。被内核拒绝时脚本会
 * 打出怎么放行 / 怎么提权重跑。
 */

import { readFileSync } from 'node:fs';
import { loadNative } from '../packages/native/src';
import { sendOidb, sendPacket } from '../vendor/weqbot/packages/protocol/src/transport';
import type { Platform } from '../packages/platform/src';
import {
  createDarwinPlatform,
  createLinuxPlatform,
  createWin32Platform,
} from '../packages/platform/src';
import {
  registerSsoSession,
  resolveDeviceGuid,
  resolveSubAppId,
} from '../packages/service/src/account/sso_session';
import { readLoginAccounts } from '../packages/service/src/bootstrap/login_db';
import {
  decodeDebugPacketBody,
  describeDebugPacketCommand,
  parseDebugPacketCommand,
  planDebugPacketBody,
  type DebugPacketBodyPlan,
  type ParsedDebugPacketCommand,
} from '../packages/service/src/common/debug_packet';
import { ensureAttached } from '../packages/testkit/src/attach';

const LABEL = 'sso-send';

function log(message: string): void {
  console.log(`[${LABEL}] ${message}`);
}

function warn(message: string): void {
  console.warn(`[${LABEL}] ⚠ ${message}`);
}

function fail(message: string): never {
  console.error(`[${LABEL}] 失败: ${message}`);
  process.exit(1);
}

// ─────────────────────────── 命令行 ───────────────────────────

const argv = process.argv.slice(2);
const has = (flag: string): boolean => argv.includes(flag);
const opt = (name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

const HELP = `${LABEL} —— 借同机在线 QQ 的凭据发一包自己指定的 SSO / OIDB 请求，打印回包 hex。

用法:
  pnpm tsx scripts/sso_send.ts --cmd <命令字> [--body <hex> | --body-file <路径>] [选项]

选项:
  --cmd <字>      必填。OIDB 支持 0xe07_0 / OidbSvc.0xe07_0 / OidbSvcTrpcTcp.0xe07_0
                  / 9067_202（缺 0x 前缀也认）；其它一律当 trpc 原始命令字符串。
  --body <hex>    SSO body 的 hex；空格 / 换行 / 逗号 / 冒号随便夹，不加引号也行
                  （会把 --body 之后到下一个 --参数 之间的片段拼起来）。
                  --body - 从标准输入读；--body-file <路径> 从文件读。缺省空 body。
  --sign          带上 SecToken/SecExtra/SecSign（默认【不签名】）。
  --no-token      签名时**不写** SecToken（tag 2），只带 SecSign + SecExtra。
                  用于排查「服务端鉴权通过（result=0）但拒收消息」一类问题。
  --no-extra      签名时**不写** SecExtra（tag 3）。与 --no-token 一起用就是
                  「只发 SecSign」，即 v2.3.6 之前的帧形态。
  --no-version    不写 SSO 头的客户端版本字段（真机抓包里是空串）。
  --seq <n>       把 SSO sequence 起点钉成 n（诊断：服务端可能按会话绑定 seq 段）。
  --token <s>     覆盖 SecToken 为该字符串（诊断：验证服务端是否校验 sign(token)）。
  --is-uid        按 UIN-form 变体发包（sendOidbPacket 的 isUid=true，信封 reserved=1）。
  --uin <uin>     指定账号（缺省 = login.db 里第一个在线的）。
  --list          只列出 login.db 账号与在线状态，不发包。
  --dry-run       只解析命令字 / body 并打印，不碰进程、不发包。
  --help          看这段。

抓包整帧可以直接贴：脚本会自动剥掉开头的 4 字节长度前缀，以及外层 OIDB 信封
（命令 / 子命令 / reserved 对不上会警告），只把内层 body 交给 native —— native
自己会组信封，贴整帧不会双重包装。`;

if (argv.length === 0 || has('--help') || has('-h')) {
  console.log(HELP);
  process.exit(0);
}

// ─────────────────────────── 命令字与 body ───────────────────────────

/** `--body` 后面直到下一个 `--参数` 的所有片段（不加引号也能贴）。 */
function bodyTokens(): string[] | undefined {
  const start = argv.lastIndexOf('--body');
  if (start < 0) return undefined;
  const tokens: string[] = [];
  for (let i = start + 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) break;
    tokens.push(token);
  }
  return tokens;
}

function readBody(): Uint8Array {
  const file = opt('--body-file');
  if (file !== undefined) return decodeDebugPacketBody(readFileSync(file, 'utf8'), 'hex');
  const tokens = bodyTokens();
  if (tokens === undefined) return new Uint8Array(0);
  const joined = tokens.join('');
  if (joined === '-') return decodeDebugPacketBody(readFileSync(0, 'utf8'), 'hex');
  return decodeDebugPacketBody(joined, 'hex');
}

// ─────────────────────────── 目标账号 / 平台 ───────────────────────────

/** OIDB 里平台配置的落点：win32 / darwin / linux 各自一套路径规则。 */
function createPlatform(
  native: ReturnType<typeof loadNative>,
  getUidForUin: (uin: string) => string | null,
): Platform {
  if (process.platform === 'linux') return createLinuxPlatform(native, () => null, getUidForUin);
  if (process.platform === 'darwin') return createDarwinPlatform(native, () => null, getUidForUin);
  // win32 的账号目录直接用 uin，不需要 uid；第三个参数是 tencent:// 协议处理程序路径。
  return createWin32Platform(
    native,
    () => null,
    () => null,
  );
}

interface OnlineTarget {
  uin: string;
  uid: string;
  pid: number;
  nick?: string;
}

/**
 * 探测 pid + 第一个登录的 uin：`login.db` 给账号表（uin / uid / 昵称），
 * 每个账号再按 `nt_msg.db` 的写锁反查 pid，返回第一个真正在线的。
 *
 * linux / macOS 的账号目录 = `nt_qq_<md5(md5(uid) + "nt_kernel")>`，而 `Platform` 接口按 uin
 * 取路径 —— 所以 `uidByUin` 必须在查 pid 之前先填好（它就是 platform 的 uid 解析器）。
 */
async function pickTarget(
  platform: Platform,
  uidByUin: Map<string, string>,
  wantedUin?: string,
  allowNone = false,
): Promise<OnlineTarget | null> {
  const accounts = await readLoginAccounts(platform);
  if (accounts.length === 0) {
    fail('login.db 里读不出任何账号：确认 QQ 登录过、数据目录没被改过（可先用 --list 看）');
  }
  for (const account of accounts) uidByUin.set(account.uin, account.uid);

  const online: OnlineTarget[] = [];
  log(`login.db 账号 ${accounts.length} 个：`);
  for (const account of accounts) {
    const pid = platform.resolveQqPid(account.uin);
    log(
      `  ${account.uin}${account.userName ? `（${account.userName}）` : ''} ` +
        `uid=${account.uid || '<空>'} → ${pid === null ? '未登录' : `pid=${pid}`}`,
    );
    if (pid === null) continue;
    online.push({
      uin: account.uin,
      uid: account.uid,
      pid,
      ...(account.userName ? { nick: account.userName } : {}),
    });
  }

  const target = wantedUin ? online.find((item) => item.uin === wantedUin) : online[0];
  if (!target) {
    if (allowNone) return null;
    fail(
      wantedUin
        ? `--uin ${wantedUin} 当前不在线（别只看 login.db，要点是 nt_msg.db 被 QQ 持有）`
        : 'login.db 里的账号当前都没登录：先把 QQ 打开并登录',
    );
  }
  if (!target.uid)
    fail(`账号 ${target.uin} 的 uid 是空的（login.db 没解出 uid），没法登记 SSO 会话`);
  return target;
}

// ─────────────────────────── main ───────────────────────────

async function main(): Promise<void> {
  const cmdText = opt('--cmd');
  const list = has('--list');
  if (!cmdText && !list) fail('缺少 --cmd（命令字）。用 --help 看用法。');
  const cmd: ParsedDebugPacketCommand | null = cmdText ? parseDebugPacketCommand(cmdText) : null;
  if (cmd) {
    for (const warning of cmd.warnings) warn(warning);
  }
  // 缺省按中央签名表（`sign-policy.ts`）走；`--sign` / `--no-sign` 强制覆盖，
  // 用于验证「服务端到底强不强制签名」这类问题。
  const forceSign = has('--sign');
  const forceNoSign = has('--no-sign');
  if (forceSign && forceNoSign) fail('--sign 和 --no-sign 不能同时给');
  const signOverride = forceSign
    ? { needSign: true }
    : forceNoSign
      ? { needSign: false }
      : undefined;
  const noToken = has('--no-token');
  const noExtra = has('--no-extra');
  const noVersion = has('--no-version');
  const isUid = has('--is-uid');

  let plan: DebugPacketBodyPlan | null = null;
  if (cmd) {
    log(`平台 ${process.platform}/${process.arch}`);
    log(`命令字 ${describeDebugPacketCommand(cmd)}`);
    const signText = forceSign
      ? '强制开（--sign）'
      : forceNoSign
        ? '强制关（--no-sign）'
        : '按签名表';
    log(
      `签名 ${signText}；` +
        `SecToken ${noToken ? '不传（--no-token）' : '照常'}；` +
        `SecExtra ${noExtra ? '不传（--no-extra）' : '照常'}；isUid=${isUid}`,
    );
    plan = planDebugPacketBody(readBody(), cmd, { isUid });
    for (const note of plan.notes) log(`body: ${note}`);
    for (const warning of plan.warnings) warn(warning);
    log(`交给 native 的内层 body（${plan.body.length} 字节）:`);
    console.log(Buffer.from(plan.body).toString('hex'));
  } else {
    log(`平台 ${process.platform}/${process.arch}`);
  }

  if (has('--dry-run') && plan) {
    log('--dry-run：解析完就停，没碰进程、也没发包');
    return;
  }

  const native = loadNative();
  const nt = native.ntHelper;
  // 账号表读出来之前还不知道 uid，所以 uid 解析器是个先空后填的 map。
  const uidByUin = new Map<string, string>();
  const platform = createPlatform(native, (uin) => uidByUin.get(uin) ?? null);
  const target = await pickTarget(platform, uidByUin, opt('--uin'), list);
  if (list) {
    log(target ? '--list：只列账号，不发包' : '--list：没有在线账号，到此为止');
    return;
  }
  if (!target || !cmd || !plan) fail('内部错误：命令字 / body / 目标账号缺一，没法发包');
  log(`目标账号：uin=${target.uin} uid=${target.uid} pid=${target.pid}`);

  // ② 扫描内存，取本场会话的发包凭据（a2 / d2 / d2key）。
  const material = await ensureAttached(nt, target.pid, target.uin, { label: LABEL });
  // `--no-token`：从物料里抹掉 SecToken。native 的 `secure_info()` 拿不到它时会回退
  // 到签名函数的产出（WeQ 进程里恒为空），prost 编码空 bytes 直接跳过 —— 于是帧里
  // 没有 SecToken(tag 2)，只剩 SecSign(1) + SecExtra(3)。
  if (noToken && material.secToken) {
    log(`--no-token：丢掉扫到的 SecToken（${material.secToken.length} 字符）`);
    delete (material as { secToken?: string }).secToken;
  }
  // `--token`：覆盖 SecToken。用来验证「服务端校验的是 sign(token) 而不是 token 本身」
  // —— 随机 token 应当失败，换成内存里那份真值则成功。
  const tokenOverride = opt('--token');
  if (tokenOverride !== undefined) {
    (material as { secToken?: string }).secToken = tokenOverride;
    log(`--token：SecToken 覆盖为 ${JSON.stringify(tokenOverride)}`);
  }

  // ③ 扫描需要的数据：设备 guid（离线）+ 当前 QQ 构建的 appid（subAppId）。
  const guid = resolveDeviceGuid(nt, platform);
  if (!guid) fail('读不到设备 guid（QQ 数据根不可用），没法登记 SSO 会话');
  const subAppId = resolveSubAppId(nt, platform, target.pid);
  log(`设备 guid=${guid}   subAppId=${subAppId}`);
  log(`wrapper.node = ${platform.qqWrapperNodePath(target.pid) ?? '<没有找到；--sign 会失败>'}`);
  log(`major.node  = ${platform.qqMajorNodePath(target.pid) ?? '<没有找到>'}`);

  // ④ 登记 SSO 会话（只登记，不建连；TCP 等第一包才连）。
  const registered = await registerSsoSession(
    nt,
    platform,
    target.pid,
    // `--no-extra`：qua 传空串。native 的 `with_qua` 会把空串当「没给」，
    // `secure_info` 于是回退到签名函数的产出（本进程里恒为空）→ 帧里没有 SecExtra。
    {
      uin: target.uin,
      uid: target.uid,
      guid,
      subAppId,
      ...(noExtra ? { qua: '' } : {}),
      // `--no-version`：真机抓包里 SSO 头的版本字段是空串，不是 `3.2.34-53644`。
      ...(noVersion ? { clientVersion: '' } : {}),
    },
    material,
  );
  if (!registered) fail('会话物料不齐（缺 a2 / d2 / d2key），没登记上 SSO 会话');
  log('SSO 会话已登记');

  // ④.5 诊断：把 sequence 起点钉成指定值。
  const seqArg = opt('--seq');
  if (seqArg !== undefined) {
    const value = Number(seqArg);
    if (!Number.isInteger(value) || value < 0) fail(`--seq 需要非负整数，收到 ${seqArg}`);
    const applied = (nt as { setPacketSequence?: (v: number) => number }).setPacketSequence;
    if (typeof applied !== 'function') fail('当前 native 没有 setPacketSequence，先重新构建');
    applied(value);
    log(`sequence 起点已钉成 ${value}`);
  }

  // ⑤ 发包。
  const startedAt = Date.now();
  const reply =
    cmd.kind === 'oidb'
      ? await sendOidb(
          nt,
          target.pid,
          {
            command: cmd.command,
            subCommand: cmd.subCommand,
            body: plan.body,
            isUid,
          },
          signOverride,
        )
      : await sendPacket(nt, target.pid, cmd.cmd, plan.body, signOverride);
  const elapsed = Date.now() - startedAt;

  log(`已发包（${elapsed}ms），回包 ${reply.length} 字节`);
  if (reply.length === 0) warn('回包是空的：服务端多半静默拒绝了（命令 / 身份 / 参数不认）');
  log('回包 hex:');
  console.log(Buffer.from(reply).toString('hex'));
}

main().catch((error: unknown) => {
  console.error(`[${LABEL}] 失败:`, error instanceof Error ? error.message : error);
  process.exit(1);
});
