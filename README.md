# koishi-plugin-cs2-update-log

[![Github](https://img.shields.io/badge/-Github-000?style=flat&logo=Github&logoColor=white)](https://github.com/BestBcz/koishi-cs2-update-log)
[![npm](https://img.shields.io/npm/v/koishi-plugin-cs2-update-log?style=flat&color=DB4527)](https://www.npmjs.com/package/koishi-plugin-cs2-update-log)
[![KoishiForum](https://img.shields.io/badge/Forum-Koishi?style=flat-square&label=Koishi&color=8029F2
)](https://forum.koishi.xyz/t/topic/12652)

[Koishi QQ 机器人](https://koishi.chat/) 插件，用于轮询 CS2 官方公告流，按 `gid` 判重后将官方更新日志或官方公告推送到指定群。

## 功能

- 使用RSS拉取 `CS2` 的更新公告。
- 默认每 30 秒轮询一次。
- 首次启动默认只记录历史 `gid`，不推送历史内容。
- 发送前持久化每条新闻、每个目标的尝试记录；同一目标不会因发送报错而在下一次轮询或重启后自动重发。
- 自动分类：
  - 标题包含 `Counter-Strike 2 Update` / `Release Notes`
  - 或正文包含 `[MAPS]`、`[GAMEPLAY]`、`[MISC]`、`[AUDIO]`、`[ITEMS]`、`[WORKSHOP]`、`[PREMIER]` 等更新分区
- 支持图文消息推送或 Puppeteer 深色长图卡片推送，自动保留公告正文中的原文图片及顺序。
- 长图配图按原始比例展示，搭配独立图框、圆角和原文图片说明；截图前等待图片加载，加载失败时保留查看原文的提示。
- 翻译时保护配图占位，避免图片地址被修改或图片被遗漏。
- 支持 OpenAI-compatible Chat Completions API 翻译。
- 优秀的发现速度和推送速度。
- 缓存系统 ，减少连续推送的开销。
- 提供 `cs2log.check`、`cs2log.push` 与 `cs2log.test` 命令。

## 配置要点

- `targets` 必须配置目标 QQ 群，其中 `channelId` 一般填写群号。
- `picture` 开启后，请在 Koishi 中安装并启用 [`koishi-plugin-puppeteer`](https://www.npmjs.com/package/koishi-plugin-puppeteer/v/3.9.0)（`^3.9.0`），并确保运行环境有 Chrome 或 Chromium。使用旧版 `@koishijs/plugin-puppeteer` 的用户可停用旧插件并启用新版。公告长图直接使用 `puppeteer` 浏览器服务，`koishi-plugin-screenshot` 的网页截图命令可按需另装。
- `picture` 开启时，原文图片直接排入公告长图；关闭或截图失败时，按正文顺序发送文字和原文图片。图片加载最多等待 12 秒，失败不会阻止正文推送。
- `trans` 开启后需要填写 `translateApiKey`；默认接口是 OpenAI Chat Completions 格式，可按你的服务商修改 `translateApiEndpoint` 和 `translateModel`。AI 翻译请求超时时间为 90 秒。
- `stateFile` 所在目录必须可写；发送记录无法保存时会取消本次推送，恢复可写后再尝试。旧版只含 `gids` 的 state 文件可直接沿用，请勿为升级删除该文件。
- OneBot 等适配器可能在消息实际送达后仍返回错误（例如 `code=1200`），因此一旦调用发送接口，无论报错或未返回消息 ID，都不会自动重试该新闻。若确认漏发，可在目标群使用 `cs2log.test` 手动推送最近 2 条新闻。机器人离线、尚未调用发送接口时仍会等待上线再推送。

## 命令

- `cs2log.check`：查看最近 5 条新闻的分类结果。
- `cs2log.push`：手动检查并推送新内容。
- `cs2log.test`：在输入该指令的当前群测试推送最近 2 条新闻。

## 示例
<img width="673" height="981" alt="367edde18a4814d125054ada25783c1c" src="https://github.com/user-attachments/assets/fa30d1f8-0783-4bab-93ef-fd06bcab9132" />

<img width="1464" height="3530" alt="e1553dcf3a93c114dbc7d7a85c54a242" src="https://github.com/user-attachments/assets/066eb488-7c1f-4dc3-8b88-b4e311dff7b0" />



