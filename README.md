# koishi-plugin-cs2-update-log

[![Github](https://img.shields.io/badge/-Github-000?style=flat&logo=Github&logoColor=white)](https://github.com/BestBcz/koishi-cs2-update-log)
[![npm](https://img.shields.io/npm/v/koishi-plugin-cs2-update-log?style=flat&color=DB4527)](https://www.npmjs.com/package/koishi-plugin-cs2-update-log)
[![KoishiForum](https://img.shields.io/badge/Forum-Koishi?style=flat-square&label=Koishi&color=8029F2
)](https://forum.koishi.xyz/t/topic/12652)

[Koishi QQ 机器人](https://koishi.chat/) 插件，用于轮询 CS2 官方公告流，按 `gid` 判重后将官方更新日志或官方公告推送到指定群。

## 功能

- 默认每 30 秒通过 RSS 拉取 CS2 官方公告。
- 各群可以独立启停。默认在线机器人先推送，离线机器人上线后补发。
- 首次启动默认只记录历史 `gid`，不推送历史内容。
- 发送前持久化每条新闻、每个目标的尝试记录；同一目标不会因发送报错而在下一次轮询或重启后自动重发。
- 自动分类：
  - 标题包含 `Counter-Strike 2 Update` / `Release Notes`
  - 或正文包含 `[MAPS]`、`[GAMEPLAY]`、`[MISC]`、`[AUDIO]`、`[ITEMS]`、`[WORKSHOP]`、`[PREMIER]` 等更新分区
- 支持图文消息推送或 Puppeteer 深色长图卡片推送，自动保留公告正文中的原文图片及顺序。
- 长图配图按原始比例展示，搭配独立图框、圆角和原文图片说明；截图前等待图片加载，加载失败时保留查看原文的提示。
- 翻译时保护配图占位，避免图片地址被修改或图片被遗漏。
- 翻译和按需生成的 AI 新闻摘要可使用 OpenAI 兼容接口或 Anthropic Messages 接口，支持主备切换。
- 相同内容的并发翻译或摘要共用一次请求。成功结果会缓存，缓存每 5 分钟清理一次。

## 配置要点

- 在 `targets` 表格里为每个群添加一行。`channelId` 填群号，有多个机器人时建议同时填写 `selfId`。留空时使用该平台第一个在线机器人。
- 每行的 `enabled` 默认开启，旧配置无需补填。停用或移除目标后，插件下次检查时会清除该目标的待发记录。没有启用的目标时暂停轮询推送。
- `allowPartialPush` 默认开启。插件按公告记录尚未调用发送接口的离线目标，机器人上线或下次检查时补发。关闭此选项后，自动和手动推送都会等待所有启用的目标机器人在线。
- `enableQuote` 和 `enableWaitingHint` 默认开启。命令回复会引用触发消息，处理期间显示等待提示，结束后尝试撤回。平台不支持撤回时，提示可能保留。自动推送不引用消息。
- `picture` 开启后，请在 Koishi 中安装并启用 [`koishi-plugin-puppeteer`](https://www.npmjs.com/package/koishi-plugin-puppeteer/v/3.9.0)（`^3.9.0`），并确保运行环境有 Chrome 或 Chromium。使用旧版 `@koishijs/plugin-puppeteer` 的用户可停用旧插件并启用新版。公告长图直接使用 `puppeteer` 浏览器服务，`koishi-plugin-screenshot` 的网页截图命令可按需另装。
- `picture` 开启时，原文图片直接排入公告长图；关闭或截图失败时，按正文顺序发送文字和原文图片。图片加载最多等待 12 秒，失败不会阻止正文推送。
- `stateFile` 所在目录必须可写。发送记录无法保存时会取消本次发送，恢复可写后再尝试。旧版状态文件可直接沿用，请勿为升级删除该文件。离线队列会保存公告正文和待发目标，重启后仍可补发，最多保留 100 条待发公告，超过时淘汰最早的一条。
- OneBot 等适配器可能在消息实际送达后仍返回错误（例如 `code=1200`），因此一旦调用发送接口，无论报错或未返回消息 ID，都不会自动重试该新闻。若确认漏发，可在目标群使用 `cs2log.test` 手动推送最近 2 条新闻。机器人离线、尚未调用发送接口时仍会等待上线再推送。

## AI 设置

`trans` 控制公告翻译，`enableAiSummary` 控制摘要命令，默认都关闭。可以单独启用摘要。启用后，对应的公告内容会发送至你配置的 AI 服务，可能产生费用。

| 配置项 | 主接口 | 备用接口 |
| --- | --- | --- |
| 协议 | `translateApiFormat` | `translateBackupApiFormat` |
| 地址 | `translateApiEndpoint` | `translateBackupApiEndpoint` |
| 密钥 | `translateApiKey` | `translateBackupApiKey` |
| 模型 | `translateModel` | `translateBackupModel` |

- 主备接口可分别选择 `openai`（默认）或 `anthropic`。切换协议时请同时设置对应的地址、密钥和模型。
- 地址可填服务根地址、带 `/v1` 的基础地址或完整端点。插件会按协议补全 `/v1/chat/completions` 或 `/v1/messages`，保留已有路径前缀和查询参数。
- 填齐备用地址、密钥和模型后，主接口请求失败、返回无效内容或输出被截断时会切换到备用接口。全部失败时翻译保留原文，摘要命令返回失败原因。
- `translateTimeout` 和 `summaryTimeout` 分别控制每次翻译和摘要请求的超时时间，默认均为 90 秒。重试和切换备用接口会增加总等待时间。`aiMaxTokens` 默认 8192，请按模型支持的输出上限调整。

## 命令

- `cs2log.check`：查看最近 5 条新闻的分类结果。
- `cs2log.push` 检查并推送新内容和待发公告，报告确认发送、结果未知及等待上线的次数。每条公告向每个目标发送计一次。
- `cs2log.test` 在当前会话测试推送最近最多 2 条新闻，不写入自动推送记录。
- `cs2log.ai` 仅在当前会话总结最近最多 5 条新闻，实际条数也受 `count` 限制。摘要附来源标题，`appendLink` 控制原文链接。开启 `picture` 后优先使用长图，截图失败时回退到文字。摘要不会触发群发或改变推送记录。

## 示例
<img width="673" height="981" alt="367edde18a4814d125054ada25783c1c" src="https://github.com/user-attachments/assets/fa30d1f8-0783-4bab-93ef-fd06bcab9132" />

<img width="1464" height="3530" alt="e1553dcf3a93c114dbc7d7a85c54a242" src="https://github.com/user-attachments/assets/066eb488-7c1f-4dc3-8b88-b4e311dff7b0" />



