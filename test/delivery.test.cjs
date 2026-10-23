const assert = require('node:assert/strict')
const { promises: fs } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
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
    bots: [bot],
    http: { get: async () => options.feed ? options.feed() : feed() },
    logger: () => Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) => [
      level, (...args) => logs.push({ level, message: format(...args) }),
    ])),
    command(name) {
      return { action(fn) { commands.set(name, fn) } }
    },
    on(name, fn) { events.set(name, fn) },
    setInterval(fn, interval) { timers.push({ fn, interval }) },
    puppeteer: {
      async page() {
        if (options.render) await options.render()
        return {
          setViewport: async () => {},
          setContent: async () => {},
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
    trans: false,
    brandName: 'CS2 update',
    siteName: 'Github',
    author: 'Test',
  })
  return {
    calls, logs, bot, timers, statePath,
    start: () => events.get('ready')(),
    poll: () => commands.get('cs2log.push')(),
    online: () => events.get('bot-status-updated')(bot),
    readState: async () => JSON.parse(await fs.readFile(statePath, 'utf8')),
  }
}

test('an image delivered before OneBot code=1200 is never sent again', async (t) => {
  let received = 0
  const harness = await createHarness(t, {
    picture: true,
    async send() {
      received += 1 // The group receives the image, but the adapter reports failure.
      throw Object.assign(new Error('send_group_msg failed'), { code: 1200 })
    },
  })
  await harness.start()
  for (let i = 0; i < 5; i++) {
    harness.timers[1].fn() // Clearing render/RSS caches must not clear delivery state.
    await harness.poll()
  }
  assert.equal(received, 1)
  assert.deepEqual((await harness.readState()).gids, [GID])
})

test('one failed target does not cause successful targets to receive duplicates', async (t) => {
  const harness = await createHarness(t, {
    targets: [target('group-a'), target('group-b')],
    async send(channelId) {
      if (channelId === 'group-b') throw new Error('delivery status unknown')
      return ['message-a']
    },
  })
  await harness.start()
  await harness.poll()
  assert.deepEqual(harness.calls.map(({ channelId }) => channelId).sort(), ['group-a', 'group-b'])
})

test('delivery intent is durable before the adapter is called', async (t) => {
  const harness = await createHarness(t, {
    async send(channelId, content, statePath) {
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
      assert.deepEqual(state.attemptedTargets[GID], [targetKey(channelId)])
      assert.ok(!state.gids.includes(GID))
      return ['message-id']
    },
  })
  await harness.start()
  // The plugin catches adapter errors, so also inspect its diagnostics.
  assert.equal(harness.logs.filter(({ level }) => level === 'error').length, 0)
  assert.equal(harness.calls.length, 1)
})

test('after a restart only targets without a persisted attempt are sent the news', async (t) => {
  const harness = await createHarness(t, {
    state: { initialized: true, gids: [], attemptedTargets: { [GID]: [targetKey('group-a')] } },
    targets: [target('group-a'), target('group-b')],
  })
  await harness.start()
  await harness.poll()
  assert.deepEqual(harness.calls.map(({ channelId }) => channelId), ['group-b'])
  assert.deepEqual((await harness.readState()).gids, [GID])
})

test('restart after an uncertain send does not automatically resend it', async (t) => {
  const harness = await createHarness(t, {
    state: { initialized: true, gids: [], attemptedTargets: { [GID]: [targetKey('660710725')] } },
  })
  await harness.start()
  assert.equal(harness.calls.length, 0)
  assert.deepEqual((await harness.readState()).gids, [GID])
})

test('duplicate target entries resolve to a single send', async (t) => {
  const harness = await createHarness(t, {
    targets: [target('group-a'), { ...target('group-a'), selfId: '12345' }],
  })
  await harness.start()
  assert.equal(harness.calls.length, 1)
})

test('state persistence failure prevents sending and can recover later', async (t) => {
  const harness = await createHarness(t, { blockStateWrite: true })
  await harness.start()
  assert.equal(harness.calls.length, 0)
  await fs.rmdir(harness.statePath)
  await harness.poll()
  assert.equal(harness.calls.length, 1)
  assert.deepEqual((await harness.readState()).gids, [GID])
})

test('offline bots do not consume a delivery attempt', async (t) => {
  const harness = await createHarness(t, { offline: true })
  await harness.start()
  assert.equal(harness.calls.length, 0)
  harness.bot.status = Universal.Status.ONLINE
  await harness.online()
  await harness.poll()
  assert.equal(harness.calls.length, 1)
})

test('legacy state remains compatible and new news is still delivered once', async (t) => {
  const harness = await createHarness(t, {
    state: { initialized: true, gids: ['123456'] },
  })
  await harness.start()
  await harness.poll()
  assert.equal(harness.calls.length, 1)
  assert.deepEqual((await harness.readState()).gids, [GID, '123456'])
})

test('default first run still records history without pushing', async (t) => {
  const harness = await createHarness(t, { pushOnFirstRun: false })
  await harness.start()
  await harness.poll()
  assert.equal(harness.calls.length, 0)
  assert.deepEqual((await harness.readState()).gids, [GID])
})

test('empty adapter receipts do not cause repeated attempts or count as success', async (t) => {
  const harness = await createHarness(t, { send: async () => [] })
  await harness.start()
  await harness.poll()
  assert.equal(harness.calls.length, 1)
  assert.ok(harness.logs.some(({ level, message }) => level === 'warn' && message.includes('660710725')))
})

test('concurrent polls cannot send the same news twice', async (t) => {
  let release
  let started
  const sending = new Promise((resolve) => { started = resolve })
  const blocked = new Promise((resolve) => { release = resolve })
  const harness = await createHarness(t, {
    async send() {
      started()
      await blocked
      return ['message-id']
    },
  })
  const startup = harness.start()
  try {
    await sending
    await Promise.all([harness.poll(), harness.online()])
  } finally {
    release()
    await startup
  }
  await harness.poll()
  assert.equal(harness.calls.length, 1)
})
