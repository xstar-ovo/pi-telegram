# pi-telegram

> 完整构建过程见 [pi 会话记录](https://pi.dev/session/#14acfe07b7844c8abec55ed9fbddc17f)，其中记录了 `pi-telegram` 被构建出来的全过程。

pi 的 Telegram 私聊桥接扩展。

本仓库是 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 的 fork（`custom` 分支），新增了：

- Markdown 回复以 Telegram Rich Message 发送，原生渲染标题、列表、表格、代码块和引用；服务端不支持时回退为 HTML（粗体、代码、链接、标题、删除线），再失败回退纯文本。
- 会话启动时自动连接；`/telegram-disconnect` 可退出，直到再次 `/telegram-connect`。
- 超过 8000 字符的回复作为一个 `.md` 文档发送，而不是拆成很多条消息。
- bot token 冲突（另一个 pi 实例在轮询同一个 bot）时先退避重试，连续多次仍冲突才停止轮询。
- 连接层自带错误分类、指数退避重试与 `429 retry_after` 尊重；API 请求复用少量 keep-alive 连接，不每条消息重新握手。
- 代理不做自动探测：`/telegram-proxy` 写进配置文件（或环境变量），状态里标明来源；支持逗号分隔的多候选“梯子”，连续连接失败自动切到下一候选，每次切换都通知并记录原因。
- 语音消息可通过任意 OpenAI 兼容的 `/audio/transcriptions` 接口转写（语言提示可选，留空自动识别）。

## 安装

从 git 安装：

```bash
pi install git:github.com/xstar-ovo/pi-telegram@custom
```

或仅运行一次：

```bash
pi -e git:github.com/xstar-ovo/pi-telegram@custom
```

## 配置

### Telegram

1. 打开 [@BotFather](https://t.me/BotFather)
2. 发送 `/newbot`
3. 取一个名称和用户名
4. 复制 bot token

### pi

启动 pi，然后运行：

```bash
/telegram-setup
```

按提示粘贴 bot token。

扩展把配置保存在：

```text
~/.pi/agent/telegram.json
```

### 代理（可选）

扩展**不做任何探测**：不扫本机端口，也不靠“先连一下看看通不通”来选代理。候选按下面的顺序排成一条梯子，取第一个作当前路由：

1. `NO_PROXY` / `no_proxy` 命中目标主机 → 只有直连一条（**这一条优先于下面的配置**，Bun 对显式 `proxy` 参数同样执行 `NO_PROXY`）；
2. `telegram.json` 里的 `proxy` 字段（用 `/telegram-proxy` 写入），可以是**逗号或空格分隔的多个候选**，按书写顺序排列；
3. 环境变量：`https://` 目标看 `HTTPS_PROXY`，`http://` 目标看 `HTTP_PROXY`，两者都会回退到 `ALL_PROXY`（与配置候选重复时不再排进梯子）；
4. 最后一条候选永远是直连。

回环地址（`127.0.0.1` / `localhost` / `[::1]`，例如本地 ASR 服务）永远直连：扩展启动时会把它们追加进 `NO_PROXY`，因为 Bun 的隐式环境变量代理无法用 fetch 选项关掉，只有 `NO_PROXY` 能让本机请求真直连（避免明文 API Key 过一跳代理）。

```bash
/telegram-proxy
```

输入一个或多个代理地址，逗号/空格分隔即可（裸写 `127.0.0.1:20808` 会自动补成 `http://`）；**留空 = 清除代理、改回直连**；按 Esc 取消。只接受 `http://` / `https://` 代理：Bun 不支持 `socks5://`，存进去只会让桥接每次报 `UnsupportedProxyProtocol`，所以命令会直接拒收。保存前会逐个做一次约 8 秒的连通性验证，只用于提示——**即使验证不通也照原样保存**（不通的候选留在梯子里当后备）。保存后立即生效并回到梯子首选，不用重启 pi。

也可以直接编辑配置文件：

```json
{ "proxy": "http://127.0.0.1:20808, http://127.0.0.1:20809" }
```

#### 路由梯子与失败切换

- **换路只由失败驱动**：没有周期探测。只有当**同一个路由连续 2 次**调用级失败（每次调用内部已经先按退避快速重试过）才切到下一个候选，切换时弹出通知：`Telegram route switched: http://a:1 → http://b:2 (2 consecutive connection failures: ...)`。所以代理“偶尔抖一下”不会引起来回横跳。
- **直连也是候选**：代理全部失败会尝试直连，直连也失败则循环回第一个代理——不会永久卡死在直连上。
- **粘滞**：改了 `proxy` 配置后，只要当前路由还在新梯子里就留在原位（不打断正在用的连接）；`/telegram-proxy` 会显式回到首选。
- Telegram 的所有 API 请求走 `Bun.FetchSession` 专属连接池（每条路由独立，空闲 60 秒回收，最多保留 2 条空闲连接），避免每条消息重新 TCP+TLS 握手。

`/telegram-status` 显示完整梯子、当前路由与最近的切换记录：

```text
routes: http://127.0.0.1:20808 (config[0]) → http://127.0.0.1:20809 (config[1]) → direct | active proxy: http://127.0.0.1:20809 (config[1]) — switched from http://127.0.0.1:20808: 2 consecutive connection failures: ...
```

#### 重试与限流语义

轮询失败时状态条会显示失败原因（而不是回写成“已连接”）。

- **连接类错误**（代理挂了/连接被重置/超时/网关错误页）按指数退避加 ±25% 抖动重试：500ms → 1s → 2s；耗尽后该次调用才算失败。
- 轮询循环另有自己的指数退避：连续失败 3s → 6s → 12s → 24s → 封顶 30s，恢复后清零。
- **429** 尊重服务器给的 `retry_after`（精确等待，不加抖动），最多自动重试 2 次；超过 60 秒的等待直接上抛不再阻塞。
- **409 冲突**（另一个进程在轮询）与 4xx 参数错误**立刻上抛、不重试也不切路由**——它们说明连接本身没坏。
- 5xx 会退避重试，但不计入路由故障（服务端问题换路由没用）。

## 语音转写（可选）

给 bot 发语音消息，扩展会先转写成文字再交给 pi。任何 OpenAI 兼容的 `/audio/transcriptions` 接口都可以（OpenAI、Groq、硅基流动、本地 `faster-whisper` 服务等）。

```bash
/telegram-asr
```

依次询问 base URL、API key、模型和语言提示。**留空 = 沿用当前值**（首次配置时用默认值：`https://api.groq.com/openai/v1` + `whisper-large-v3-turbo`），所以只改其中一项时，其余直接回车即可；语言提示留空 = 自动识别，`zh` 只是示例不是默认值；按 Esc 则放弃整个命令。示例：

- Groq：`https://api.groq.com/openai/v1` + `whisper-large-v3-turbo`
- OpenAI：`https://api.openai.com/v1` + `gpt-4o-transcribe`
- 硅基流动：`https://api.siliconflow.cn/v1` + `FunAudioLLM/SenseVoiceSmall`
- 火山方舟：`https://ark.cn-beijing.volces.com/api/v3` + `doubao-seed-asr-1-0`（方舟 API Key，不是语音控制台的 AppID/Access Token）
- 本地：`http://127.0.0.1:8000/v1` + `Systran/faster-whisper-small`

`127.0.0.1` / `localhost` / `[::1]` 的目标永远直连：无论代理来自 `/telegram-proxy` 还是环境变量（远程代理够不到你本机，普通 http 代理还会让 API Key 明文过一跳），`NO_PROXY` 不需要为本机地址额外配置。

配置后，转写结果会作为文本拼进 prompt。转写失败不会阻断该轮对话：改为直接传递文件路径，并在 pi 界面弹出警告说明失败原因（URL、API key、网络或超时），便于判断是配置问题还是音频本身。

## 连接 pi 会话

Telegram 桥接是会话级的。只应在拥有该 bot 的那个 pi 会话里连接：

```bash
/telegram-connect
```

在当前会话停止轮询：

```bash
/telegram-disconnect
```

查看状态：

```bash
/telegram-status
```

## 配对你的 Telegram 账号

配好 token 并执行 `/telegram-connect` 之后：

1. 在 Telegram 里打开与 bot 的私聊
2. 发送 `/start`

第一个发私聊的用户会成为该桥接的允许用户。扩展只接受来自该用户的消息。

## 使用

在 Telegram 私聊里和 bot 对话。

### 发文本

在 bot 私聊里发任意消息，它会以 `[telegram]` 前缀转发进 pi。

### 发图片和文件

在私聊里发图片、相册或文件。

扩展会：
- 将其下载到 `~/.pi/agent/tmp/telegram`
- 在 prompt 中包含本地文件路径
- 把收到的图片作为图片输入转发给 pi

### 让 pi 回传文件

如果你让 pi 生成文件或产物，pi 应调用 `telegram_attach` 工具。扩展会在下一条 Telegram 回复中把这些文件一起发送。

示例：
- `总结这张图片`
- `读一下这个 README 并总结`
- `写一个 markdown 计划文件并发回来`
- `生成一个 shell 脚本并附上`

### 中止运行

在 Telegram 里发送：

```text
stop
```

或：

```text
/stop
```

会中止当前正在进行的 pi 轮次。

### 命令菜单

连接后扩展会调用 `setMyCommands`，把常用命令注册到 Telegram 账号级菜单；在手机输入框点 `/`（或菜单按钮）即可看到：

| 命令 | 作用 |
| --- | --- |
| `/status` | 会话用量与上下文占用 |
| `/compact` | 压缩对话 |
| `/stop` | 中止当前轮次 |
| `/help` | 命令列表 |

这个清单在 `index.ts` 的 `TELEGRAM_BOT_COMMANDS` 里维护：只放桥接层真正拦截的命令（pi TUI 的 `/telegram-*` 从 Telegram 发出不会生效）；注册失败只提示一次，不影响轮询。

### 排队后续消息

如果 pi 忙时你又发了消息，它们会排队，按顺序处理。

## 流式输出

pi 生成回复时，扩展会把助手文本的预览持续推送到 Telegram。

它优先尝试 Telegram 的 draft 流式接口 `sendMessageDraft`。如果你的 bot 不支持，则回退为 `sendMessage` 加 `editMessageText`。

## 说明

- 同一时间只应有一个 pi 会话连接该 bot
- 回复以普通 Telegram 消息发送，不是引用回复
- 不超过 8000 字符的回复整条发送（Rich Message 单条上限 32768 字符）；更长的作为 `.md` 文件发送，文件发送失败时才按 4096 字符拆分
- Rich Message 需要较新的 Telegram 客户端，服务端拒绝时会自动降级为 HTML/纯文本
- 发送前会把回复里的 Markdown 表格规范化：Telegram 的解析器要求表格前有空行、表头下有 `|---|` 分隔行，模型少打就自动补上，避免表格以竖线原文显示；模型手画的 `┌─┬─┐` 字符表则由系统提示词禁止，兜底路径还会把它包进等宽代码块
- 发出去的文件通过 `telegram_attach` 发送

## 许可

MIT
