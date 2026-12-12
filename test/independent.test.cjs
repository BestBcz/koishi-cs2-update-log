const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs/promises')
const { Universal } = require('koishi')
const { createHarness, GID, target, feed } = require('./helpers.cjs')

const targets = [{ ...target('a'), selfId: '12345' }, { ...target('b'), selfId: '2' }]

function secondBot() {
  return {
    platform: 'onebot', selfId: '2', status: Universal.Status.OFFLINE, calls: [],
    async sendMessage(id) { this.calls.push(id); return ['id'] },
  }
}

test('initialization and offline-only state writes retry even with no new items', async t => {
  for (const offline of [true, false]) {
    const plugin = await createHarness(t, { offline, pushOnFirstRun: offline, blockStateWrite: true })
    await plugin.start()
    await fs.rmdir(plugin.statePath)
    await plugin.poll()
    const state = await plugin.readState()
    assert.equal(state.initialized, true)
    assert.equal(plugin.calls.length, 0)
    if (offline) assert.equal(state.pendingDeliveries[GID].targets.length, 1)
    else assert.deepEqual(state.gids, [GID])
  }
})

test('a missing receipt is never replayed when the other target comes online', async t => {
  const bot = secondBot()
  const plugin = await createHarness(t, { targets, extraBots: [bot], send: async () => [] })
  await plugin.start()
  bot.status = Universal.Status.ONLINE
  await plugin.online(bot)
  await plugin.poll()
  assert.deepEqual(plugin.calls.map(call => call.channelId), ['a'])
  assert.deepEqual(bot.calls, ['b'])
  assert.deepEqual((await plugin.readState()).attemptedTargets, {})
})

test('online groups get their news once, offline groups catch up after restart without RSS', async t => {
  const bot = secondBot()
  const first = await createHarness(t, { targets, extraBots: [bot] })
  await first.start()
  await first.poll()
  assert.deepEqual(first.calls.map(call => call.channelId), ['a'])
  const state = await first.readState()
  assert.equal(state.pendingDeliveries[GID].targets.length, 1)
  assert.equal(state.attemptedTargets[GID].length, 1)
  const next = await createHarness(t, {
    state, targets: [...targets, target('new')], extraBots: [bot],
    feed() { throw Error('unavailable') },
  })
  await next.start()
  bot.status = Universal.Status.ONLINE
  await next.online(bot)
  await next.poll()
  assert.deepEqual(bot.calls, ['b'])
  assert.equal(next.calls.length, 0)
  assert.deepEqual((await next.readState()).gids, [GID])
  assert.deepEqual((await next.readState()).pendingDeliveries, {})
})

test('a disabled target is skipped and loses any outstanding queue', async t => {
  const first = await createHarness(t, { targets })
  await first.start()
  const bot = secondBot()
  const next = await createHarness(t, {
    state: await first.readState(), extraBots: [bot],
    targets: [targets[0], { ...targets[1], enabled: false }],
    feed: () => feed('525252'),
  })
  await next.start()
  bot.status = Universal.Status.ONLINE
  await next.online(bot)
  await next.poll()
  assert.deepEqual(bot.calls, [])
  assert.deepEqual(next.calls.map(call => call.channelId), ['a'])
  assert.deepEqual((await next.readState()).pendingDeliveries, {})
})

test('strict mode waits for all enabled bots and ignores disabled rows', async t => {
  const bot = secondBot()
  const h = await createHarness(t, {
    targets: [...targets, { ...target('c'), selfId: 'missing', enabled: false }],
    config: { allowPartialPush: false }, extraBots: [bot],
  })
  await h.start()
  assert.equal(h.calls.length, 0)
  bot.status = Universal.Status.ONLINE
  await h.online(bot)
  assert.deepEqual(bot.calls, ['b'])
  assert.equal(h.calls.length, 1)
})

test('going offline during translation defers delivery without consuming an attempt', async t => {
  const h = await createHarness(t, {
    trans: true,
    translate: async () => {
      h.bot.status = Universal.Status.OFFLINE
      return { choices: [{ message: { content: '{"markdown":"译文"}' } }] }
    },
  })
  await h.start()
  assert.equal(h.calls.length, 0)
  assert.deepEqual((await h.readState()).attemptedTargets, {})
  h.bot.status = Universal.Status.ONLINE
  await h.online()
  assert.equal(h.calls.length, 1)
})

test('manual results separate confirmed deliveries, unknown receipts, offline groups and feed errors', async t => {
  let current = 'old'
  const h = await createHarness(t, {
    targets: [...targets, target('c')], pushOnFirstRun: false,
    feed: () => {
      if (current === 'error') throw Error('no feed')
      return feed(current === 'old' ? '123456' : GID)
    },
    send: async id => id === 'a' ? ['ack'] : [],
  })
  await h.start()
  current = 'new'
  h.timers[1].fn()
  assert.match(await h.poll(), /已确认发送 1 次，结果未知 1 次，等待上线 1 次/)
  current = 'error'
  h.timers[1].fn()
  assert.match(await h.poll(), /拉取 CS2 新闻失败/)
  assert.equal(h.calls.length, 2)
})
