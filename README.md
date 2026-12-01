# pi-telegram

> 完整构建过程见 [pi 会话记录](https://pi.dev/session/#14acfe07b7844c8abec55ed9fbddc17f)，其中记录了 `pi-telegram` 被构建出来的全过程。

pi 的 Telegram 私聊桥接扩展。

本仓库是 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 的 fork（`custom` 分支），新增了：

- Markdown 回复以 Telegram Rich Message 发送，原生渲染标题、列表、表格、代码块和引用；服务端不支持时回退为 HTML（粗体、代码、链接、标题、删除线），再失败回退纯文本。
- 会话启动时自动连接；`/telegram-disconnect` 可退出，直到再次 `/telegram-connect`。
- 超过 8000 字符的回复作为一个 `.md` 文档发送，而不是拆成很多条消息。
- bot token 冲突（另一个 pi 实例在轮询同一个 bot）时先退避重试，连续多次仍冲突才停止轮询。
- 代理不做自动探测：`/telegram-proxy` 写进配置文件（或环境变量），状态里标明来源。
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

扩展**不做任何探测**：不扫本机端口，也不靠“先连一下看看通不通”来选代理。代理只按下面的顺序取一个值，取到就一直用它：

1. `NO_PROXY` / `no_proxy` 命中目标主机 → 直连（**这一条优先于下面的配置**，Bun 对显式 `proxy` 参数同样执行 `NO_PROXY`）；
2. `telegram.json` 里的 `proxy` 字段（用 `/telegram-proxy` 写入）；
3. 环境变量：`https://` 目标看 `HTTPS_PROXY`，`http://` 目标看 `HTTP_PROXY`，两者都会回退到 `ALL_PROXY`；
4. 都没有就直连。

回环地址（`127.0.0.1` / `localhost` / `[::1]`，例如本地 ASR 服务）永远直连：扩展启动时会把它们追加进 `NO_PROXY`，因为 Bun 的隐式环境变量代理无法用 fetch 选项关掉，只有 `NO_PROXY` 能让本机请求真直连（避免明文 API Key 过一跳代理）。

```bash
/telegram-proxy
```

输入代理地址即可（裸写 `127.0.0.1:20808` 会自动补成 `http://`）；**留空 = 清除代理、改回直连**；按 Esc 取消。只接受 `http://` / `https://` 代理：Bun 不支持 `socks5://`，存进去只会让桥接每次报 `UnsupportedProxyProtocol`，所以命令会直接拒收。保存前会做一次约 8 秒的连通性验证，只用于提示——**即使验证不通也照原样保存**，不会替你换成别的地址。保存后立即对后续请求生效，不用重启 pi。

`/telegram-status` 的 `proxy:` 会标注来源：

```text
proxy: http://127.0.0.1:20808 (config)
proxy: http://127.0.0.1:20808 (env)
proxy: none
proxy: none (NO_PROXY)
```

也可以直接编辑配置文件：

```json
{ "proxy": "http://127.0.0.1:20808" }
```

轮询失败时状态条会显示失败原因（而不是回写成“已连接”）。单次连接抖动（Bun 统一报 `fetch failed`）会立刻重试一次；仍失败则每 3 秒重试。代理失效时不会自动换地址——改端口或换节点后重跑 `/telegram-proxy` 即可。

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
- 发出去的文件通过 `telegram_attach` 发送

## 许可

MIT
