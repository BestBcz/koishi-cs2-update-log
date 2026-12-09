const assert = require('node:assert/strict')
const { promises: fs } = require('node:fs')
const { test } = require('node:test')
const { Universal } = require('koishi')
const { createHarness, GID, target, targetKey } = require('./helpers.cjs')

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
