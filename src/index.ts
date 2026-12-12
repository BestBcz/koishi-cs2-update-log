import { type Bot, Context, h, Schema, type Session, Universal } from 'koishi'
import { XMLParser } from 'fast-xml-parser'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createAi, type ApiFormat } from './ai'
import { articleToMessage, decodeHtmlEntities, prepareArticle, renderArticleMarkdown, restoreArticleImages } from './article'

export const name = 'cs2-update-log'

export const inject = {
  required: ['http'],
  optional: ['puppeteer'],
}

const APP_ID = 730
const STEAM_FASTLY_RSS_URL = `https://store.fastly.steamstatic.com/feeds/news/app/${APP_ID}/`
const STEAM_STORE_RSS_URL = `https://store.steampowered.com/feeds/news/app/${APP_ID}/`
const STATE_LIMIT = 1000
const RSS_LIST_CACHE_TTL_MS = 3 * 1000
const RSS_CACHE_BUCKET_MS = 30 * 1000
const RSS_REQUEST_TIMEOUT_MS = 8 * 1000
const RUNTIME_CACHE_CLEAR_INTERVAL_MS = 5 * 60 * 1000
const PENDING_LIMIT = 100
const ARTICLE_IMAGE_TIMEOUT_MS = 12 * 1000
const ASSET_DIR = path.resolve(__dirname, '..', 'assets')
const BRAND_LOGO_PATH = path.join(ASSET_DIR, 'brand-logo.png')
const GITHUB_QRCODE_PATH = path.join(ASSET_DIR, 'github-qrcode.png')

const loggerName = 'cs2-update-log'

const categoryLabels = { update: 'CS2 官方更新日志', announcement: 'CS2 官方公告', summary: 'AI 新闻摘要' }
type NewsCategory = keyof typeof categoryLabels

interface SteamNewsItem {
  gid: string
  title: string
  url?: string
  author?: string
  content: string
  date: number
}

interface RssFeed {
  rss?: {
    channel?: {
      item?: RssItem | RssItem[]
    }
  }
}

interface RssItem {
  title?: XmlText
  description?: XmlText
  link?: XmlText
  guid?: XmlText
  pubDate?: XmlText
}

type XmlText = string | number | {
  '#text'?: string | number
}

interface ClassifiedNews {
  item: SteamNewsItem
  category: NewsCategory
}

interface PendingDelivery {
  item: SteamNewsItem
  targets: string[]
}

interface StateFile {
  initialized?: boolean
  gids?: string[]
  attemptedTargets?: Record<string, string[]>
  pendingDeliveries?: Record<string, PendingDelivery>
  updatedAt?: string
}

interface TargetConfig {
  enabled?: boolean
  platform: string
  selfId?: string
  channelId: string
  guildId?: string
}

interface RuntimeCache {
  rssFetchedAt: number
  rssItems: SteamNewsItem[]
  newsByGid: Map<string, SteamNewsItem>
  cardImages: Map<string, Buffer>
  assetDataUris: Map<string, string>
}

interface CardAssets {
  brandLogoDataUri: string
  githubQrDataUri: string
}

export interface Config {
  interval: number
  count: number
  iceqRssBaseUrl: string
  stateFile: string
  pushOnFirstRun: boolean
  targets: TargetConfig[]
  brandName: string
  siteName: string
  author: string
  picture: boolean
  appendLink: boolean
  trans: boolean
  translateApiKey: string
  translateApiEndpoint: string
  translateModel: string
  translateBackupApiKey: string
  translateBackupApiEndpoint: string
  translateBackupModel: string
  translatePrompt: string
  translateApiFormat?: ApiFormat
  translateBackupApiFormat?: ApiFormat
  translateTimeout?: number
  summaryTimeout?: number
  aiMaxTokens?: number
  enableAiSummary?: boolean
  enableWaitingHint?: boolean
  enableQuote?: boolean
  allowPartialPush?: boolean
}

const apiFormat = () => Schema.union([
  Schema.const('openai').description('OpenAI Chat Completions'),
  Schema.const('anthropic').description('Anthropic Messages'),
]).default('openai')

export const Config: Schema<Config> = Schema.object({
  interval: Schema.number().min(5).step(1).default(30).description('轮询间隔，单位：秒。'),
  count: Schema.number().min(1).max(100).step(1).default(5).description('每次从 RSS 新闻源读取的新闻数量。'),
  iceqRssBaseUrl: Schema.string().default('https://ghproxy.vip/https://raw.githubusercontent.com/IceQ1337/CS-RSS-Feed/master/feeds').description('IceQ1337/CS-RSS-Feed 的 RSS 镜像目录。Fastly RSS 不可用时读取该目录下的英文 news 与 updates feed。'),
  stateFile: Schema.string().default('.koishi-cs2-update-log.json').description('本地 gid 判重文件路径。相对路径会基于 Koishi 启动目录解析。'),
  pushOnFirstRun: Schema.boolean().default(false).description('首次启动时是否推送历史内容。默认关闭，避免刷屏。'),
  targets: Schema.array(Schema.object({
    enabled: Schema.boolean().default(true).description('启用此推送目标。'),
    platform: Schema.string().default('onebot').description('目标平台，例如 onebot。'),
    selfId: Schema.string().description('机器人账号 ID。留空时使用该平台第一个可用机器人。'),
    channelId: Schema.string().required().description('目标频道或 QQ 群号。'),
    guildId: Schema.string().description('可选群组 ID。标准 bot.sendMessage 只使用 channelId，此字段用于记录配置语义。'),
  })).role('table').default([]).description('推送目标列表。'),
  allowPartialPush: Schema.boolean().default(true).description('在线目标先推送，离线目标上线后补发。关闭时等待所有启用的机器人在线。'),
  enableQuote: Schema.boolean().default(true).description('命令回复引用触发消息，自动推送不受影响。'),
  enableWaitingHint: Schema.boolean().default(true).description('命令处理期间显示等待提示，结束时尝试撤回。'),
  brandName: Schema.string().default('CS2 update').description('图片顶部品牌名。'),
  siteName: Schema.string().default('Github仓库').description('图片底部站点名。'),
  author: Schema.string().default('BestBcz').description('图片底部显示的作者名。'),
  picture: Schema.boolean().default(true).description('使用 koishi-plugin-puppeteer 生成长图。关闭后推送文字与原文图片。'),
  appendLink: Schema.boolean().default(true).description('图片或文本后是否附带 Steam 原文链接。'),
  trans: Schema.boolean().default(false).description('是否启用 AI 翻译。关闭时推送 Steam 返回的原文。'),
  enableAiSummary: Schema.boolean().default(false).description('启用 cs2log.ai，按需总结最近最多 5 条新闻，使用下方 AI 接口。'),
  translateApiFormat: apiFormat().description('主接口协议。'),
  translateApiKey: Schema.string().role('secret').description('主接口 API Key，翻译和摘要共用。'),
  translateApiEndpoint: Schema.string().default('https://api.openai.com/v1/chat/completions').description('主接口根地址、/v1 地址或完整端点。切换协议时请同步设置地址和模型。'),
  translateModel: Schema.string().default('gpt-4o-mini').description('AI 翻译模型名。'),
  translateBackupApiFormat: apiFormat().description('备用接口协议。'),
  translateBackupApiKey: Schema.string().role('secret').default('').description('备用 API Key。与备用地址、模型同时填写后启用。'),
  translateBackupApiEndpoint: Schema.string().default('').description('备用接口根地址、/v1 地址或完整端点。主接口失败后自动调用。'),
  translateBackupModel: Schema.string().default('').description('备用 AI 翻译模型名。'),
  translateTimeout: Schema.number().min(1).max(600).step(1).default(90).description('翻译单次请求超时秒数。'),
  summaryTimeout: Schema.number().min(1).max(600).step(1).default(90).description('摘要单次请求超时秒数。'),
  aiMaxTokens: Schema.number().min(1).max(131072).step(1).default(8192).description('AI 请求的输出 token 上限，按模型能力设置。'),
  translatePrompt: Schema.string().role('textarea').default('你是一个专业的游戏公告翻译助手。请将 CS2 Steam 官方公告翻译为简体中文，保留 Markdown 结构、更新分区、列表、粗体、行内代码和代码块，不要添加原文没有的解释。').description('AI 翻译系统提示词。'),
})

const rssParser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  processEntities: false,
  trimValues: true,
})

const updateTitlePattern = /\b(?:Counter-Strike 2 Update|Release Notes)\b/i
const updateSectionPattern = /^\s*\[\s*(MAPS|GAMEPLAY|MISC|AUDIO|ITEMS|WORKSHOP|PREMIER|GRAPHICS|ANIMATION|UI|SOUND|INPUT|NETWORKING|MATCHMAKING|ARMORY|ENGINE|MAP SCRIPTING)\s*\]\s*$/gim
const updateSectionInlinePattern = /\[\s*(?:MAPS|GAMEPLAY|MISC|AUDIO|ITEMS|WORKSHOP|PREMIER|GRAPHICS|ANIMATION|UI|SOUND|INPUT|NETWORKING|MATCHMAKING|ARMORY|ENGINE|MAP SCRIPTING)\s*\]/i

export function apply(ctx: Context, config: Config) {
  const logger = ctx.logger(loggerName)
  const statePath = resolveStatePath(ctx, config.stateFile)
  const knownGids = new Set<string>()
  const attemptedTargets = new Map<string, Set<string>>()
  const pendingDeliveries = new Map<string, PendingDelivery>()
  const ai = createAi(ctx, config)
  const cache: RuntimeCache = {
    rssFetchedAt: 0,
    rssItems: [],
    newsByGid: new Map(),
    cardImages: new Map(),
    assetDataUris: new Map(),
  }
  let stateInitialized = false
  let stateNeedsRetry = false
  let polling = false
  let appReady = false
  let stateLoadPromise: Promise<void> | undefined

  function clearRuntimeCache(reason: string) {
    cache.rssFetchedAt = 0
    cache.rssItems = []
    cache.newsByGid.clear()
    ai.clearCache()
    cache.cardImages.clear()
    cache.assetDataUris.clear()
    logger.info('已清理运行时缓存：%s', reason)
  }

  async function loadState() {
    try {
      const raw = await fs.readFile(statePath, 'utf8')
      const parsed = JSON.parse(raw) as StateFile
      for (const gid of parsed.gids || []) {
        if (gid) knownGids.add(String(gid))
      }
      for (const [gid, targets] of Object.entries(parsed.attemptedTargets || {})) {
        if (Array.isArray(targets)) {
          attemptedTargets.set(gid, new Set(targets.filter((target) => typeof target === 'string')))
        }
      }
      for (const [gid, entry] of Object.entries(parsed.pendingDeliveries || {})) {
        if (entry?.item?.gid === gid && Array.isArray(entry.targets) && !knownGids.has(gid)) {
          pendingDeliveries.set(gid, entry)
        }
      }
      stateInitialized = !!parsed.initialized
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return
      logger.warn('读取 state 文件失败，将按首次启动处理：%s', formatError(error))
    }
  }

  async function saveState(recentItems: SteamNewsItem[]) {
    try {
      const recentGids = recentItems
        .map((item) => item.gid)
        .filter((gid) => gid && knownGids.has(gid))
      const recentSet = new Set(recentGids)
      const gids = [
        ...recentGids,
        ...Array.from(knownGids).filter((gid) => !recentSet.has(gid)),
      ].slice(0, STATE_LIMIT)

      await fs.mkdir(path.dirname(statePath), { recursive: true })
      const pendingAttempts = Object.fromEntries(
        Array.from(attemptedTargets)
          .filter(([gid]) => !knownGids.has(gid))
          .map(([gid, targets]) => [gid, Array.from(targets)]),
      )
      // Replace the file atomically so an interrupted write cannot erase deduplication state.
      const tempPath = `${statePath}.tmp`
      await fs.writeFile(tempPath, `${JSON.stringify({
        initialized: true,
        gids,
        attemptedTargets: pendingAttempts,
        pendingDeliveries: Object.fromEntries(pendingDeliveries),
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8')
      await fs.rename(tempPath, statePath)

      knownGids.clear()
      for (const gid of gids) knownGids.add(gid)
      for (const gid of attemptedTargets.keys()) {
        if (knownGids.has(gid)) attemptedTargets.delete(gid)
      }
      stateInitialized = true
      stateNeedsRetry = false
      return true
    } catch (error) {
      stateNeedsRetry = true
      logger.error('写入 state 文件失败：%s', formatError(error))
      return false
    }
  }

  async function fetchNews(): Promise<SteamNewsItem[]> {
    try {
      if (cache.rssItems.length && Date.now() - cache.rssFetchedAt < RSS_LIST_CACHE_TTL_MS) {
        logger.debug('使用 RSS 短时缓存：items=%d', cache.rssItems.length)
        return cache.rssItems.slice(0, config.count)
      }

      const cacheBucket = Math.floor(Date.now() / RSS_CACHE_BUCKET_MS)
      const fastlyUrl = `${STEAM_FASTLY_RSS_URL}?l=english&_=${cacheBucket}`
      const storeUrl = `${STEAM_STORE_RSS_URL}?l=english&_=${cacheBucket}`

      let items: SteamNewsItem[]
      try {
        items = await fetchRssSource('Fastly RSS', fastlyUrl)
      } catch (fastlyError) {
        logger.warn('Fastly RSS 不可用，回退到 IceQ RSS：%s', formatError(fastlyError))
        try {
          items = await fetchIceqRssFeeds(cacheBucket)
        } catch (iceqError) {
          logger.warn('IceQ RSS 不可用，回退到 Store RSS：%s', formatError(iceqError))
          items = await fetchRssSource('Store RSS', storeUrl)
        }
      }

      const cachedItems = items.map((item) => {
        const cached = cache.newsByGid.get(item.gid)
        if (cached && cached.title === item.title && cached.content === item.content && cached.url === item.url && cached.date === item.date) {
          return cached
        }
        cache.newsByGid.set(item.gid, item)
        return item
      })

      cache.rssFetchedAt = Date.now()
      cache.rssItems = cachedItems

      return cachedItems.slice(0, config.count)
    } catch (error) {
      logger.error('拉取 Steam CS2 官方新闻失败：\n%s', formatError(error))
      return []
    }
  }

  async function fetchIceqRssFeeds(cacheBucket: number): Promise<SteamNewsItem[]> {
    const baseUrl = config.iceqRssBaseUrl.trim().replace(/\/+$/, '')
    if (!baseUrl) throw new Error('未配置 IceQ RSS 镜像目录')

    const [newsItems, updateItems] = await Promise.all([
      fetchRssSource('IceQ News RSS', `${baseUrl}/news-feed-en.xml?_=${cacheBucket}`),
      fetchRssSource('IceQ Updates RSS', `${baseUrl}/updates-feed-en.xml?_=${cacheBucket}`),
    ])

    const itemsByGid = new Map<string, SteamNewsItem>()
    for (const item of [...newsItems, ...updateItems]) {
      const current = itemsByGid.get(item.gid)
      if (!current || item.date > current.date) itemsByGid.set(item.gid, item)
    }

    return Array.from(itemsByGid.values()).sort((left, right) => right.date - left.date)
  }

  async function fetchRssSource(source: string, url: string): Promise<SteamNewsItem[]> {
    const startedAt = Date.now()
    try {
      const xml = await ctx.http.get<string>(url, {
        headers: {
          Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
          'User-Agent': 'koishi-plugin-cs2-update-log/2.2',
        },
        responseType: 'text',
        timeout: RSS_REQUEST_TIMEOUT_MS,
      })

      const parsed = rssParser.parse(xml) as RssFeed
      const rawItems = parsed.rss?.channel?.item
      const items = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : []

      const parsedItems = items
        .map((item) => parseRssItem(item, config.author))
        .filter((item): item is SteamNewsItem => !!item?.gid && !!item.title)

      if (!parsedItems.length) throw new Error('返回内容中没有有效新闻')
      logger.debug('%s 拉取成功：items=%d duration=%dms', source, parsedItems.length, Date.now() - startedAt)
      return parsedItems
    } catch (error) {
      logger.debug('%s 拉取失败：duration=%dms url=%s\n%s', source, Date.now() - startedAt, url, formatError(error))
      throw new Error(`${source} 拉取失败：${formatError(error)}`)
    }
  }

  function enabledTargets() {
    return config.targets.filter(target => target.enabled !== false)
  }

  function targetKey(target: TargetConfig) {
    return JSON.stringify([target.platform, target.selfId || '', target.channelId])
  }

  function resolveDeliveries(keys: string[], targets: Map<string, TargetConfig>, attempted: Set<string>) {
    const offline: string[] = []
    const online = new Map<string, { bot: Bot, channelId: string }>()
    for (const key of keys) {
      const target = targets.get(key)!
      const bot = findTargetBot(ctx, target)
      if (!bot) {
        offline.push(key)
        continue
      }
      const identity = JSON.stringify([bot.platform, bot.selfId, target.channelId])
      if (!attempted.has(identity)) online.set(identity, { bot, channelId: target.channelId })
    }
    return { online, offline }
  }

  async function pollAndPush(source: 'startup' | 'timer' | 'manual' | 'online') {
    if (!appReady) return '插件尚未准备好。'
    if (polling) return '已有 CS2 新闻检查任务正在执行，请稍后再试。'
    polling = true
    const notices = new Set<string>()
    const report = { confirmed: 0, uncertain: 0, waiting: 0 }
    try {
      await (stateLoadPromise ||= loadState())
      const targets = new Map(enabledTargets().map(target => [targetKey(target), target]))
      // A disabled or removed subscription must not acquire a backlog on re-enable.
      let changed = stateNeedsRetry
      for (const [gid, entry] of pendingDeliveries) {
        const remaining = entry.targets.filter(key => targets.has(key))
        if (remaining.length !== entry.targets.length || !remaining.length) changed = true
        entry.targets = remaining
        if (!remaining.length) {
          pendingDeliveries.delete(gid)
          knownGids.add(gid)
        }
      }
      if (changed && !await saveState([])) return '保存发送记录失败，请检查插件日志。'
      if (!targets.size) return '没有启用的推送目标。'
      if (config.allowPartialPush === false && [...targets.values()].some(target => !findTargetBot(ctx, target))) {
        return '目标机器人尚未全部在线，暂未执行推送。'
      }

      const items = await fetchNews()
      if (!items.length) notices.add('拉取 CS2 新闻失败，请检查插件日志。')
      const firstRun = !stateInitialized && !knownGids.size && !attemptedTargets.size && !pendingDeliveries.size
      if (items.length && firstRun && !config.pushOnFirstRun) {
        for (const item of items) knownGids.add(item.gid)
        return await saveState(items)
          ? '首次启动已记录历史新闻，未推送。'
          : '首次启动保存历史新闻失败，请检查插件日志。'
      }

      // Snapshot recipients once. A newly configured group should not receive another
      // group's old queue, even when a news item is no longer present in the RSS feed.
      for (const item of items.slice().reverse()) {
        if (knownGids.has(item.gid) || pendingDeliveries.has(item.gid)) continue
        pendingDeliveries.set(item.gid, { item, targets: [...targets.keys()] })
        changed = true
      }
      while (pendingDeliveries.size > PENDING_LIMIT) {
        const oldest = pendingDeliveries.keys().next().value!
        pendingDeliveries.delete(oldest)
        knownGids.add(oldest)
        logger.warn('离线补发队列已满，跳过最早的公告 gid=%s', oldest)
      }

      for (const [gid, entry] of pendingDeliveries) {
        const attempted = attemptedTargets.get(gid) || new Set<string>()
        let deliveries = resolveDeliveries(entry.targets, targets, attempted)
        let content: h.Fragment | undefined
        if (deliveries.online.size) {
          content = await buildNewsContent(classifyNews(entry.item), notices)
          // Translation or rendering can take long enough for bots to go offline.
          deliveries = resolveDeliveries(entry.targets, targets, attempted)
        }
        const { online, offline } = deliveries
        if (offline.length && config.allowPartialPush === false) {
          report.waiting += entry.targets.length
          continue
        }
        report.waiting += offline.length
        const previous = entry.targets
        entry.targets = offline
        if (offline.length !== previous.length) changed = true

        if (online.size && content) {
          // OneBot may deliver a message and still reject (e.g. code=1200).
          // Commit the attempts AND the remaining subscriptions before any send.
          for (const key of online.keys()) attempted.add(key)
          attemptedTargets.set(gid, attempted)
          if (!await saveState(items)) {
            entry.targets = previous
            for (const key of online.keys()) attempted.delete(key)
            if (!attempted.size) attemptedTargets.delete(gid)
            throw new Error(`无法保存发送记录，已取消推送：gid=${gid}`)
          }
          await Promise.all([...online.values()].map(async ({ bot, channelId }) => {
            try {
              const ids = await bot.sendMessage(channelId, content)
              if (ids?.length) {
                report.confirmed++
                return
              }
              logger.warn('channelId=%s 未返回消息 ID，gid=%s 不自动重试。', channelId, gid)
            } catch (error) {
              logger.error('channelId=%s 发送结果未知，gid=%s 不自动重试：%s', channelId, gid, formatError(error))
            }
            report.uncertain++
          }))
        }
        if (!entry.targets.length) {
          pendingDeliveries.delete(gid)
          knownGids.add(gid)
          changed = true
        }
      }
      if (changed && !await saveState(items)) notices.add('保存状态失败，请检查插件日志。')
    } catch (error) {
      logger.error('%s 检查并推送 CS2 新闻失败：%s', source, formatError(error))
      notices.add('检查或推送失败，请检查插件日志。')
    } finally {
      polling = false
    }
    const { confirmed, uncertain, waiting } = report
    if (confirmed || uncertain || waiting) {
      notices.add(`已确认发送 ${confirmed} 次，结果未知 ${uncertain} 次，等待上线 ${waiting} 次。`)
    }
    return [...notices].join('\n') || '没有发现新的 CS2 官方新闻。'
  }

  async function buildNewsContent(news: ClassifiedNews, notices: Set<string>) {
    const link = getNewsLink(news.item)
    const article = prepareArticle(news.item.content, link)
    const translated = await ai.translate(news.item.title, article.markdown)
    if (translated.notice) notices.add(translated.notice)
    const body = restoreArticleImages(translated.markdown, article)
    return renderOrFallbackText(news, translated.title, body, config.appendLink ? link : '', notices)
  }

  async function renderOrFallbackText(news: ClassifiedNews, title: string, bodyMarkdown: string, link: string, notices: Set<string>) {
    if (!config.picture) return buildTextMessage(news, title, bodyMarkdown, link)
    const puppeteer = (ctx as Context & { puppeteer?: PuppeteerService }).puppeteer
    if (!puppeteer?.page) {
      logger.warn('未检测到 puppeteer 服务，当前使用图文消息推送。')
      notices.add('未检测到 Puppeteer，已使用图文消息。')
      return buildTextMessage(news, title, bodyMarkdown, link)
    }

    try {
      const cacheKey = hashCacheKey('card-image', news.item.gid, news.category, config.brandName, config.siteName, config.author, title, bodyMarkdown)
      let png = cache.cardImages.get(cacheKey)
      if (!png) {
        png = await renderCard(puppeteer, news, title, bodyMarkdown)
        cache.cardImages.set(cacheKey, png)
      } else {
        logger.debug('使用长图缓存：gid=%s title=%s', news.item.gid, news.item.title)
      }

      const image = h.image(png, 'image/png')
      return link ? [image, h.text('\n' + link)] : image
    } catch (error) {
      logger.error('生成公告长图失败，将降级为图文消息推送：%s', formatError(error))
      notices.add('长图生成失败，已使用图文消息。')
      return buildTextMessage(news, title, bodyMarkdown, link)
    }
  }

  async function renderCard(puppeteer: PuppeteerService, news: ClassifiedNews, title: string, bodyMarkdown: string): Promise<Buffer> {
    const assets = await loadCardAssets()
    const html = buildCardHtml(news, title, bodyMarkdown, config, assets)
    const page = await puppeteer.page()

    try {
      if (page.setViewport) {
        await page.setViewport({
          width: 780,
          height: 1200,
          deviceScaleFactor: 2,
        })
      }

      await page.setContent(html, {
        waitUntil: 'domcontentloaded',
        timeout: ARTICLE_IMAGE_TIMEOUT_MS + 5000,
      })

      const failedImages = await page.evaluate(async (timeout: number) => {
        const failed: string[] = []
        await Promise.all(Array.from(document.images).map((image) => new Promise<void>((resolve) => {
          const source = image.currentSrc || image.src
          const finish = () => {
            clearTimeout(timer)
            image.removeEventListener('load', finish)
            image.removeEventListener('error', finish)
            const media = image.closest<HTMLElement>('.article-media')
            if (!image.complete || !image.naturalWidth) {
              if (media) {
                failed.push(source)
                media.classList.add('is-unavailable')
                media.querySelector('.media-unavailable')?.removeAttribute('hidden')
                image.removeAttribute('src')
              }
            } else if (media && (image.naturalHeight > image.naturalWidth * 1.2 || image.naturalWidth < 400)) {
              media.classList.add('is-compact')
              media.style.setProperty('--media-width', `${Math.min(image.naturalWidth, 480, 960 * image.naturalWidth / image.naturalHeight)}px`)
            }
            resolve()
          }
          const timer = setTimeout(finish, timeout)
          if (image.complete) finish()
          else {
            image.addEventListener('load', finish, { once: true })
            image.addEventListener('error', finish, { once: true })
          }
        })))
        await document.fonts?.ready
        return failed
      }, ARTICLE_IMAGE_TIMEOUT_MS)
      if (failedImages.length) logger.warn('公告中有 %d 张配图加载失败，已在卡片中显示原文提示。', failedImages.length)

      const card = await page.$('#card')
      if (!card) throw new Error('card element not found')

      const buffer = await card.screenshot({
        type: 'png',
        omitBackground: true,
      })

      return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    } finally {
      await page.close().catch(() => undefined)
    }
  }

  async function loadCardAssets(): Promise<CardAssets> {
    const [brandLogoDataUri, githubQrDataUri] = await Promise.all([
      loadAssetDataUri('brand-logo', BRAND_LOGO_PATH, 'image/png'),
      loadAssetDataUri('github-qrcode', GITHUB_QRCODE_PATH, 'image/png'),
    ])

    return {
      brandLogoDataUri,
      githubQrDataUri,
    }
  }

  async function loadAssetDataUri(cacheKey: string, filePath: string, mimeType: string) {
    const cached = cache.assetDataUris.get(cacheKey)
    if (cached) return cached

    try {
      const buffer = await fs.readFile(filePath)
      const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`
      cache.assetDataUris.set(cacheKey, dataUri)
      return dataUri
    } catch (error) {
      logger.error('读取卡片资源失败：path=%s\n%s', filePath, formatError(error))
      return ''
    }
  }

  function command(name: string, description: string, hint: string, action: (session?: Session) => Promise<h.Fragment>) {
    ctx.command(name, description).action(async ({ session } = {}) => {
      const quote = config.enableQuote !== false && session?.messageId ? h.quote(session.messageId) : undefined
      const reply = (body: h.Fragment) => quote ? [quote, ...h.normalize(body)] : body
      let hintId: string | undefined
      if (hint && config.enableWaitingHint !== false && session?.send) {
        try {
          hintId = (await session.send(reply(hint)))?.[0]
        } catch {
          logger.debug('当前会话无法发送等待提示。')
        }
      }
      try {
        return reply(await action(session))
      } catch (error) {
        logger.error('%s 执行失败：%s', name, formatError(error))
        return reply('命令执行失败，请检查插件日志。')
      } finally {
        if (hintId && session?.channelId) {
          try {
            await session.bot.deleteMessage(session.channelId, hintId)
          } catch {
            logger.debug('当前会话无法撤回等待提示。')
          }
        }
      }
    })
  }

  command('cs2log.check', '查看最近 5 条 CS2 官方公告分类结果', '正在检查 CS2 新闻…', async () => {
    const items = await fetchNews()
    if (!items.length) return '未能拉取 CS2 官方新闻，请检查插件日志。'
    return h.text(items.slice(0, 5).map((item, index) => {
      const category = classifyNews(item).category === 'update' ? '官方更新日志' : '官方公告'
      return [
        `${index + 1}. [${category}] ${item.title}`,
        `发布时间：${formatDate(item.date)}`,
        `gid：${item.gid}`,
        `链接：${getNewsLink(item)}`,
      ].join('\n')
    }).join('\n\n'))
  })

  command('cs2log.push', '手动检查并推送新的 CS2 官方公告', '正在检查推送目标和新公告…',
    () => pollAndPush('manual'))

  command('cs2log.test', '测试推送最近 2 条 CS2 官方新闻', '正在准备测试消息…', async session => {
    if (!session?.bot || !session.channelId) return '测试指令需要在可发送消息的会话中使用。'
    const items = (await fetchNews()).slice(0, 2).reverse()
    if (!items.length) return '未能拉取可测试的 CS2 官方新闻。'
    const notices = new Set<string>()
    for (const item of items) {
      const content = await buildNewsContent(classifyNews(item), notices)
      const quote = config.enableQuote !== false && session.messageId ? [h.quote(session.messageId)] : []
      await session.bot.sendMessage(session.channelId, [...quote, ...h.normalize(content)])
    }
    return [`已向当前会话触发 ${items.length} 条测试推送，不影响自动推送记录。`, ...notices].join('\n')
  })

  command('cs2log.ai', '总结最近最多 5 条 CS2 官方新闻', config.enableAiSummary ? '正在生成 CS2 新闻摘要…' : '', async () => {
    if (!config.enableAiSummary) return 'AI 摘要未开启，请先启用 enableAiSummary。'
    const items = (await fetchNews()).slice(0, 5)
    if (!items.length) return '未能拉取可供总结的 CS2 官方新闻。'
    const input = items.map(item => {
      const article = prepareArticle(item.content, getNewsLink(item))
      let body = article.markdown
      for (const image of article.images) body = body.replace(image.marker, '')
      return { title: item.title, date: formatDate(item.date), body }
    })
    const summary = await ai.summarize(JSON.stringify(input)).catch((error: Error) => error)
    if (summary instanceof Error) return `AI 摘要生成失败：${summary.message}。`
    const notices = new Set<string>()
    if (summary.notice) notices.add(summary.notice)
    const news: ClassifiedNews = {
      category: 'summary',
      item: { ...items[0], gid: items.map(item => item.gid).join('-'), author: 'AI 生成' },
    }
    const title = `近期 ${items.length} 条 ${summary.title}`
    const body = restoreArticleImages(summary.markdown, { markdown: '', images: [] })
    const content = await renderOrFallbackText(news, title, body, '', notices)
    const sources = items.map((item, index) =>
      `${index + 1}. ${item.title}${config.appendLink ? '\n' + getNewsLink(item) : ''}`)
    return [...h.normalize(content), h.text(['\n\n来源', ...sources, ...notices].join('\n'))]
  })

  ctx.on('ready', async () => {
    appReady = true
    await pollAndPush('startup')
  })

  ctx.on('bot-status-updated', async (bot) => {
    if (bot.status !== Universal.Status.ONLINE) return
    const matchesTarget = enabledTargets().some((target) => {
      if (target.platform && bot.platform !== target.platform) return false
      if (target.selfId && bot.selfId !== target.selfId) return false
      return true
    })
    if (!matchesTarget) return

    await pollAndPush('online')
  })

  ctx.setInterval(() => {
    void pollAndPush('timer')
  }, Math.max(5, config.interval) * 1000)

  ctx.setInterval(() => {
    clearRuntimeCache('short cache interval')
  }, RUNTIME_CACHE_CLEAR_INTERVAL_MS)
}

function classifyNews(item: SteamNewsItem): ClassifiedNews {
  const body = decodeHtmlEntities(item.content || '')
  const isUpdate = updateTitlePattern.test(item.title)
    || updateSectionPattern.test(body)
    || updateSectionInlinePattern.test(body)

  updateSectionPattern.lastIndex = 0

  return {
    item,
    category: isUpdate ? 'update' : 'announcement',
  }
}

function parseRssItem(item: RssItem, author: string): SteamNewsItem | null {
  const title = decodeHtmlEntities(readXmlText(item.title))
  const url = readXmlText(item.link)
  const guid = readXmlText(item.guid)
  const gid = extractNewsGid(guid) || extractNewsGid(url)
  if (!gid || !title) return null

  const pubDate = readXmlText(item.pubDate)
  const dateValue = Date.parse(pubDate)

  return {
    gid,
    title,
    url,
    author,
    content: readXmlText(item.description),
    date: Number.isFinite(dateValue) ? Math.floor(dateValue / 1000) : 0,
  }
}

function readXmlText(value: XmlText | undefined): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim()
  return String(value['#text'] ?? '').trim()
}

function extractNewsGid(value: string) {
  const normalized = value.trim()
  if (/^\d+$/.test(normalized)) return normalized
  return normalized.match(/\/(?:view|newsentry)\/(\d+)/)?.[1] || ''
}

function hashCacheKey(...parts: string[]) {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(part)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function buildTextMessage(news: ClassifiedNews, title: string, bodyMarkdown: string, link: string) {
  const categoryName = categoryLabels[news.category]
  const footer = [`${news.category === 'summary' ? '最近公告时间' : '发布时间'}：${formatDate(news.item.date)}`]
  if (news.item.author) footer.push(`作者：${news.item.author}`)
  if (link) footer.push(`原文：${link}`)
  return [
    h.text(`【${categoryName}】\n${title}\n\n`),
    ...articleToMessage(bodyMarkdown),
    h.text(`\n\n${footer.join('\n')}`),
  ]
}

function buildCardHtml(news: ClassifiedNews, title: string, bodyMarkdown: string, config: Config, assets: CardAssets): string {
  const categoryName = categoryLabels[news.category]
  const categoryTag = { update: 'UPDATE LOG', announcement: 'ANNOUNCEMENT', summary: 'AI SUMMARY' }[news.category]
  const rendered = renderArticleMarkdown(bodyMarkdown)
  const publishedAt = formatDate(news.item.date)
  const author = news.item.author || config.author

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
* {
  box-sizing: border-box;
}
html,
body {
  margin: 0;
  padding: 0;
  width: 780px;
  min-height: 100%;
  background: transparent;
  font-family: Inter, "HarmonyOS Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", Arial, sans-serif;
  color: #f7f9ff;
}
body {
  padding: 24px;
}
#card {
  width: 732px;
  overflow: hidden;
  border-radius: 24px;
  background:
    radial-gradient(circle at 88% 6%, rgba(58, 118, 255, 0.16), transparent 28%),
    radial-gradient(circle at 88% 92%, rgba(132, 66, 210, 0.16), transparent 30%),
    linear-gradient(180deg, #0a1224 0%, #070b15 54%, #070714 100%);
  border: 1px solid rgba(149, 177, 255, 0.11);
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.45);
  padding: 44px 48px 42px;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding-bottom: 28px;
  border-bottom: 1px solid rgba(170, 193, 255, 0.14);
}
.brand {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}
.avatar {
  display: grid;
  place-items: center;
  width: 54px;
  height: 54px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: linear-gradient(145deg, #1f2b44, #0e1424);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: inset 0 0 0 5px rgba(255, 255, 255, 0.03);
  font-size: 26px;
  overflow: hidden;
}
.avatar img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.brand-title {
  font-size: 21px;
  font-weight: 800;
  letter-spacing: 0;
  line-height: 1.1;
}
.brand-subtitle,
.category-subtitle {
  margin-top: 5px;
  color: #8f9bb6;
  font-size: 14px;
  line-height: 1.35;
}
.category {
  text-align: right;
  flex: 0 0 auto;
}
.category-title {
  color: #54a8ff;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0;
}
.headline {
  margin: 42px 0 28px;
  font-size: 34px;
  line-height: 1.28;
  font-weight: 900;
  letter-spacing: -0.5px;
  text-wrap: balance;
  color: #f8fbff;
}
.type-label {
  display: inline-flex;
  align-items: center;
  height: 28px;
  margin-bottom: 18px;
  padding: 0 11px;
  border-radius: 6px;
  background: rgba(74, 139, 255, 0.15);
  color: #8cbfff;
  border: 1px solid rgba(103, 159, 255, 0.22);
  font-size: 13px;
  font-weight: 700;
}
.content {
  color: #d9e1f2;
  font-size: 20px;
  line-height: 1.8;
  word-break: break-word;
}
.content h1,
.content h2,
.content h3 {
  margin: 34px 0 14px;
  line-height: 1.32;
  color: #ffffff;
  font-weight: 850;
  letter-spacing: 0;
}
.content h1 {
  font-size: 28px;
}
.content h2 {
  font-size: 25px;
  padding-left: 14px;
  border-left: 3px solid #69adff;
}
.content h3 {
  font-size: 22px;
}
.content p {
  margin: 0 0 18px;
}
.content > :first-child {
  margin-top: 0;
}
.content .media-paragraph {
  margin: 30px -16px 34px;
}
.article-media {
  display: block;
  margin: 24px 0;
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid rgba(170, 193, 230, 0.18);
  background: #0d1626;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.2);
  line-height: 0;
}
.media-paragraph > .article-media {
  margin: 0;
}
.content .article-media.is-compact {
  width: var(--media-width);
  max-width: 100%;
  margin-left: auto;
  margin-right: auto;
}
.article-image {
  display: block;
  width: 100%;
  max-width: 100%;
  height: auto;
  max-height: 960px;
  object-fit: contain;
}
.media-caption {
  display: block;
  padding: 12px 18px;
  border-top: 1px solid rgba(170, 193, 230, 0.12);
  color: #aebdd4;
  font-size: 14px;
  line-height: 1.6;
}
.media-unavailable {
  display: block;
  padding: 34px 20px;
  color: #aebdd4;
  font-size: 16px;
  line-height: 1.6;
  text-align: center;
}
.media-unavailable[hidden],
.is-unavailable .article-image {
  display: none;
}
.content strong {
  color: #ffffff;
  font-weight: 850;
}
.content a {
  color: #7bb6ff;
  text-decoration: none;
}
.content ul,
.content ol {
  margin: 8px 0 20px;
  padding-left: 28px;
}
.content li {
  margin: 8px 0;
}
.content code {
  display: inline-block;
  max-width: 100%;
  vertical-align: baseline;
  padding: 2px 8px 4px;
  border-radius: 5px;
  background: rgba(67, 96, 144, 0.56);
  color: #8bc5ff;
  font-family: "JetBrains Mono", Consolas, "Courier New", monospace;
  font-size: 0.78em;
  line-height: 1.45;
}
.content pre {
  margin: 22px 0 24px;
  padding: 22px 24px;
  border-radius: 8px;
  background: rgba(3, 8, 19, 0.72);
  border: 1px solid rgba(142, 171, 234, 0.18);
  overflow: hidden;
}
.content pre code {
  display: block;
  padding: 0;
  border-radius: 0;
  background: transparent;
  color: #d7e5ff;
  font-size: 16px;
  line-height: 1.65;
  white-space: pre-wrap;
}
.footer {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: 28px;
  margin-top: 42px;
  padding-top: 28px;
  border-top: 1px solid rgba(170, 193, 255, 0.14);
}
.published-label {
  color: #70809e;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.8px;
}
.published-time {
  margin-top: 8px;
  font-size: 29px;
  line-height: 1.1;
  font-weight: 900;
  color: #ffffff;
}
.site-wrap {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 14px;
  min-width: 230px;
}
.site {
  text-align: right;
  min-width: 160px;
}
.site-name {
  font-size: 17px;
  font-weight: 850;
  color: #ffffff;
}
.author {
  margin-top: 6px;
  color: #78b7ff;
  font-size: 14px;
}
.qr-code {
  display: block;
  width: 64px;
  height: 64px;
  flex: 0 0 auto;
  border-radius: 5px;
  background: #ffffff;
  object-fit: cover;
}
</style>
</head>
<body>
  <article id="card">
    <header class="topbar">
      <div class="brand">
        <div class="avatar">${assets.brandLogoDataUri ? `<img src="${assets.brandLogoDataUri}" alt="">` : 'CS'}</div>
        <div>
          <div class="brand-title">${escapeHtml(config.brandName)}</div>
          <div class="brand-subtitle">CS2 更新日志工具</div>
        </div>
      </div>
      <div class="category">
        <div class="category-title">${categoryTag}</div>
        <div class="category-subtitle">${escapeHtml(categoryName)}</div>
      </div>
    </header>
    <main>
      <h1 class="headline">${escapeHtml(title)}</h1>
      <div class="type-label">${escapeHtml(categoryName)}</div>
      <section class="content">${rendered}</section>
    </main>
    <footer class="footer">
      <div>
        <div class="published-label">${news.category === 'summary' ? 'LATEST NEWS' : 'PUBLISHED AT'}</div>
        <div class="published-time">${escapeHtml(publishedAt)}</div>
      </div>
      <div class="site-wrap">
        <div class="site">
          <div class="site-name">${escapeHtml(config.siteName)}</div>
          <div class="author">${escapeHtml(author)}</div>
        </div>
        ${assets.githubQrDataUri ? `<img class="qr-code" src="${assets.githubQrDataUri}" alt="">` : ''}
      </div>
    </footer>
  </article>
</body>
</html>`
}

function findTargetBot(ctx: Context, target: TargetConfig) {
  const bots = Array.from(ctx.bots || [])
  return bots.find((bot) => {
    if (bot.status !== Universal.Status.ONLINE) return false
    if (target.platform && bot.platform !== target.platform) return false
    if (target.selfId && bot.selfId !== target.selfId) return false
    return true
  })
}

function resolveStatePath(ctx: Context, stateFile: string) {
  if (path.isAbsolute(stateFile)) return stateFile
  const baseDir = typeof ctx.baseDir === 'string' ? ctx.baseDir : process.cwd()
  return path.resolve(baseDir, stateFile)
}

function getNewsLink(item: SteamNewsItem) {
  return item.url || `https://store.steampowered.com/news/app/${APP_ID}/view/${item.gid}`
}

function formatDate(timestamp: number) {
  if (!timestamp) return '未知'
  const date = new Date(timestamp * 1000)
  const pad = (value: number) => value.toString().padStart(2, '0')
  return [
    date.getFullYear(),
    '/',
    pad(date.getMonth() + 1),
    '/',
    pad(date.getDate()),
    ' ',
    pad(date.getHours()),
    ':',
    pad(date.getMinutes()),
  ].join('')
}

function escapeHtml(input: string) {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return !!error && typeof error === 'object' && 'code' in error
}

function formatError(error: unknown) {
  const lines: string[] = []
  appendErrorDetails(lines, error)
  return lines.join('\n')
}

function appendErrorDetails(lines: string[], error: unknown, label = 'error', depth = 0, seen = new Set<unknown>()) {
  if (error == null || typeof error !== 'object') {
    lines.push(`${label}: ${String(error)}`)
    return
  }

  if (seen.has(error)) {
    lines.push(`${label}: [Circular]`)
    return
  }

  seen.add(error)
  const record = error as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name : error instanceof Error ? error.name : 'Error'
  const message = typeof record.message === 'string' ? record.message : String(error)
  lines.push(`${label}: ${name}: ${message}`)

  const details = collectErrorDetails(record)
  if (details.length) lines.push(`${label} details: ${details.join(', ')}`)

  const stack = typeof record.stack === 'string' ? record.stack : ''
  const stackLines = stack.split(/\r?\n/).slice(1, 7).map((line) => line.trim()).filter(Boolean)
  if (stackLines.length) lines.push(`${label} stack:\n  ${stackLines.join('\n  ')}`)

  appendNestedObjectDetails(lines, record, 'request', label)
  appendNestedObjectDetails(lines, record, 'response', label)

  const cause = record.cause
  if (cause !== undefined && depth < 5) {
    appendErrorDetails(lines, cause, `${label}.cause`, depth + 1, seen)
  }
}

function collectErrorDetails(record: Record<string, unknown>) {
  const keys = [
    'code',
    'errno',
    'type',
    'syscall',
    'hostname',
    'host',
    'address',
    'port',
    'method',
    'url',
    'status',
    'statusCode',
    'statusText',
  ]

  const details: string[] = []
  for (const key of keys) {
    const value = record[key]
    if (value == null) continue
    const rendered = renderLogValue(value)
    if (rendered) details.push(`${key}=${rendered}`)
  }

  return details
}

function appendNestedObjectDetails(lines: string[], record: Record<string, unknown>, key: string, label: string) {
  const value = record[key]
  if (!value || typeof value !== 'object') return

  const details = collectErrorDetails(value as Record<string, unknown>)
  if (details.length) lines.push(`${label}.${key} details: ${details.join(', ')}`)
}

function renderLogValue(value: unknown) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return undefined
}

interface PuppeteerService {
  page(): Promise<PuppeteerPage>
}

interface PuppeteerPage {
  setViewport?(viewport: {
    width: number
    height: number
    deviceScaleFactor?: number
  }): Promise<void>
  setContent(html: string, options?: Record<string, unknown>): Promise<void>
  evaluate<T, A>(callback: (argument: A) => T | Promise<T>, argument: A): Promise<T>
  $(selector: string): Promise<PuppeteerElement | null>
  close(): Promise<void>
}

interface PuppeteerElement {
  screenshot(options?: Record<string, unknown>): Promise<Buffer | Uint8Array>
}
