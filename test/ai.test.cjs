const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Context, h } = require('koishi')
const pluginModule = require('../lib')
const { resolveEndpoint } = require('../lib/ai')
const { createHarness, feed, GID } = require('./helpers.cjs')

const asText = value => h.normalize(value).filter(el => el.type === 'text').map(el => el.attrs.content).join('')
const openai = content => ({ choices: [{ message: { content } }] })
const translation = JSON.stringify({ title: '标题', markdown: '翻译结果' })
const session = bot => ({ bot, channelId: 'local', messageId: 'request' })

test('normalize endpoint prefixes, /v1, query parameters and legacy full URLs', () => {
  for (const [format, suffix] of [['openai', '/chat/completions'], ['anthropic', '/messages']]) {
    const base = 'https://example.test/prefix'
    for (const path of ['', '/', '/v1/', '/v1' + suffix]) {
      assert.equal(resolveEndpoint(base + path + '?api=1', format), base + '/v1' + suffix + '?api=1')
    }
    assert.equal(resolveEndpoint(base + suffix, format), base + suffix)
  }
  assert.throws(() => resolveEndpoint('https://example.test/v1/messages', 'openai'))
})

test('concurrent test commands share one translation even if the runtime cache expires mid-request', async t => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  let count = 0
  const plugin = await createHarness(t, {
    trans: true,
    translate: async () => { count++; await promise; return openai(translation) },
  })
  const invoke = () => plugin.command('test', session(plugin.bot))
  const first = invoke()
  await new Promise(setImmediate)
  plugin.timers[1].fn()
  const second = invoke()
  await new Promise(setImmediate)
  resolve()
  await Promise.all([first, second])
  assert.equal(count, 1)
  await invoke()
  await invoke()
  assert.equal(count, 2)
  assert.equal(plugin.calls.length, 4)
  for (const { content } of plugin.calls) {
    assert.equal(content[0].type, 'quote')
    assert.match(asText(content), /翻译结果/)
  }
})

test('truncated OpenAI content falls back to Anthropic and uses provider-specific headers', async t => {
  const requests = []
  const plugin = await createHarness(t, {
    trans: true,
    config: {
      translateBackupApiFormat: 'anthropic', translateBackupApiEndpoint: 'https://backup.test/v1',
      translateBackupApiKey: 'backup', translateBackupModel: 'alternative', translateTimeout: 8,
    },
    translate: async (...args) => {
      requests.push(args)
      if (requests.length === 1) return { choices: [{ finish_reason: 'length', message: { content: translation } }] }
      return { content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: translation }] }
    },
  })
  const result = await plugin.command('test', session(plugin.bot))
  assert.match(asText(result), /备用接口/)
  assert.equal(requests.length, 2)
  const [url, body, options] = requests[1]
  assert.equal(url, 'https://backup.test/v1/messages')
  assert.equal(options.timeout, 8000)
  assert.equal(options.headers['x-api-key'], 'backup')
  assert.equal(options.headers.Authorization, undefined)
  assert.equal(body.system, 'Translate the announcement.')
  assert.equal(body.model, 'alternative')
  assert.match(asText(plugin.calls[0].content), /翻译结果/)
})

test('OpenAI can retry an unsupported token parameter and accept text blocks', async t => {
  const bodies = []
  const plugin = await createHarness(t, {
    trans: true, config: { aiMaxTokens: 128 },
    translate: async (_, body) => {
      bodies.push(body)
      if (bodies.length === 1) throw { response: { data: { error: { message: 'unsupported parameter max_tokens' } } } }
      return openai([{ type: 'text', text: translation }])
    },
  })
  await plugin.start()
  assert.equal(bodies[0].max_tokens, 128)
  assert.equal(bodies[1].max_completion_tokens, 128)
  assert.equal(bodies[1].max_tokens, undefined)
  assert.match(asText(plugin.calls[0].content), /翻译结果/)
})

test('failed calls are not cached, secrets stay out of logs and notices, translations recover', async t => {
  let count = 0
  const plugin = await createHarness(t, {
    trans: true, translate: async () => {
      if (++count === 1) throw Error('timeout, Authorization: Bearer test-key')
      if (count === 2) return '<html>bad gateway</html>'
      return openai(translation)
    },
  })
  const invoke = () => plugin.command('test', session(plugin.bot))
  const result = asText(await invoke())
  assert.match(result, /超时/)
  assert.doesNotMatch(result + JSON.stringify(plugin.logs), /test-key/)
  assert.match(asText(plugin.calls[0].content), /New map changes/)
  assert.match(asText(await invoke()), /HTML/)
  await invoke()
  assert.match(asText(plugin.calls[2].content), /翻译结果/)
})

test('summary uses at most five articles, strips media, shares calls and only replies to the session', async t => {
  let requests = 0
  let prompt, timeout
  const news = Array.from({ length: 6 }, (_, n) => feed(String(100000 + n)).match(/<item>[\s\S]*<\/item>/)[0])
  const plugin = await createHarness(t, {
    config: { enableAiSummary: true, count: 10, summaryTimeout: 34 },
    feed: () => ('<rss><channel>' + news.join('') + '</channel></rss>').replace('[MAPS]', '[img]https://example.test/photo.jpg[/img]'),
    translate: async (_, body, options) => {
      requests++
      prompt = body.messages[1].content
      timeout = options.timeout
      return openai('- 新地图调整\n![fake](https://example.test/fake.png)')
    },
  })
  const run = () => plugin.command('ai', session(plugin.bot))
  const [result] = await Promise.all([run(), run()])
  await run()
  assert.equal(requests, 1)
  assert.equal(timeout, 34000)
  assert.equal(JSON.parse(prompt).length, 5)
  assert.doesNotMatch(prompt, /CS2IMAGE|photo.jpg/)
  assert.equal(result[0].type, 'quote')
  assert.ok(!result.some(el => el.type === 'img'))
  assert.match(asText(result), /新地图调整/)
  assert.match(asText(result), /view\/100004/)
  assert.doesNotMatch(asText(result), /100005/)
  assert.equal(plugin.calls.length, 0)
  await assert.rejects(plugin.readState(), { code: 'ENOENT' })
})

test('summary respects picture mode, link and quote settings and falls back on render error', async t => {
  for (const fail of [false, true]) {
    const plugin = await createHarness(t, {
      picture: true, config: { enableAiSummary: true, appendLink: false, enableQuote: false },
      translate: async () => openai('摘要正文'),
      render: async () => { if (fail) throw Error('unavailable') },
    })
    const result = await plugin.command('ai', session(plugin.bot))
    assert.equal(result.some(el => el.type === 'img'), !fail)
    assert.equal(result.some(el => el.type === 'quote'), false)
    assert.ok(!asText(result).includes(GID))
    if (fail) assert.match(asText(result), /摘要正文[\s\S]+长图生成失败/)
  }
})

test('summary is opt-in, hint deletion is best-effort and also runs on errors', async t => {
  let requests = 0
  const plugin = await createHarness(t, { translate: async () => requests++ })
  assert.match(await plugin.command('ai'), /未开启/)
  assert.equal(requests, 0)
  const events = []
  const user = session({
    sendMessage: async () => { throw Error('send failed') },
    deleteMessage: async (...ids) => { events.push(ids); throw Error('unsupported') },
  })
  user.send = async hint => { events.push(hint[0].type); return ['hint-id'] }
  const result = await plugin.command('test', user)
  assert.match(asText(result), /命令执行失败/)
  assert.deepEqual(events, ['quote', ['local', 'hint-id']])
})

test('Koishi loads legacy targets, registers all commands and executes an AI reply with mock HTTP', async t => {
  const config = pluginModule.Config({ targets: [{ channelId: 'a' }] })
  assert.equal(config.targets[0].enabled, true)
  assert.equal(config.translateApiFormat, 'openai')
  assert.equal(config.enableAiSummary, false)
  const { statePath } = await createHarness(t)
  const ctx = new Context()
  ctx.provide('http')
  ctx.set('http', { get: async () => feed(), post: async () => openai('新闻内容') })
  ctx.plugin(pluginModule, {
    stateFile: statePath, enableAiSummary: true, picture: false,
    enableWaitingHint: false, translateApiKey: 'test-key',
  })
  try {
    await ctx.start()
    await new Promise(setImmediate)
    for (const name of ['check', 'test', 'push', 'ai']) assert.ok(ctx.$commander.get('cs2log.' + name))
    const sent = []
    const user = { ...session({}), send: async msg => sent.push(msg) }
    const result = await ctx.$commander.get('cs2log.ai').execute({ session: user })
    assert.equal(result[0].type, 'quote')
    assert.match(asText(result), /新闻内容/)
    assert.equal(sent.length, 0)
  } finally {
    await ctx.stop()
  }
})
