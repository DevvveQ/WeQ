<p align="center">
  <img src="./resources/brand/banner.png" alt="WeQ" width="880">
</p>

<p align="center">
  <a href="https://github.com/DevvveQ/WeQ/releases/latest"><img src="https://img.shields.io/github/v/release/DevvveQ/WeQ?style=flat-square&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=2563eb&labelColor=1e293b" alt="最新版本"></a>
  <a href="https://github.com/DevvveQ/WeQ"><img src="https://img.shields.io/github/stars/DevvveQ/WeQ?style=flat-square&label=Stars&color=2563eb&labelColor=1e293b" alt="GitHub Stars"></a>
  <a href="https://devvveq.github.io/WeqDocs/guide/supported-versions"><img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-0284c7?style=flat-square&labelColor=1e293b" alt="支持平台"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-CC%20BY--NC--SA%204.0-475569?style=flat-square&labelColor=1e293b" alt="许可协议"></a>
</p>

<h3 align="center">把 QQ 聊天记录留在自己电脑上的浏览、导出与分析工具</h3>

<p align="center">
  直接读取本机 QQ 账号或导入备份，浏览、搜索、导出与分析都在本地完成，<br>
  共用同一份数据，同时支持浏览器与手机端查阅。
</p>

<p align="center">
  <a href="https://github.com/DevvveQ/WeQ/releases"><b>下载桌面版</b></a> ·
  <a href="https://github.com/DevvveQ/WeQ-Remote"><b>手机端 WeQ Remote</b></a> ·
  <a href="https://devvveq.github.io/WeqDocs/guide/getting-started">快速上手</a> ·
  <a href="https://devvveq.github.io/WeqDocs/">文档站</a> ·
  <a href="https://qm.qq.com/q/ysMZoAcC1a">QQ 交流群</a>
</p>

<br>

<p align="center">
  <img src="./.github/readme-assets/chat.png" alt="WeQ 聊天界面" width="880">
  <br>
  <sub>桌面端主界面：还原私聊与群聊气泡、字体和挂件，支持全文搜索与群资料面板</sub>
</p>

## 核心功能

打开本机 QQ 账号或导入备份后，浏览、导出、统计与本地接口直接复用这份数据，无需重复导入。

| 模块 | 主要能力 | 文档 |
| --- | --- | --- |
| **浏览消息** | 会话列表、私聊与群聊、气泡与装扮还原、全文搜索、媒体预览、防撤回与消息详情 | [消息页](https://devvveq.github.io/WeqDocs/guide/chat-view) |
| **统一导出** | 按会话与时间范围导出 HTML、TXT、XLSX、JSON、CSV 等格式，支持增量归档与媒体随包导出 | [统一导出](https://devvveq.github.io/WeqDocs/guide/export) |
| **分析与年报** | 私聊与群聊活跃时段、消息趋势、成员互动统计，以及可全屏播放的年度报告 | [分析与年报](https://devvveq.github.io/WeqDocs/guide/analytics) |
| **扩展内容** | 联系人、群资料、QQ 空间、QQ 邮箱、收藏与装扮资源管理 | [功能参考](https://devvveq.github.io/WeqDocs/guide/features) |
| **本地 MCP** | 内置仅监听本机的 MCP 服务器，按账号粒度授权外部 AI 客户端查询记录或调用已登记操作 | [MCP 服务器](https://devvveq.github.io/WeqDocs/guide/mcp-server) |

<p align="center">
  <img src="./.github/readme-assets/export.png" alt="WeQ 统一导出界面" width="880">
  <br>
  <sub>统一导出：按日历时间范围、导出格式和媒体选项归档聊天记录</sub>
</p>

<p align="center">
  <img src="./.github/readme-assets/annual-report.png" alt="WeQ 年度报告：好友榜与互动统计" width="880">
  <br>
  <sub>年度报告：全部在本机计算的聊天回忆与互动概览</sub>
</p>

## 快速开始

1. 从 [Releases](https://github.com/DevvveQ/WeQ/releases) 下载对应平台的安装包并启动 WeQ（支持 **Windows x64**、**macOS Apple 芯片 / Intel**、**Linux x64 / arm64**，Arch Linux 也可通过 [AUR](https://devvveq.github.io/WeqDocs/guide/arch-install) 安装）。
2. 在账号主页选择「添加本机 QQ 账号」或「导入 QQ 备份」。
3. 按提示打开账号，在消息列表里选择会话即可开始浏览。

> [!NOTE]
> - macOS 首次打开需在「隐私与安全性」中放行，详见 [macOS 安装](https://devvveq.github.io/WeqDocs/guide/macos-install)。
> - 首次使用、密钥获取与权限问题见[快速上手](https://devvveq.github.io/WeqDocs/guide/getting-started)，各平台已验证的 QQ 版本见[支持的 QQ 版本](https://devvveq.github.io/WeqDocs/guide/supported-versions)。

## 多端使用

### 手机客户端：WeQ Remote

电脑运行 WeQ 后，用手机上的 [WeQ Remote](https://github.com/DevvveQ/WeQ-Remote) 扫码配对，即可在移动端查阅、搜索和导出电脑里的 QQ 聊天记录。

<p align="center">
  <img src="./.github/readme-assets/remote-preview.png" alt="WeQ Remote 手机端界面预览" width="880">
  <br>
  <sub>WeQ Remote：手机竖屏阅读界面与离线缓存，界面随电脑端 WeQ 自动同步</sub>
</p>

- **平台支持**：Android 8.0+（arm64 APK）与 iOS 17+（真机 arm64 未签名 IPA，安装前需自签 App 与内嵌 Framework）。
- **连接与离线缓存**：同局域网通过 HTTPS 直连，跨网可用内置 Tailscale 扫码入网并支持多台电脑切换；已浏览的会话、消息正文、头像与媒体会缓存在手机本地，电脑离线时仍可回看。
- **自动同步与服务管理**：聊天界面与主题色跟随电脑端自动同步，无需随桌面端更新反复装包；连接后也可查看、启停电脑上的本地 MCP 服务（令牌与账号授权仍在电脑端管理）。
- **获取与文档**：[下载最新客户端](https://github.com/DevvveQ/WeQ-Remote/releases/latest) · [WeQ-Remote 仓库](https://github.com/DevvveQ/WeQ-Remote) · [Web 服务与手机连接](https://devvveq.github.io/WeqDocs/guide/remote-web)

### 浏览器访问与独立部署

- **桌面版内置 Web**：电脑已运行 WeQ 时，在「设置 → 服务 → 浏览器访问」开启，即可通过本机浏览器访问同一份数据，详见[Web 服务与手机连接](https://devvveq.github.io/WeqDocs/guide/remote-web)。
- **独立 WeQ Web**：适合 NAS、服务器或 WSL 等无桌面环境，详见[独立部署说明](./apps/web/README.md)。

## 反馈与参与贡献

跨平台环境、边缘导出和性能热点单靠维护者很难全部覆盖——过去每一批高质量的 Issue 和 PR 都直接帮 WeQ 修掉了深藏的真问题，我们也会持续跟进每一份认真提交的反馈与贡献。

遇到报错、卡顿或有想顺手改好的地方，不必先自己啃完源码或手工拼模板，把下面这句话直接发给你的 AI 编码 Agent（Claude Code、Codex、Cursor 等）即可：

```text
请参考 https://raw.githubusercontent.com/DevvveQ/WeQ/dev/AGENT_GUIDE.md 帮我排查 WeQ 遇到的问题，或一起为 WeQ 提交 Issue / PR
```

Agent 会按你的意图分流处理：协助定位并脱敏本机日志、整理源码线索提 Issue，或在离线测试环境中直接完成修复并向 `dev` 提交 PR（无需私有原生仓源码即可改动导出、分析、界面及大部分业务模块）。

- **问题反馈与交流**：桌面端可在「设置 → 关于 → 反馈」一键带运行环境发帖，也可前往 [GitHub Issues](https://github.com/DevvveQ/WeQ/issues) 或 [QQ 交流群](https://qm.qq.com/q/ysMZoAcC1a)。
- **手动开发与参考**：[Agent 指南原文](./AGENT_GUIDE.md) · [贡献指南](./CONTRIBUTING.md) · [开发启动说明](https://devvveq.github.io/WeqDocs/develop/dev-startup)。

## 项目进展与致谢

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/DevvveQ/WeQ/stats/repo-stats-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/DevvveQ/WeQ/stats/repo-stats-light.svg">
    <img src="https://raw.githubusercontent.com/DevvveQ/WeQ/stats/repo-stats-light.svg" alt="WeQ 代码量与 GitHub Stars 趋势图" width="880">
  </picture>
</p>

- **更多资料**：[更新日志](./CHANGELOG.md) · [免责声明与使用说明](https://devvveq.github.io/WeqDocs/guide/disclaimer)
- **相关项目**：微信聊天记录的导出和分析可使用 [WeChatDataAnalysis](https://github.com/LifeArchiveProject/WeChatDataAnalysis)。
- **致谢**：感谢 [NapNeko 团队](https://github.com/NapNeko)、[webark-im-template](https://github.com/dogxii/webark-im-template)、[QQBackup](https://github.com/QQBackup) 和所有 [WeQ 贡献者](https://github.com/DevvveQ/WeQ/graphs/contributors)提供的实现参考、聊天界面模板和资料。

---

<p align="center">
  <sub>WeQ 为非腾讯官方项目，遵循 <a href="./LICENSE">CC BY-NC-SA 4.0</a> 许可协议发布。</sub>
</p>
