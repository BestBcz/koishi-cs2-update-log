const assert = require('node:assert/strict')
const { test } = require('node:test')
const { h } = require('koishi')
const { prepareArticle, restoreArticleImages, renderArticleMarkdown, articleToMessage } = require('../lib/article')
const { createHarness, feed } = require('./helpers.cjs')

const articleUrl = 'https://store.steampowered.com/news/app/730/view/123456'
const imageA = 'https://clan.fastly.steamstatic.com/images/3381077/a.png'
const imageB = 'https://clan.fastly.steamstatic.com/images/3381077/b.png'
const withBody = (body) => feed().replace('<description>[MAPS] New map changes.</description>', `<description><![CDATA[${body}]]></description>`)
const imageUrls = (fragments) => h.normalize(fragments).filter((item) => item.type === 'img').map((item) => item.attrs.src)
const textContent = (fragments) => h.normalize(fragments).filter((item) => item.type === 'text').map((item) => item.attrs.content).join('')

test('HTML paragraphs, source order, image captions and CDN URLs survive conversion', () => {
  const article = prepareArticle(`<p>Before</p><img src="${imageA}?width=100&amp;height=50" alt="Map &amp; update"><p>Between</p><img data-src='//clan.fastly.steamstatic.com/images/3381077/b.png'><p>After</p>`, articleUrl)
  const restored = restoreArticleImages(article.markdown, article)
  assert.deepEqual(article.images.map((item) => item.url), [`${imageA}?width=100&height=50`, imageB])
  assert.equal(article.images[0].alt, 'Map & update')
  assert.ok(restored.indexOf('Before') < restored.indexOf(imageA))
  assert.ok(restored.indexOf(imageA) < restored.indexOf('Between'))
  assert.ok(restored.indexOf('Between') < restored.indexOf(imageB))
  assert.ok(restored.indexOf(imageB) < restored.indexOf('After'))
  assert.equal(article.markdown.includes('https://clan.'), false)
})

test('Steam image placeholders, relative URLs and linked images retain their positions', () => {
  const article = prepareArticle(`[img]{STEAM_CLAN_IMAGE}/3381077/a.png[/img]\nMiddle\n<a href="https://example.test"><img src="/images/b.png" /></a>`, articleUrl)
  assert.deepEqual(article.images.map((item) => item.url), [imageA, 'https://store.steampowered.com/images/b.png'])
  const html = renderArticleMarkdown(restoreArticleImages(article.markdown, article))
  assert.equal((html.match(/class="article-image"/g) || []).length, 2)
  assert.ok(!html.includes('](https://example.test)'))
})

test('Markdown destinations with parentheses, references and code examples are handled correctly', () => {
  const article = prepareArticle('![Map](https://example.test/map(v2).png "Overview")\n\n![Other][map]\n\n[map]: https://example.test/other.png\n\n`![Literal](https://example.test/code.png)`', articleUrl)
  assert.deepEqual(article.images.map((item) => item.url), ['https://example.test/map(v2).png', 'https://example.test/other.png'])
  assert.ok(article.markdown.includes('`![Literal]'))
})

test('unsupported image schemes and credentials are never embedded', () => {
  const article = prepareArticle('<img src="javascript:alert(1)"><img src="file:///secret.png"><img src="data:image/svg+xml,bad"><img src="https://user:password@example.test/image.png">', articleUrl)
  assert.equal(article.images.length, 0)
  assert.equal(article.markdown, '')
})

test('missing translation markers recover every original image without accepting invented images', () => {
  const article = prepareArticle(`[img]${imageA}[/img]Text<img src="${imageB}">`, articleUrl)
  const restored = restoreArticleImages('翻译后的正文\n\n![Invented](https://example.test/invented.png)', article)
  assert.deepEqual(imageUrls(articleToMessage(restored)), [imageA, imageB])
  assert.ok(!restored.includes('invented.png'))
  assert.ok(restored.startsWith('翻译后的正文'))
})

test('translation preserves image position and duplicate markers do not repeat images', () => {
  const article = prepareArticle(`[img]${imageA}[/img]`, articleUrl)
  const marker = article.images[0].marker
  const restored = restoreArticleImages(`段落一\n\n${marker}\n\n段落二\n\n${marker}`, article)
  assert.deepEqual(imageUrls(articleToMessage(restored)), [imageA])
  assert.ok(restored.indexOf('段落一') < restored.indexOf(imageA))
  assert.ok(restored.indexOf(imageA) < restored.indexOf('段落二'))
})

test('partial translation omissions and reordered markers retain source image order', () => {
  const article = prepareArticle(`[img]${imageA}[/img]Between[img]${imageB}[/img]`, articleUrl)
  const [first, second] = article.images.map((image) => image.marker)
  for (const translated of [`正文\n\n\`${second}\`\n\n尾段`, `${second}\n\n${first}`]) {
    const restored = restoreArticleImages(translated, article)
    assert.deepEqual(imageUrls(articleToMessage(restored)), [imageA, imageB])
  }
})

test('linked Markdown images are preserved and translated image links cannot invent media', () => {
  const article = prepareArticle(`[![Map](${imageA})](https://example.test/full-size)`, articleUrl)
  assert.deepEqual(article.images.map((image) => image.url), [imageA])
  const restored = restoreArticleImages(`${article.markdown}\n\n[![Unexpected](https://example.test/invented.png)](https://example.test)`, article)
  assert.deepEqual(imageUrls(articleToMessage(restored)), [imageA])
  assert.ok(!restored.includes('invented.png'))
})

test('captions are escaped and image paragraphs get a dedicated layout', () => {
  const article = prepareArticle(`<img src="${imageA}" alt="&quot; onerror=&quot;alert(1)">`, articleUrl)
  const html = renderArticleMarkdown(restoreArticleImages(article.markdown, article))
  assert.ok(html.includes('class="media-paragraph"'))
  assert.ok(html.includes('class="media-caption"'))
  assert.ok(html.includes('&quot; onerror=&quot;alert(1)'))
  assert.ok(!html.includes(' onerror="'))
  assert.ok(html.includes('loading="eager"'))
})

test('quoted attribute values cannot hide a source URL or truncate an image tag', () => {
  const article = prepareArticle(`<img alt='Map > comparison src="https://example.test/not-the-source.png"' src="${imageA}">`, articleUrl)
  assert.deepEqual(article.images.map((image) => image.url), [imageA])
  assert.ok(article.images[0].alt.includes('Map > comparison'))
  const encoded = prepareArticle('&lt;img src=&quot;https://example.test/image.png&quot; alt=&quot;Overview&quot;&gt;', articleUrl)
  assert.deepEqual(encoded.images.map((image) => image.url), ['https://example.test/image.png'])
  const lazy = prepareArticle(`<img src="data:image/png;base64,placeholder" data-src="${imageB}">`, articleUrl)
  assert.deepEqual(lazy.images.map((image) => image.url), [imageB])
})

test('text messages interleave text and original images, including after the text limit', () => {
  const article = prepareArticle(`Before<img src="${imageA}">Between<img src="${imageB}">After`, articleUrl)
  const fragments = articleToMessage(restoreArticleImages(article.markdown, article))
  assert.deepEqual(imageUrls(fragments), [imageA, imageB])
  assert.match(textContent(fragments), /Before[\s\S]*Between[\s\S]*After/)
  assert.deepEqual(fragments.map((item) => item.type), ['text', 'img', 'text', 'img', 'text'])
  const long = prepareArticle(`${'Long text '.repeat(500)}[img]${imageA}[/img]`, articleUrl)
  const limited = articleToMessage(restoreArticleImages(long.markdown, long))
  assert.ok(textContent(limited).includes('...'))
  assert.ok(textContent(limited).length <= 1804)
  assert.deepEqual(imageUrls(limited), [imageA])
})

test('image-free updates keep section headings, paragraphs and list content', () => {
  const article = prepareArticle('[MAPS]\n[list][*][p]First change[/p][/*][*]Second change[/*][/list]\n<p>Another paragraph</p><p>Final paragraph</p>', articleUrl)
  assert.equal(article.images.length, 0)
  const body = restoreArticleImages(article.markdown, article)
  assert.ok(renderArticleMarkdown(body).includes('<h2>[MAPS]</h2>'))
  assert.equal((renderArticleMarkdown(body).match(/<li>/g) || []).length, 2)
  assert.ok(!renderArticleMarkdown(body).includes('[*]'))
  assert.match(textContent(articleToMessage(body)), /First change[\s\S]*Second change[\s\S]*Another paragraph\n\nFinal paragraph/)
})

test('Steam RSS paragraph-wrapped list items keep their text on the bullet line', () => {
  const source = '<p class="bb_paragraph">\\[ MAPS ]</p><p>Cobblestone</p>'
    + '<ul class="bb_ul"><li><p class="bb_paragraph">第一项修复</p></li>'
    + '<li>\n<p>\n  第二项修复 <b>已完成</b>\n</p>\n</li></ul><p>[MISC]</p>'
  const escaped = source.replace(/[<>"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
  const article = prepareArticle(escaped, articleUrl)
  const body = restoreArticleImages(article.markdown, article)

  assert.match(renderArticleMarkdown(body), /<p>Cobblestone<\/p>\n<ul>\n<li>第一项修复<\/li>\n<li>第二项修复 <strong>已完成<\/strong><\/li>\n<\/ul>\n<h2>\[MISC\]<\/h2>/)
  assert.match(textContent(articleToMessage(body)), /^- 第二项修复 已完成$/m)
})

test('production screenshot waits for images before capture and sends one composed card', async (t) => {
  const steps = []
  let capturedHtml
  const harness = await createHarness(t, {
    picture: true,
    feed: () => withBody(`<p>Before</p><img src="${imageA}"><p>After</p>`),
    puppeteer: { page: async () => ({
      setViewport: async () => {},
      setContent: async (html, options) => {
        steps.push('content')
        capturedHtml = html
        assert.equal(options.waitUntil, 'domcontentloaded')
      },
      evaluate: async (callback, timeout) => {
        steps.push('images-ready')
        assert.equal(timeout, 12000)
        return []
      },
      $: async () => ({ screenshot: async () => { steps.push('screenshot'); return Buffer.from('png') } }),
      close: async () => { steps.push('close') },
    }) },
  })
  await harness.start()
  assert.deepEqual(steps, ['content', 'images-ready', 'screenshot', 'close'])
  assert.ok(capturedHtml.includes(`src="${imageA}"`))
  assert.equal(imageUrls(harness.calls[0].content).length, 1)
  assert.equal(harness.calls.length, 1)
})

test('text mode and rendering failure both include original images', async (t) => {
  for (const picture of [false, true]) {
    const harness = await createHarness(t, {
      picture,
      feed: () => withBody(`<p>Before</p><img src="${imageA}"><p>After</p>`),
      render: async () => { throw new Error('browser unavailable') },
    })
    await harness.start()
    assert.deepEqual(imageUrls(harness.calls[0].content), [imageA])
    assert.match(textContent(harness.calls[0].content), /Before[\s\S]*After/)
  }
})

test('the translation request protects media and omitted markers cannot lose original images', async (t) => {
  let prompt
  const harness = await createHarness(t, {
    trans: true,
    feed: () => withBody(`<p>Original text</p><img src="${imageA}">`),
    translate: async (url, payload) => {
      prompt = payload.messages[1].content
      return { choices: [{ message: { content: JSON.stringify({ title: '更新公告', markdown: '翻译后的正文' }) } }] }
    },
  })
  await harness.start()
  assert.ok(prompt.includes('CS2IMAGE'))
  assert.ok(!prompt.includes(imageA))
  assert.deepEqual(imageUrls(harness.calls[0].content), [imageA])
  assert.ok(textContent(harness.calls[0].content).includes('翻译后的正文'))
})
