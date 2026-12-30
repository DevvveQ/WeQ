# 贡献指南

## 目录

- [开发环境](#开发环境)
- [提交前检查](#提交前检查)
- [分支规范](#分支规范)
- [Commit 规范](#commit-规范)
- [更新日志](#更新日志)
- [界面实现](#界面实现)
- [文档维护](#文档维护)
- [QQ 发送端构建表](#qq-发送端构建表)
- [提交 Pull Request](#提交-pull-request)
- [提交 Issue](#提交-issue)

## 开发环境

- **Node.js 和 pnpm** 使用 [`package.json`](./package.json) 的 `engines` 与 `packageManager` 声明。依赖和锁文件通过 pnpm 管理。
- **Git 子模块**：`docs` 与 `vendor/weqbot` 是子模块，克隆时带 `--recurse-submodules`，或事后执行 `git submodule update --init --recursive`。`vendor/weqbot` 的 `protocol`、`control` 等包属于 pnpm workspace，未检出时 `pnpm install` 会因找不到工作区包而失败。
- **Go**：用于首次或源码更新时构建远程网络辅助程序，版本要求见 `tools/remote-network/go.mod`。本地 native 源码模式另外需要其平台对应的 Rust/Cargo 和系统编译工具链。
- **macOS Command Line Tools**：桌面构建使用 `xcrun clang` 和 Node.js 安装自带的头文件编译触控板重按接入。

```bash
git clone --recurse-submodules https://github.com/DevvveQ/WeQ
pnpm hooks:install      # 推荐：启用本地 pre-commit/pre-push 快检与子模块防漏推
pnpm dev                # 自动补依赖、准备 native 与构建，然后启动桌面开发
pnpm dev --prepare-only # 只准备开发环境，不启动应用
```

更多背景见[开发者入口](./docs/develop/index.md)与[原理文档](./docs/develop/principles/index.md)。使用 AI 编码 Agent 协助排查或贡献时，也可直接参考 [AGENT_GUIDE.md](./AGENT_GUIDE.md)。

`weq.dev.json` 当前默认使用 `local` 模式指向同级 `../nt_helper`（供拥有原生源码的维护者编译）；如需覆盖，可在不入库的 `weq.dev.local.json` 中调整。外部贡献者没有私有 `nt_helper` 源码时无需启动 `pnpm dev`，直接 `pnpm install` 后运行离线单测与 `pnpm ci:fast` 即可覆盖导出、分析、性能及大部分业务与渲染改动。配置、缓存、镜像与失败处理见[一行命令开发启动](./docs/develop/dev-startup.md)。用 `pnpm dev --fresh` 创建临时开发环境时，首次启用 QQ 代理若默认端口已被占用，WeQ 会使用空闲端口并在「连接本机 QQ」显示实际地址，手动指定的端口不会被自动替换。

## 提交前检查

日常改动按[最小充分验证](./docs/develop/testing.md#日常开发选择最小充分验证)选择检查，推荐在提交或推送前运行 `pnpm ci:fast`，按 Diff 自动执行 Biome、子模块与生成文档校验、装扮清单检查，以及受影响包的类型检查与增量单测（支持 `--fix` 自动修复格式、`--list` 预览计划），并在 PR 中简述实际验证范围与结果。CI 执行全量门禁。Windows 本地失败时先查清是否为路径、换行、大小写或原生模块差异。

高频联动防呆速查：

| 改动内容 | 必跑联动命令 / 注意事项 |
| --- | --- |
| 设置注册表、功能目录或 MCP 工具 | 运行 `pnpm docs:sync` 同步参考页，先提交并推送 `docs` 子模块，再更新主仓指针 |
| `docs` 或 `vendor/weqbot` 子模块指针 | 先推送子模块到远端再推送主仓；用 `pnpm submodules:check` 核对 |
| React 组件（`.tsx`） | 避免在组件文件混导非组件工具/常量，防止 HMR 告警触发 `--error-on-warnings` |
| `native/pinned.json` / 装扮清单 | 确保 `resources/dress/index-manifest.json` 的 `nativeCommit` 与版本锚一致 |

发版前或需要全量复核时运行 `pnpm ci:local`，一次汇总当前工作树的 lint、格式与生成文档检查，以及类型检查和测试结果。开发启动、集成、编排及打包脚本与线上 CI 共用测试入口。线上另有干净检出和跨平台验证。

- `--fix` 先做全仓格式化和自动修复，适用于全量整理。日常只格式化本任务文件。
- `--full` 增加 Web 打包冒烟，`--fail-fast` 首次失败即停，`--list` 只列步骤。

核对待提交和待推送的内容时用对应 Git 基准。推送前先 `git fetch`；`@{upstream}` 是当前分支跟踪的远端分支，例如 `dev` 跟踪 `origin/dev`。

```bash
git diff --cached                       # 待提交内容
git log --oneline '@{upstream}..HEAD'  # 待推送提交
git diff '@{upstream}...HEAD'           # 待推送改动，相对于共同祖先
node scripts/check-docs-submodule.mjs --staged  # 校验暂存的文档指针与配置
node scripts/check-docs-submodule.mjs HEAD      # 校验要推送的提交，可传入具体 SHA
pnpm submodules:check                           # 校验全部子模块（docs + vendor/weqbot）远端可达
pnpm ci:fast                                    # 按 Diff 自动路由的快速本地门禁
```

`test:changed` 使用当前工作树。即使为 Vitest 传入 `--changed=origin/dev`，也会同时使用暂存和未暂存改动。需要验证具体提交时，以该 SHA 的线上 CI 结果为准。

需要单独跑某一步时，等价命令是：

```bash
pnpm lint         # Biome 代码规范检查
pnpm format:check # Biome 格式检查
pnpm typecheck    # 类型检查
pnpm check        # Biome lint 和格式检查
pnpm --filter @weq/web build
```

[测试约定](./docs/develop/testing.md#单测-test)列出了定向与全量测试命令，并说明分片复现和类型检查。

> 桌面端打包（`electron-vite build` + `electron-builder`）不在 PR 门禁里，
> 由 release 流水线负责。改动打包链路时本地用
> `pnpm --filter @weq/desktop build:unpack` 单独验一遍即可。

## 分支规范

以下步骤用于准备公开 PR。

- **所有 PR 必须以 `dev` 分支为基础分支（base branch）提交，这是硬性要求。**
  - `main` 为发布分支，只接受来自 `dev` 的合并，**不接受**直接对 `main` 的 PR。
  - 请从最新的 `dev` 拉出你的功能分支，完成后向 `dev` 发起 PR。
- 分支名采用 `类型/简短描述`，类型与 commit 一致，描述用小写短横线连接，如 `feat/linux-adaptation`。

开始一个新分支的典型流程：

```bash
git checkout dev
git pull
git checkout -b feat/your-feature
```

## Commit 规范

本仓库遵循 [Conventional Commits](https://www.conventionalcommits.org/)：

```
<类型>(<可选范围>): <简短描述>
```

常用类型为 `feat`、`fix`、`refactor`、`docs`、`style`、`test`、`chore`、`perf`。范围可选，描述可用中文，如 `fix(chat): 修复撤回提示`。

### Issue 关联与关闭

- 修复需要随正式版关闭 Issue 时，在提交正文写 `close #<编号>`。提交在 `dev` 时保持开放，随发布合入默认分支 `main` 后由 GitHub 自动关闭。仅作背景关联时使用 `关联 #<编号>`。
- 发布 PR 正文核对本轮关闭项，漏写的补 `close #<编号>`。规则见 [GitHub 关闭关键字](https://docs.github.com/articles/closing-issues-using-keywords)。

## 更新日志

[`CHANGELOG.md`](./CHANGELOG.md) 记录正式版本和待发布的 `Unreleased`。正式版发布工作流要求对应版本章节，GitHub Release 将开头的小标题放在下载表上方。QQ 群发版通知和应用内版本公告仅用于正式版，正文沿用章节原顺序。

测试版使用 `vX.Y.Z-beta.N` 标签。每轮测试版的 GitHub Release 都从该标签的 `Unreleased` 取累计正文。发测试版时保留这些条目，后续变化继续补在同一章节。测试版说明留在各自的 GitHub Release，仓库里只在正式发版时新增一次版本章节。

测试版和正式版按同一规则选比较基线。工作流在候选提交的 `CHANGELOG.md` 中选出低于本轮 `X.Y.Z`、已公开为 GitHub 正式版的最高版本。找不到符合条件的基线时，交由 GitHub 选择。Release 的「更新内容」使用仓库正文，「完整变更」附上 GitHub 生成的 PR 列表与比较链接。核对用户可感知变化时，以基线到候选的源码差异和累计正文为准。

**日常开发**

- 记录新功能、修复和用户能感知的变化，写到顶部的 `## Unreleased - 进行中`。纯内部重构、测试、CI 和文档改动通常不单列；不改已发布章节。
- 参考近期改动量相近的已发布版本，对照代码增删行数、条目数和篇幅，按实际影响精简。不按提交数列清单，也不按代码行数机械凑条数。
- 沿用 `- **主题**：一句话说明变化。`，用读者看得懂的自然中文直说用户能看到什么，少写内部术语和实现标识（如协议字段、CSS 变量、文件名或模块缩写）。参照近期版本，每条一行，去掉 Markdown 标记后约 20 至 30 个字符为宜；不是硬上限，不为凑短句切碎正常动词或丢掉关键信息。
- 同一概念在前后文沿用同一个名称；句式自然长短错落，少用分号硬拼多件事或连续密集罗列。
- 同一功能的开发、优化和相关修补归为一条；能独立感知的功能或修复分开写。不拆成零碎操作，也不把无关变化塞进一条。最重要的变化放第一条，供 WeQ 助手作版本摘要。

**正式发版前**

1. 从工作流选出的上一正式版标签对照到本次候选提交，整理 `Unreleased` 中整个周期的变化。合并同类、拆开混杂条目并按重要性排序，校对事实、格式和每行可读性。正文应可直接发布。
2. 将整理后的章节改为 `## <版本号> - <YYYY-MM-DD>`，版本与发布标签一致，日期用北京时间的发布日期。在下方写一个贴合本版主题、延续历史语气的简短 `###` 标题，在上方留出新的 `## Unreleased - 进行中`。
3. 用 `git diff --shortstat <上一正式版标签> <候选提交>` 实算同一范围的新增和删除行数。在条目后空一行，沿用 `**变更规模**：这是一次规模适中的综合性更新。增加了 6,626 行，删除了 18,537 行。` 的格式；按实际规模和更新性质选词，数字用千位分隔。
4. 在 `dev` 分支运行 `pnpm release:prepare <版本号>`，统一更新仓库根及全部 workspace `package.json` 的版本号（脚本同时对目标章节做非阻断的格式与可读性提示）并提交 `chore(release): v<版本号>`，再将 `dev` 合入 `main` 并推送 `v<版本号>` 标签。禁止仅在 `main` 上单独修改版本号（发布工作流 `gate` 门禁会校验正式版源码版本号与 `dev` 血缘一致性）。

## 界面实现

- 应用浮层通过 `overlayStack` 在所属窗口内排序，父窗置前时带上子浮层。上下文菜单和浮动选项列表可声明为 `menu`，使前景菜单接收与通知横幅重叠区域的点击。普通对话框置前时，横幅仍可显示操作反馈。
- 桌面和共用界面跟随浅深主题、自定义主题色和聊天背景。沿用 [样式入口](./apps/desktop/src/renderer/src/styles/index.css) 的语义 token。高亮、描边、图表与强调色使用 `--weq-accent-effective`，透明色用 `color-mix()` 派生。
- 普通按钮用中性的 `weq-set-btn`，保存、提交、确认或流程的主要下一步加 `weq-set-btn-primary`。一个操作区通常至多一个主按钮。开关和选中状态沿用各自的样式，`weq-set-btn-soft` 是旧中性用法。
- 透明底控件在 `:hover` 浮现底色时，不得用 `padding: 0` 或把列表行 `padding-inline` 清零来凑对齐；复用 [悬停底色变量](./apps/desktop/src/renderer/src/styles/hover-surface.css) 的语义 token。全站按「三层形态语义 + 边距对称」约束：（1）**胶囊层**（`--weq-radius-pill`，自动跟随皮肤 `--weq-skin-toggle-radius`）用于人、群、轻量实体与微状态（顶栏我的名片与在线状态、身份链接、头像/贴表情胶囊、返回与折叠轻按钮），其中左端紧贴圆形头像的胶囊遵守 `--weq-pill-{sm,md,lg}-*` 同心几何（`padding-block = padding-inline-start` 并自然撑高，不写死 `height` 裁切上下留白）；（2）**控件层**（`--weq-radius-control`）用于表单、操作按钮与带方形缩略图的附件芯片；（3）**容器层**（`--weq-radius-row` / `--weq-radius-card`）用于列表行、卡片、弹窗与页头。紧贴转角的嵌套容器遵守同心几何 `R_inner = max(0px, R_outer - inset)`（`inset` 为内边距/外边距加外边框厚度，或由内层反推外槽），避免多层错心与内大于外的圆角倒挂；松散内容区只要求内圆角不大于外圆角。除同心胶囊与结构性让位外，一律保持双轴对称 `padding: Y X`；容器末端有透明图标按钮时由按钮自身用 `--weq-icon-btn-optical-inset` 做负外边距光学补偿，不在容器上砍 `padding-right`。嵌入式身份链接与行内动作通过等值负外边距保持静止态对齐（若自身或所组合的基础类带 `100%` 宽限，必须按 `calc(100% + <横向负外边距之和>)` 补偿 `max-width` / `max-inline-size`，防止 `border-box` 反噬内容区引发短文案截断），全宽列表行保留自身内边距与圆角（无裁切风险时由外层列表让出负外边距），且避免在同一元素上混用单边 `border-bottom` 与大圆角。
- 展开与收起统一使用线形箭头，禁止使用实心三角、三角字符或浏览器默认折叠标记。原生 `details` / `summary` 默认由共用样式绘制箭头，折叠时向右、展开时向下。需要定制位置或布局时，可在 `summary` 下直接放置 Lucide `ChevronRight` / `ChevronDown` 并随状态改变方向；设置页等常规折叠区复用 `.weq-disclosure-summary` 与 `.weq-disclosure-chevron`，展开内容为设置行时加 `.weq-disclosure-rows`（复用卡片纵向间距），为只读键值对时用 `.weq-disclosure-dl`，且样式选择器穿过 `AnimatedDetails` 的 `.weq-disclosure-panel > div` 包装层。独立页面同样使用线形箭头。
- 全局恢复、永久删除整段历史和清理不可再生媒体等操作用 `data-danger="solid"`。局部恢复、删除单项配置等用 `data-danger="outline"`，只染文字、图标和已有的描边。菜单只染文字和图标。危险与禁用样式沿用控件尺寸、圆角、描边厚度和阴影。危险色独立于主题色，需兼顾悬停和键盘焦点。
- 危险等级由实际操作提供，确认框使用 `danger`，QQ 操作和菜单传递同一等级。纯文案与提示 `tone`，以及清空搜索或选择、取消、关闭、返回和普通重试等常规操作均不触发危险样式。
- 深色差异用 `html[data-theme="dark"]` 覆盖。`dark:` 桥接用于 streamdown。检查硬编码白色遮罩、描边和半透明栏是否适配。聊天浮层与卡片沿用聊天画布的背景处理。
- 功能样式放在 `apps/desktop/src/renderer/src/styles/<功能>.css`，由组件导入。Web 独立页如 `apps/web/src/server/login_page.ts` 用 `prefers-color-scheme` 和页面变量适配浅深色。视觉验证按改动选代表状态，动效变化检查减少动态效果设置。
- 新增会改变布局的交互时，检查内容是否出现、移除、换位或改尺寸，并明确采用共用过渡或保持即时的原因。固定行高列表可显式启用 `WindowedList` 的布局过渡；聊天的实时入场和行内变化由 `ChatTimeline` 处理，先保持阅读位置。首屏、查询换页、虚拟行重新挂载不播入场；减少动态效果时仍保留最终布局和位置补偿。
- 后台加载时，优先保留已有内容、操作位置和列表阅读位置。已关闭、不可用或确认无值的可选项随内容折叠。媒体有可靠尺寸时按比例预留空间，尺寸未知时以解码后的实际尺寸为准。验证同时检查加载过程和最终布局，包括空状态是否释放空间、已加载内容是否保持原有可读尺寸。

## 文档维护

文档站正文位于 WeqDocs 子模块。用户手册放 `docs/guide/`，开发专题与原理放 `docs/develop/`，字段与表结构放 `docs/database/`，计算器放 `docs/tools/`。过程记录与研究归档见私有 `internal` 仓库。

- 站内文档引用主仓源码、贡献指南或更新日志时，用 GitHub 的 `blob/dev` 绝对链接。跨仓链接在文档仓独立检出时也应能打开。
- 提示块使用 VitePress 的 `::: tip`、`::: info`、`::: warning` 或 `::: danger`。尖括号占位符放在反引号中或改用全角括号。
- 新增进站页时更新 [站点侧栏](./docs/.vitepress/nav.mts)。普通文字改动核对内容和受影响链接。新增进站页、改导航或改构建相关配置时，按改动选用 `pnpm docs:check` 或 `pnpm docs:build`。
- 文档依赖与应用分开管理。安装、预览及构建命令见 [WeqDocs README](./docs/README.md)。发布主仓子模块指针前，先让对应文档提交能从文档远端取得。

## 提交 Pull Request

1. **确认基础分支为 `dev`**（见[分支规范](#分支规范)）。
2. 完成相关[提交前检查](#提交前检查)，说明未运行或未通过的项目；有用户可感知的变化时，按[更新日志](#更新日志)补写 `Unreleased`。
3. 公开贡献全新功能时先在 [Issue](https://github.com/DevvveQ/WeQ/issues) 中达成一致，再提交 PR。修复、文档和小改进可直接提 PR。
4. PR 描述里请说明：**改了什么、为什么改**；若关联 Issue，请注明 `close #<编号>`。
5. 保持 PR 聚焦单一主题，不要在一个 PR 里混入多个不相关的改动。

## 提交 Issue

- 代码问题、bug、功能建议优先在 [Issue](https://github.com/DevvveQ/WeQ/issues) 提出。
- 提 bug 时请尽量提供复现步骤、期望与实际行为，以及系统/QQ 版本等信息。
- 通过应用内「反馈」提交 GitHub issue 时，正文会自动附上运行环境。单独提供日志时，请附上问题发生时的 WeQ 日志分段。分段开头的「WeQ 运行环境」包含版本、构建、系统和当时已检测到的 QQ 环境，方便直接排查。
- 「反馈 → 在 QQ 群提出」会打开已加入的 WeQ 交流群，否则显示二维码、群号和加群链接。这个入口不打包或发送日志。
- 提新功能建议时请说明使用场景，方便讨论是否纳入。

## QQ 发送端构建表

`packages/codec/src/qq_client_builds.json` 是消息 `RoutingHead.from_instid` 的精确映射，提供平台、版本、可确认的架构及手机／平板类型。同一 ID 可能复用多个构建，保留全部已证实版本；未知 ID 不按相邻号段猜。`from_appid=1001` 不是 Windows 标记。表内数据不包含账号、聊天正文或带签名的下载链接。

- `pnpm qq-builds:refresh --check`：比对公开数据与腾讯官方 Android 包里的 Phone／Pad ID，不写文件。
- `pnpm qq-builds:refresh --write`：增量合并；公开主源不可用时保留旧表。官方 Android 包暂不能范围读取时告警，其他来源照常更新。
- [自动更新工作流](.github/workflows/qq-client-builds-watch.yml) 每天北京时间 12:20、00:20 在 `dev` 更新（GitHub 定时登记需默认分支 `main` 也有工作流文件，合入后才会启动）；[公开数据](https://raw.githubusercontent.com/DevvveQ/WeQ/dev/packages/codec/src/qq_client_builds.json) 供其他客户端独立读取。发版包还内置同一表，断网时仍可查。
- 刷新脚本在生成目录时用 `importWeqAnchors` 中实测的架构和手机／平板类型校正合并结果，保留其他来源补充的版本和渠道。修改核验记录后请通过脚本重新生成目录，确保 `updatedAt` 随数据更新。
- `@weq/codec/qq-client-builds` 的 `createQqClientBuildResolver` 按需读取 WeQ 汇总表，24 小时内去重，刷新失败时保留本地数据。两个快照都标注了 `weq` 来源时，架构和手机／平板类型分别取较新表中非空的整组值，避免重新加入已纠正的旧值。
