# native/ —— 预编译原生产物

本目录保存版本锚和本机下载的原生产物；二进制不入库：

| 路径 | 是否入库 | 从哪来 | 怎么更新 |
| --- | --- | --- | --- |
| `<platform>/<arch>/nt_helper.node` | **不入库** | 私仓 `DevvveQ/nt_helper`（Rust/napi-rs）构建后发布到公开仓 [`DevvveQ/nt_helper_release`](https://github.com/DevvveQ/nt_helper_release) | `pnpm native:fetch`（默认只取 native）/ release 流水线打包前自动取 |
| `<platform>/<arch>/weq-authorization-helper[.exe]` | **不入库** | 同一私有 native 仓构建，沿用 native release 清单分发 | 清单包含助手时由 `pnpm native:fetch` 获取；桌面 release 强制校验，Web 包排除 |
| `pinned.json` | 入库 | 已验证 native release 的版本锚 | 对同一明确 tag 验证后使用 `--write-pin` 更新 |
| `.installed.json` | **不入库** | fetch 脚本记录本机安装的 tag 与资产校验信息 | fetch 自动维护 |

## 宿主和组件的发布顺序

1. 先合入 NineBirdProtect，更新 nt_helper 的子模块提交。使用配套的 nt_helper_release 工作流生成密封组件、权限助手和同源装扮索引。构建机上的临时验收授权只用于本次验证。
2. 核对新发布清单与资产，使用 `node scripts/fetch-native.mjs --version <tag> --require-fresh --require-authorization --verify --write-pin` 更新固定版本。同步检查 `resources/dress/index-manifest.json` 的 `nativeCommit`。旧组件缺少 `hostAuthorization`，不能通过新版独立 Web 的发布验收。
3. 桌面版 macOS 沿用固定签名身份。Windows 和 Linux 在解包目录生成后对可执行文件与 `resources/app.asar` 联合签名，再从该目录生成安装包。独立 Web 在各目标平台安装冻结依赖，用打包专用的 Node 26 构建宿主并签名，随后用原支持的 Node 版本进行启动验收。签名步骤沿用 `WEQ_RELEASE_SIGNING_KEY`。轮换公钥时需同步更新 NineBirdProtect 的宿主验签公钥。
4. 本地按 `weq.dev.json` 的默认配置执行 `pnpm dev` 即可。配套源码会同时构建开发通道的助手。显式使用正式原生包开发时，受保护功能需要有效的设备开发授权。授权文件不随安装包分发。

发布候选可在 Release 工作流手动选择 `package_candidate` 和 `all_platforms`，先运行完整 CI 与 Windows 预检，再验证其余平台和独立 Web 解压包。预检使用临时用户目录启动桌面主程序，核对密封和授权，确认脚本进程无法调用受保护接口。手动运行不创建或上传客户端 Release。

## 布局约定（加载器与 nt_helper 内部都按这个找文件）

```
native/<platform>/<arch>/           platform ∈ {win32, linux, darwin}
  nt_helper.node                    ← 不入库
  weq-authorization-helper[.exe]
                                    ← 不入库；清单包含时获取
```

NineBird 注入链与 `packages/ninebird` 已移除，不再构建或同步 `ninebird/` 目录；
账号登录取密钥使用现有纯协议路径，在线实例能力另走 attach。长期授权助手的管理、
开发通道与发布边界见[长期授权集成](../docs/develop/long-term-authorization.md)。

`nt_helper.node` 保留从自己所在目录往上找 `../../../resources/dress/<bubble|widget|font>.dat` 的旧布局，
也支持 `NT_HELPER_DRESS_DIR` 覆盖（见 nt_helper 的 `src/dress/mod.rs`）。当前应用由共享装扮服务管理按需下载的索引，
查询时指向宿主缓存；本地源码开发仍使用构建生成的配套资源。

## 为什么仍须匹配 native 密钥来源

装扮资源 `.dat` 是用 AES 加密的，密钥由构建 commit 派生（`DRESS_KEY_SEED`）并**烘焙进
`.node`**。跨版本混用 → 装扮离线查询直接返回 `null`（退化到在线协议兜底，离线环境就没了）。
现阶段仍必须匹配密钥来源，但不再默认一起下载或打包。
应用以内置 `resources/dress/index-manifest.json` 为基础，通过增强包统一检查和更新，从独立资源仓的明确 Release 获取索引；
最低 WeQ 版本与 `nativeCommit` 均需匹配。新管理入口还要求 native 支持异步校验、重载和缓存清除；正式发布前的原生接口检查会拒绝旧模块。`pnpm native:fetch --with-dress` 可显式取旧配套资源。
`native/.installed.json` 记录安装文件，默认 `native:check` 不检查已改为可选的旧索引。

## 版本锚（`native/pinned.json`）

`pnpm native:fetch` 默认取的是 `native/pinned.json` 里锚定的 tag，不是 latest —— WeQ 的代码
是照着某一份 native 构建写的，一直跟 latest 漂会在"代码已经用到新字段、而本地那份还是旧
的"时候静默降级。升级锚点先确定明确 tag，对该 tag 使用
`pnpm native:fetch --version <tag> --require-fresh --require-authorization --verify` 验证；
确认后对同一 tag 追加 `--write-pin` 并提交锚文件，不提交二进制。细节见
[`docs/develop/native-artifacts.md`](../docs/develop/native-artifacts.md)。

## 有效期

CI 构建的 `.node` 带 `BUILD_TIMESTAMP`，**超出有效期后失效**（`getInitStatus()` 返回 `-1`）。
有效期长度只在 nt_helper 的 Rust 里定义一处，二进制通过 `getBuildInfo()` 自报
`buildTime` / `expireTime`；`pnpm native:fetch` 会把这两个时间写进 `pinned.json`。
本地 `cargo`/`napi` 自己编的构建不带时间戳、不校验有效期，但那份的装扮资源也只有本机构建
产物能用。反复执行默认 fetch 仍会获取同一锚定 tag，不会延长有效期；
锚点过期或临近过期时，需要验证更新的构建并显式升级锚点。

细节见 [`docs/develop/native-artifacts.md`](../docs/develop/native-artifacts.md)。

## SSO 历史响应

历史拉取已统一为单次最多 30 个 seq 的 SSO 小窗，不再提供 SDK 或独立的 `sso500` 聚合通道。
较大的 SSO 响应可能压缩；上游已将支持解压的构建纳入 `native/pinned.json`。统一路径不依赖
额外实验能力导出，不把缺少该导出误当作不能收发 SSO。
源码更新不代表本机组件已替换；升级 native 后须完整重启 WeQ，并确认固定索引清单与其密钥来源一致。
三类索引由应用按需获取，不再要求手动成对下载，也不随安装包携带。
任务兼容、缓存和验收边界见 [缺失消息](../docs/guide/chat-view.md#5-缺失消息)。
