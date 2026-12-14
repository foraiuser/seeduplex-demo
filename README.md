# Seeduplex 本地实时语音 Demo

本地网页通过后端代理连接豆包实时语音模型 3.0 全双工 API：

```text
wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue
```

## 当前配置

- 模型：`1.2.6.1`
- 默认音色：`zh_female_xiaohe_uranus_bigtts`（小何 2.0，官方音色）
- 输入：16kHz、单声道、PCM16；浏览器按 20ms 切帧，HTTP 上传合并至最多 100ms
- 输出：24kHz、单声道、PCM16
- API Key：保存在 `~/.seeduplex-demo/config.json`，不进入网页源码

## 启动

首次运行安装依赖（实时 WebSocket 由 `websockets` 管理）：

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

```bash
.venv/bin/python server.py serve --host 127.0.0.1 --port 8765
```

打开：

```text
http://127.0.0.1:8765
```

实时对话首次使用需允许浏览器访问麦克风。指定文字播报不需要开启麦克风。

## 配置

```bash
python3 server.py config \
  --api-key '<X-Api-Key>' \
  --voice 'zh_female_xiaohe_uranus_bigtts' \
  --instructions '你是一个友好、自然、简洁的中文语音助手。'
```

配置文件默认位于 `~/.seeduplex-demo/config.json`，可用环境变量
`SEEDUPLEX_DEMO_HOME` 指定其他目录。

## 功能

- 全双工麦克风输入和语音回复。
- 同一个全双工语音模型在会话内提供实时转写旁路和回复文本展示；转写只是
  模型侧 side-channel，不存在独立 ASR 服务、二次识别链路或“先 ASR 再对话”的串联。
- 输入转写的 `delta` 是当前完整候选文本，允许回改，页面按 `item_id` 更新对应
  语句；`completed.text` 覆盖最终结果。`content_index` 的变化不用于追加文字。
- 用户开始说话时自动打断正在播放的回答。
- 浏览器本地插话检测默认开启：AI 播报时检测到超过噪声门限的连续人声 180ms，
  不等待服务端 ASR 首字事件，立即停止所有本地播放节点并发送 `response.cancel`。
- 服务端收到 `response.canceled` 后，会临时更新系统提示词，明确告诉模型“上一轮回答被
  用户中途打断、用户没有听完”；下一轮回答完成后自动恢复普通提示词。
- 本地自动判停：检测到真实说话后，连续静音默认 900ms 自动提交。
- 判停后发送 `input_audio_mute.commit` 保持全双工会话存活；恢复采集前发送
  `input_audio_unmute.commit`，避免工具检索期间因上行断流导致连接超时。
- 噪声门限可调，并根据环境底噪动态抬高门限。
- 最长单轮默认 15 秒，即使持续噪声也会兜底强制判停。
- 手动强制判停、打断回答、关闭麦克风。
- 指定文本即时播报：输入文字点击“立即播报”即可自动建立文字播报会话，无需先开启
  实时对话或授予麦克风权限。播报期间暂停麦克风上行，播放结束后恢复原对话状态。
  正在播报时可点击“停止播报”，再提交下一段文字；停止不会销毁播放上下文。
- 可填写 Dialog ID 接续服务端历史对话。

## 豆包搜索

页面“联网搜索”通过 Seeduplex 原生 Function Calling 的 `web_search` 调用豆包搜索
官方 API，默认开启。网页搜索返回最多 5 条标题、摘要、发布时间及来源链接，页面展示
可点击出处，并由同一个语音模型继续回答。

接口遵循火山官方 MCP 源码：
`https://open.feedcoopapi.com/search_api/web_search`，Bearer 认证，Query / Count / SearchType
请求格式。搜索失败明确报错，不回退到其他搜索引擎。

凭据优先读取 `ASK_ECHO_SEARCH_INFINITY_API_KEY` 或 `WEB_SEARCH_API_KEY` 环境变量；
未设置时，读取现有 `~/.arkcli/config.yaml` 中的 Agent Plan profile Key。
可用 `SEEDUPLEX_DOUBAO_PROFILE` 指定 profile；不复制密钥到本项目或浏览器，不改变
ArkCLI 的默认 profile。语音 Key 和搜索 Key 是不同凭据，不能互换。

API 搜索费用与用量遵循现有豆包搜索 / Agent Plan 账号权益。搜索时间不等于文章
发布时间；资料不足时须说明。可在开始会话前关闭“联网搜索”。

官方接口文档：https://www.volcengine.com/docs/87772/2272953
官方 MCP：https://github.com/volcengine/mcp-server/tree/main/server/mcp_server_askecho_search_infinity

## 安全说明

- 服务仅绑定 `127.0.0.1`，默认不对局域网开放。
- HTTP API 校验 Host 和 Origin，拒绝外部网站或 DNS 重绑定页面操作本机会话。
- API Key 只由本地后端读取，不返回完整值，不写入浏览器或 localStorage。
- 后端默认校验上游 WebSocket 的 TLS 证书，检查证书链是否受信任、证书是否在
  有效期内，以及证书是否匹配 `openspeech.bytedance.com`。这用于确认语音服务端
  身份，保护连接时传递的 API Key 和对话数据。
- 如遇“语音 TLS 证书验证失败”，请检查系统时间并安装 Python 所需的根证书。
  macOS 使用 python.org 安装的 Python 时，可运行对应版本目录中的
  `Install Certificates.command`（例如 `/Applications/Python 3.11/Install Certificates.command`）。
  仅在了解风险且需要临时排查时，运行 `python3 server.py config --insecure`
  显式关闭校验；用 `python3 server.py config --secure` 恢复，然后重启服务。
  已有配置若明确设置了 `insecure: true`，会继续按该配置运行，不会自动降级校验。

## 连接稳定性与排查

- 每个浏览器会话有独立且可取消的音频队列；超过 1 秒的待发送音频会明确停止会话，
  避免无限积压造成延迟或把旧音频发到新会话。
- 判停前先发送本次采集的尾部音频，再发送 commit；服务端将 commit/mute 作为
  一个连续操作，恢复采集时先 unmute。
- 5 秒未收到音频时，后端发送 `input_audio_mute.commit`，下次收到真实音频时自动
  unmute；不生成伪造的静音音频。WebSocket 每 20 秒发送协议 ping。
- WebSocket 的读写、协议 ping 和关闭帧都在同一个 asyncio 线程内由 `websockets`
  管理，HTTP 线程不再并发操作同一个 TLS socket。
- SSE 每 5 秒有心跳；临时网络中断会取消旧上传，保留麦克风和播放上下文，并使用原
  Dialog ID 自动续接。连续失败最多重试 3 次（0.5 / 1.5 / 3 秒退避），连接稳定 30 秒
  后重置计数；结束会话会取消重连，静音状态也会保留。
- 权限、参数、证书或协议错误不自动重试。网络中断期间尚未传完的话需要重新说；
  自动续接不会重复提交旧音频。
- 转写开始事件可能延迟到回答之后，不能据此取消声音；只有真实本地插话检测、
  手动打断或上游 `response.canceled` 会停止播放。
- 麦克风权限先于上游建连；权限拒绝不会创建遗留会话。上游建连失败、事件连接断开
  或会话关闭都会释放对应资源；没有事件订阅的新会话在 30 秒后关闭。
- 上游主动关闭时保留 close code/reason 和服务端 log ID。仅凭“连接已关闭”不能判断
  一定是无音频超时，需结合上游 error 事件。

回归检查：

```bash
.venv/bin/python -m unittest discover -s tests -v
node --test tests/browser_regressions.cjs
node --check static/app.js
```

## 自动判停建议

- 安静室内：噪声门限 `0.015～0.025`，静音 `700～1000ms`。
- 普通办公室：门限 `0.025～0.04`，静音 `900～1400ms`。
- 嘈杂环境：门限 `0.04～0.07`，静音 `1200～2000ms`。
- 如果尾字被截断，提高静音时长；如果噪声一直被当作说话，提高噪声门限。
- 插话不灵敏时降低“插话持续”；扬声器回声导致误打断时调高到 400～600ms，
  或使用耳机。

## 中断语义

`response.cancel` 本身只取消正在生成和播报的回答，并不会告诉模型用户实际听到了多少。
Demo 在取消确认后额外发送 `session.update`，加入一条临时对话状态：

```text
上一轮回答被用户中途打断，用户没有听完。
下一轮优先回答用户新问题，不要默认从中断处继续。
```

事件流中会显示：

```text
✓ 服务端已确认打断
✓ 模型已获知上一轮回答被用户打断
```
