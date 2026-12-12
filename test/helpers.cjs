const { promises: fs } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { format } = require('node:util')
const { Universal } = require('koishi')
const { apply } = require('../lib')

const GID = '694275728822244199'
const target = (channelId) => ({ platform: 'onebot', channelId })
const targetKey = (channelId) => JSON.stringify(['onebot', '12345', channelId])
const feed = (gid = GID) => `<rss><channel><item>
  <title>Counter-Strike 2 Update</title><guid>${gid}</guid>
  <link>https://store.steampowered.com/news/app/730/view/${gid}</link>
  <description>[MAPS] New map changes.</description>
  <pubDate>Fri, 23 Oct 2026 00:00:00 GMT</pubDate>
</item></channel></rss>`

async function createHarness(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs2-delivery-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const statePath = path.join(dir, 'state.json')
  if (options.state) await fs.writeFile(statePath, JSON.stringify(options.state))
  if (options.blockStateWrite) await fs.mkdir(statePath)
  const commands = new Map()
  const events = new Map()
  const timers = []
  const calls = []
  const logs = []
  const bot = {
    platform: 'onebot',
    selfId: '12345',
    status: options.offline ? Universal.Status.OFFLINE : Universal.Status.ONLINE,
    async sendMessage(channelId, content) {
      calls.push({ channelId, content })
      return options.send ? options.send(channelId, content, statePath) : [`message-${calls.length}`]
    },
  }
  const ctx = {
    baseDir: dir,
    bots: [bot, ...(options.extraBots || [])],
    http: {
      get: async () => options.feed ? options.feed() : feed(),
      post: async (...args) => options.translate(...args),
    },
    logger: () => Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [
      level, (...args) => logs.push({ level, message: format(...args) }),
    ])),
    command(name) {
      return { action(fn) { commands.set(name, fn) } }
    },
    on(name, fn) { events.set(name, fn) },
    setInterval(fn, interval) { timers.push({ fn, interval }) },
    puppeteer: options.puppeteer || {
      async page() {
        if (options.render) await options.render()
        return {
          setViewport: async () => {},
          setContent: async () => {},
          evaluate: async () => [],
          $: async () => ({ screenshot: async () => Buffer.from('test image') }),
          close: async () => {},
        }
      },
    },
  }
  apply(ctx, {
    interval: 60,
    count: 5,
    stateFile: 'state.json',
    targets: options.targets || [target('660710725')],
    pushOnFirstRun: options.pushOnFirstRun ?? true,
    picture: options.picture ?? false,
    appendLink: true,
    trans: options.trans ?? false,
    translateApiKey: 'test-key',
    translateApiEndpoint: 'https://translate.example.test/v1/chat/completions',
    translateModel: 'test-model',
    translatePrompt: 'Translate the announcement.',
    brandName: 'CS2 update',
    siteName: 'Github',
    author: 'Test',
    ...options.config,
  })
  return {
    calls, logs, bot, timers, statePath,
    command: (name, session) => commands.get('cs2log.' + name)({ session }),
    start: () => events.get('ready')(),
    poll: () => commands.get('cs2log.push')(),
    online: (changedBot = bot) => events.get('bot-status-updated')(changedBot),
    readState: async () => JSON.parse(await fs.readFile(statePath, 'utf8')),
  }
}


module.exports = { createHarness, GID, target, targetKey, feed }
