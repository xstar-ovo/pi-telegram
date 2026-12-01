# pi-telegram

> 完整构建过程见 [pi 会话记录](https://pi.dev/session/#14acfe07b7844c8abec55ed9fbddc17f)，其中记录了 `pi-telegram` 被构建出来的全过程。

pi 的 Telegram 私聊桥接扩展。

本仓库是 [badlogic/pi-telegram](https://github.com/badlogic/pi-telegram) 的 fork（`custom` 分支），新增了：

- Markdown 回复渲染为 Telegram HTML（粗体、代码、链接、标题、删除线），Telegram 拒绝该 HTML 时自动回退为纯文本。
- 会话启动时自动连接；`/telegram-disconnect` 可退出，直到再次 `/telegram-connect`。
- 超过 8000 字符的回复作为一个 `.md` 文档发送，而不是拆成很多条消息。
- bot token 冲突（另一个 pi 实例在轮询同一个 bot）时先退避重试，连续多次仍冲突才停止轮询。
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

### 代理（可选，一般不用管）

扩展每次启动时按下面的顺序决定走不走代理，都不需要手动配置：

1. 配置文件里的 `proxy` 字段（手动指定，最高优先级，但会先探测一次）；
2. 环境变量 `HTTPS_PROXY` / `ALL_PROXY`（运行时自动生效；`HTTP_PROXY` 只管 `http://`，不会用于 Telegram；`NO_PROXY` 命中 `api.telegram.org` 时视为直连）；
3. 直连能否连通；
4. 最后并行探测本机常见代理端口（`7890`、`7897`、`10809`、`10808`、`1080`、`2080`、`8118`、`8888` 等）。

手动指定的代理探测不通时，会先尝试第 4 步的本机端口；仍找不到才回退到 `proxy` 字段的值。`/telegram-status` 里的 `proxy:` 显示的是实际在用的地址。

探测只在会话启动时做一次，但轮询连续失败 3 次后会重新探测一次：先启动 pi 后开代理、或代理换了端口，都能自己恢复，不用重启。轮询失败期间状态条会显示失败原因（而不是回写成“已连接”）。

如需手动指定，编辑配置文件：

```json
{ "proxy": "http://127.0.0.1:7890" }
```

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

`127.0.0.1` / `localhost` / `[::1]` 的目标不会走 pi-telegram 自己探测到的代理（远程代理够不到你本机，普通 http 代理还会让 API Key 明文过一跳）。但如果代理来自环境变量，运行时仍会把本机请求也送过去；用本地 ASR 时请在 `NO_PROXY` 里加上 `127.0.0.1,localhost`——Bun 对显式 `proxy` 参数同样遵守 `NO_PROXY`。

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
- 长回复按 Telegram 4096 字符上限拆分
- 发出去的文件通过 `telegram_attach` 发送

## 许可

MIT
