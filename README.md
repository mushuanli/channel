# NestOS Channel

Channel 是 NestOS 的消息入口，作为一个 TypeScript 模块放在 NestOS 的 `channel/`。`core/` 管理消息收录、身份作用域、会话绑定、操作回执和通知。`plugins/wechat/` 实现个人微信 iLink 协议，`plugins/nestos/` 通过现有 mTLS 应用接口调用 NestOS。运行时需要 NestOS 源码工作区，并可连接同机或远端 httpd。

```mermaid
flowchart LR
    W[个人微信] <-->|iLink HTTPS 长轮询| A[微信插件]
    A <--> C[Channel]
    C <--> S[(本地绑定、游标和回执)]
    C <-->|NestOS mTLS| N[现有应用接口]
    U[Web / Desktop] --> N
    N --> R[Project / Session / Agent / Task]
```

微信身份由扫码回执中的 Bot ID 和用户 ID 确定。管理员在配置中授权一个 NestOS 证书身份、一组 Project 和一组 Agent。一个 Bot 可在这些 Agent 中切换。每个账号和 NestOS 用户的组合使用独立状态目录。会话分支由 `/resume` 显式选择，后续消息会写入该分支。执行、历史、审批与取消继续由 NestOS 持有。

微信插件依据腾讯公开的本人绑定、PIN、iLink 长轮询及文本协议，协议能力以腾讯当前服务行为为准。当前支持本人私聊、文本和带有效上下文的通知。企业微信、普通群聊、附件、代他人实名绑定和 Harness 原生会话控制界面尚未接入。微信可调用 NestOS 已发布并已授权的直接 Agent，包括由 NestOS 管理的 Harness Agent。任务控制只覆盖 NestOS Kernel 已公开的能力。配置表单型 Flow 和 Harness 专属交互仍使用电脑端。 [腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/protocol_zh_CN.md) · [腾讯绑定变更说明](https://github.com/Tencent/openclaw-weixin/blob/ffc7ae1686e84da944579af37f4fbef522183688/docs/release-notes-bot-realname-auth_zh_CN.md)

## 在 httpd 中使用

宿主管理员在 `nestos.json` 的 `http` 中启用 `"channel": {"wechat": true}`，同时配置 `usersDir`。可选 `verifyPin: true` 会主动请求 PIN。把构建后的 `dist/host.mjs` 与 `dist/build.json` 安装到 `<rootDir>/bin/channel/current/`，再启动兼容的 httpd。

用户登录 NestOS 后，打开 **设置 → 消息通道**，选择项目和 Agent，点 **连接微信**，使用自己的微信扫描网页二维码，并在提示时输入手机微信上的 PIN。用户可以调整绑定的项目和 Agent、启用任务控制、重新配对或解除绑定。配对成功后由 httpd 接管收发，重启后恢复已绑定用户。

每个用户的数据保存在 `<usersDir>/<userId>/.nestos/private/channel/`。其中 `state.key` 用于加密 `state/channel.sqlite` 中的微信凭据、项目和 Agent 设置、绑定、游标和消息上下文。此目录属于用户的物理数据包。迁移时先停止 httpd，随用户目录一起迁移，并保留文件权限。Web 文件管理器不读取这个私有目录。Channel 直接调用当前认证用户的应用运行时，无需额外客户端证书。

## 独立命令行模式

在已经安装 NestOS 源码依赖的 Linux 检出根目录执行。Node.js 需要 24 或以上。现有 httpd 须允许配置的客户端证书。

```bash
npm --prefix channel ci
install -d -m 700 ~/.config/nestos/channel
(umask 077; openssl rand -hex 32 > ~/.config/nestos/channel/state.key)
```

把下列配置写入 `~/.config/nestos/channel/wechat.json`，替换项目、Agent、身份和证书。证书与密钥的相对路径基于配置文件目录。首次配对后应保留 `state.key`。

```json
{
  "endpoint": "https://127.0.0.1:8443",
  "ownerId": "admin",
  "clientCert": "/absolute/certs/client.crt",
  "clientKey": "/absolute/certs/client.key",
  "caCert": "/absolute/certs/ca.crt",
  "stateDir": "/absolute/private/channel-state",
  "stateKeyFile": "state.key",
  "projects": ["local"],
  "agents": ["default"],
  "projectId": "local",
  "agentId": "default",
  "controls": false,
  "verifyPin": false
}
```

```bash
pnpm exec tsx channel/wechat.ts login ~/.config/nestos/channel/wechat.json
pnpm exec tsx channel/wechat.ts run ~/.config/nestos/channel/wechat.json
```

在微信向已绑定的 Bot 发送 `?` 查看完整命令。第一次发送简短问候也会打开菜单。微信提示 PIN 时在扫码终端输入。开启 `verifyPin` 会主动请求 PIN，服务器也可自行要求 PIN。登录失效时先停止 `run`，再用同一配置重新扫码。配置修改在进程重启后生效。

| 命令 | 操作 |
| --- | --- |
| `/projects`、`/use 项目ID` | 查看授权项目，切换项目时清除当前会话选择 |
| `/agents`、`/agent AgentID` | 查看和选择项目可用的授权 Agent |
| `/list [页码]`、`/resume 序号 [分支]`、`/new` | 浏览当前项目会话、切换最近一张列表中的会话、新建并切换到会话 |
| `/l [页码]`、`/r 序号 [分支]`、`/n` | 分别等同于 `/list`、`/resume`、`/new` |
| `/help`、`/h`、`?`、`/menu` | 查看完整命令 |
| 普通文本 | 向选定 Agent 提交一轮，未绑定会话时先创建 |
| `/tasks`、`/status ID`、`/approvals` | 查看当前会话任务、任务或消息回执状态、待审批项 |
| `/stop 任务ID`、`/continue 任务ID`、`/approve 任务ID`、`/reject 任务ID` | `controls: true` 后可请求控制。按提示在两分钟内发送 `/confirm 确认码` |

`/continue` 恢复 Kernel 已确认暂停的任务，批准或拒绝处理对应的待决审批。确认码绑定 Session、分支及任务控制版本。当同一任务有多条待决审批时，通过返回的会话链接在电脑端逐条处理。`/list`（别名 `/sessions`）读取当前项目会话摘要，每页显示 20 条会话名称。旧记录只有内部编号时显示「未命名会话」，有创建时间的记录同时显示时间。序号取自最近一次成功送达的列表，切换项目后需要重新列出。`/resume` 也接受完整会话 ID。 `/tasks` 使用 NestOS 的任务分页并读取首批 25 条。

## 通知与恢复

从微信提交的轮次会推送完成、失败、取消或等待交互状态。轮次、回执及观察状态可以跨进程恢复。微信须先给 Bot 发一条消息，以取得可用于发送的上下文，结果回执也可用 `/status ID` 查阅。外部定时任务或现有工作流可以提交日报和异常摘要。

```bash
pnpm exec tsx channel/wechat.ts notify ~/.config/nestos/channel/wechat.json report-2026-11-30 local < daily-report.txt
pnpm exec tsx channel/wechat.ts notification-status ~/.config/nestos/channel/wechat.json report-2026-11-30
```

通知 ID 由生产者分配。同一个 ID 加同一正文可重复登记。状态为 `queued`、`delivered`、`rejected` 或 `unconfirmed`。`delivered` 表示微信接口已接收。`unconfirmed` 需要人工核对发送结果。微信上下文失效时先在手机端重新发送一条消息，核对后再用新的通知 ID 重发必要内容。

SQLite 在调用 NestOS 前记录消息身份，按已确认的批次更新 iLink 游标，拒绝重复执行同一条微信消息。进程在外部调用期间异常退出时，可通过原操作 ID 核对 NestOS 持久结果。凭证、游标、上下文、绑定和排队通知加密保存在本地私有目录。日志记录阶段、操作 ID、业务结果和错误码。

## 验证

```bash
npm --prefix channel test
npm --prefix channel run typecheck
npm --prefix channel run typecheck:nestos
node tools/temporary-process/node/cli.mjs run --scope channel-nestos-integration -- \
  node_modules/.bin/tsx channel/test/nestos.integration.ts
```

集成用例以隔离的 NestOS HTTP 宿主、临时 mTLS 证书和模拟模型验证电脑端与 Channel 共用 Session。扫码和 PIN 状态转换、轮询游标、去重、鉴权及通知在协议测试中验证。真实手机扫码和消息收发需要用户自己的微信账号。

## 独立进程的系统服务

在 NestOS 工作区构建单文件发布包。发布构建从提交读取有本地修改的 NestOS TypeScript 输入，并在 `dist/build.json` 记录 NestOS 和 Channel 提交。发布包运行时只依赖 Node.js 和配置。

```bash
npm --prefix channel ci
npm --prefix channel run build -- --committed
```

将 `dist/wechat.mjs` 和 `dist/build.json` 安装到 `~/.local/share/nestos/channel/current/`（可用符号链接指向版本目录）。将 `deploy/nestos-channel@.service` 安装到 `~/.config/systemd/user/`。每个用户使用独立的 `~/.config/nestos/channel/<用户>.json`、状态目录、密钥和 NestOS 证书。

```bash
node ~/.local/share/nestos/channel/current/wechat.mjs check ~/.config/nestos/channel/admin.json
node ~/.local/share/nestos/channel/current/wechat.mjs login ~/.config/nestos/channel/admin.json
systemctl --user daemon-reload
systemctl --user enable --now nestos-channel@admin.service
```

`check` 验证 mTLS 身份、项目和默认 Agent，并报告本地配对状态。服务启动前通过 `paired` 检查本地配对。先启用再扫码时，配对完成后用 `systemctl --user start nestos-channel@admin.service` 启动。运行日志由 systemd 收集。
