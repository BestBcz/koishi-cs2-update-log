import { h } from 'koishi'
import MarkdownIt from 'markdown-it'
import { createHash } from 'node:crypto'

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true })
type MarkdownToken = ReturnType<typeof markdown.parse>[number]

export interface ArticleImage {
  marker: string
  url: string
  alt: string
}

export interface Article {
  markdown: string
  images: ArticleImage[]
}

export function normalizeImageUrl(source: string, articleUrl: string): string | undefined {
  const value = decodeHtmlEntities(source).trim()
    .replace(/\{STEAM_CLAN_IMAGE\}/gi, 'https://clan.fastly.steamstatic.com/images')
  if (!value) return
  try {
    const url = new URL(value, articleUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    return url.href
  } catch {
    return
  }
}

function readAttribute(tag: string, name: string) {
  const attributes = tag.slice(4, -1).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)
  for (const match of attributes) {
    if (match[1].toLowerCase() === name) return match[2] ?? match[3] ?? match[4] ?? ''
  }
  return ''
}

// Use markdown-it's destination/label parsers for escaped labels, reference
// images and balanced parentheses, instead of truncating URLs with a regexp.
function replaceMarkdownImages(source: string, replace: (url: string, alt: string) => string) {
  const env: { references?: Record<string, { href: string }> } = {}
  markdown.parse(source, env)
  const state = new markdown.inline.State(source, markdown, env, [])
  let output = ''
  let offset = 0
  while (state.pos < state.posMax) {
    const start = state.pos
    // Unwrap links around media so the image remains a standalone figure.
    if (source[start] === '[') {
      const end = markdown.helpers.parseLinkLabel(state, start, false)
      if (end >= 0 && source.slice(start + 1, end).includes('![')) {
        markdown.inline.skipToken(state)
        if (state.pos > end + 1) {
          const label = source.slice(start + 1, end)
          const replaced = replaceMarkdownImages(label, replace)
          if (label !== replaced) {
            output += source.slice(offset, start) + replaced
            offset = state.pos
          }
          continue
        }
        state.pos = start
      }
    }
    if (source.startsWith('![', start)) {
      const labelEnd = markdown.helpers.parseLinkLabel(state, start + 1, false)
      if (labelEnd >= 0) {
        const alt = markdown.utils.unescapeAll(source.slice(start + 2, labelEnd))
        let pos = labelEnd + 1
        let url: string | undefined
        if (source[pos] === '(') {
          pos++
          while (/\s/.test(source[pos] || '') && pos < source.length) pos++
          const destination = markdown.helpers.parseLinkDestination(source, pos, source.length)
          if (destination.ok) {
            pos = destination.pos
            const beforeSpace = pos
            while (/\s/.test(source[pos] || '') && pos < source.length) pos++
            const title = markdown.helpers.parseLinkTitle(source, pos, source.length)
            if (pos > beforeSpace && title.ok) {
              pos = title.pos
              while (/\s/.test(source[pos] || '') && pos < source.length) pos++
            }
            if (source[pos] === ')') {
              url = destination.str
              pos++
            }
          }
        } else {
          let label = alt
          if (source[pos] === '[') {
            const referenceEnd = markdown.helpers.parseLinkLabel(state, pos, false)
            if (referenceEnd >= 0) {
              label = source.slice(pos + 1, referenceEnd) || alt
              pos = referenceEnd + 1
            }
          }
          url = env.references?.[markdown.utils.normalizeReference(label)]?.href
        }
        if (url !== undefined) {
          output += source.slice(offset, start) + replace(url, alt)
          offset = pos
          state.pos = pos
          continue
        }
      }
    }
    markdown.inline.skipToken(state)
  }
  return output + source.slice(offset)
}

export function prepareArticle(input: string, articleUrl: string): Article {
  const images: ArticleImage[] = []
  const imageMarker = (source: string, description = '') => {
    const url = normalizeImageUrl(source, articleUrl)
    if (!url) return ''
    const alt = decodeHtmlEntities(description).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 160)
    const digest = createHash('sha256').update(url).digest('hex').slice(0, 10)
    const marker = `CS2IMAGE${images.length + 1}X${digest.toUpperCase()}`
    images.push({ marker, url, alt })
    return `\n\n${marker}\n\n`
  }

  // Decode an XML-escaped HTML document once, but keep entities inside raw HTML
  // attributes intact until after parsing (e.g. alt="&quot;...").
  const source = /<[a-z][^>]*>/i.test(input) ? input : decodeHtmlEntities(input || '')
  let output = replaceMarkdownImages(source, imageMarker)
    .replace(/\r\n?/g, '\n')
    .replace(/\\([\[\]])/g, '$1')
    // Image links should become standalone media, rather than broken Markdown links.
    .replace(/<a\b[^>]*>\s*(<img\b[^>]*>)\s*<\/a>/gi, '$1')
    .replace(/\[url=[^\]]+\]\s*(\[img(?:=[^\]]*)?\][\s\S]*?\[\/img\])\s*\[\/url\]/gi, '$1')
    .replace(/<img\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, (tag) => imageMarker(
      normalizeImageUrl(readAttribute(tag, 'src'), articleUrl) || readAttribute(tag, 'data-src'),
      readAttribute(tag, 'alt') || readAttribute(tag, 'title'),
    ))
    .replace(/\[img(?:=[^\]]*)?\]([\s\S]*?)\[\/img\]/gi, (_, url: string) => imageMarker(url))
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
    .replace(/<div\b[^>]*class=["'][^"']*bb_h1[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, (_, text: string) => `\n# ${text.trim()}\n`)
    .replace(/<div\b[^>]*class=["'][^"']*bb_h2[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, (_, text: string) => `\n## ${text.trim()}\n`)
    .replace(/<div\b[^>]*class=["'][^"']*bb_h[345][^"']*["'][^>]*>([\s\S]*?)<\/div>/gi, (_, text: string) => `\n### ${text.trim()}\n`)
    // Steam RSS wraps list text in paragraphs. Keep those tags from creating
    // a blank line between the Markdown list marker and its content.
    .replace(/<li\b[^>]*>\s*(?:<p\b[^>]*>\s*)?/gi, '\n- ')
    .replace(/\s*(?:<\/p>\s*)?<\/li>\s*(?=\n- )/gi, '')
    .replace(/(?:<\/p>\s*)?<\/li>/gi, '\n')
    .replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?p\b[^>]*>/gi, '\n\n')
    .replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em\b[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<i\b[^>]*>([\s\S]*?)<\/i>/gi, '*$1*')
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code: string) => `\n\`\`\`\n${code.replace(/<\/?code\b[^>]*>/gi, '').trim()}\n\`\`\`\n`)
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<[^>]+>/g, '')
    .replace(/\[h1\]([\s\S]*?)\[\/h1\]/gi, (_, text: string) => `\n# ${text.trim()}\n`)
    .replace(/\[h2\]([\s\S]*?)\[\/h2\]/gi, (_, text: string) => `\n## ${text.trim()}\n`)
    .replace(/\[h[345]\]([\s\S]*?)\[\/h[345]\]/gi, (_, text: string) => `\n### ${text.trim()}\n`)
    .replace(/\[(?:b|strong)\]([\s\S]*?)\[\/(?:b|strong)\]/gi, '**$1**')
    .replace(/\[(?:i|em)\]([\s\S]*?)\[\/(?:i|em)\]/gi, '*$1*')
    .replace(/\[u\]([\s\S]*?)\[\/u\]/gi, '$1')
    .replace(/\[strike\]([\s\S]*?)\[\/strike\]/gi, '~~$1~~')
    .replace(/\[code\]([\s\S]*?)\[\/code\]/gi, (_, code: string) => `\n\`\`\`\n${code.trim()}\n\`\`\`\n`)
    .replace(/\[quote\]([\s\S]*?)\[\/quote\]/gi, (_, quote: string) => quote.split('\n').map((line) => `> ${line}`).join('\n'))
    .replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, '[$2]($1)')
    .replace(/\[url\]([\s\S]*?)\[\/url\]/gi, '<$1>')
    .replace(/\[previewyoutube=[^\]]+\]([\s\S]*?)\[\/previewyoutube\]/gi, '')
    .replace(/\[list\]|\[\/list\]|\[olist\]|\[\/olist\]/gi, '\n')
    .replace(/[ \t]*\[\/p\][ \t]*\[\/\*\]/gi, '\n')
    .replace(/\[\/\*\]/gi, '\n')
    .replace(/[ \t]*\[\*\]\s*(?:\[p\]\s*)?/gi, '\n- ')
    .replace(/\[p\]\s*/gi, '')
    .replace(/[ \t]*\[\/p\]/gi, '\n')

  output = decodeHtmlEntities(output).replace(/^\s*\[\s*([A-Z][A-Z0-9 &'/-]{1,48})\s*\]\s*$/gim, (_, section: string) => `\n## [${section.trim().toUpperCase()}]\n`)
  images.sort((a, b) => output.indexOf(a.marker) - output.indexOf(b.marker))
  return { markdown: output.replace(/\n{3,}/g, '\n\n').trim(), images }
}

export function restoreArticleImages(translated: string, article: Article): string {
  // Only original media may be included. The translator never receives image URLs.
  let output = replaceMarkdownImages(translated, () => '')
  if (!article.images.length) return output.trim()
  const markers = new RegExp(article.images.map((image) => image.marker).join('|'), 'g')
  output = output.replace(new RegExp('(`+)(' + markers.source + ')\\1', 'g'), '$2')
  const seen = new Set<string>()
  output = output.replace(markers, (marker) => {
    if (seen.has(marker)) return ''
    seen.add(marker)
    return marker
  })
  // Keep source order even if the translator rearranges media. Recover omitted
  // markers beside the next retained image, rather than moving every image.
  const present = article.images.filter((image) => seen.has(image.marker))
  let next = 0
  output = output.replace(markers, () => present[next++].marker)
  for (const [index, image] of article.images.entries()) {
    if (seen.has(image.marker)) continue
    const anchor = article.images.slice(index + 1).find((candidate) => seen.has(candidate.marker))
    output = anchor
      ? output.replace(anchor.marker, `${image.marker}\n\n${anchor.marker}`)
      : `${output}\n\n${image.marker}`
  }
  for (const image of article.images) {
    const alt = image.alt.replace(/[\\[\]]/g, '\\$&')
    const media = `\n\n![${alt}](<${image.url.replace(/>/g, '%3E')}>)\n\n`
    output = output.split(image.marker).join(media)
  }
  return output.replace(/\n{3,}/g, '\n\n').trim()
}

markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index]
  const url = normalizeImageUrl(token.attrGet('src') || '', 'https://store.steampowered.com/')
  if (!url) return ''
  const alt = token.children?.map((child) => child.content).join('') || token.content
  const escape = markdown.utils.escapeHtml
  return `<span class="article-media" role="figure"${alt ? ` aria-label="${escape(alt)}"` : ''}>`
    + `<img class="article-image" src="${escape(url)}" alt="${escape(alt)}" loading="eager" decoding="sync" referrerpolicy="no-referrer">`
    + '<span class="media-unavailable" hidden>配图暂时无法加载，请查看原文</span>'
    + (alt ? `<span class="media-caption">${escape(alt)}</span>` : '')
    + '</span>'
}

markdown.renderer.rules.paragraph_open = (tokens, index, options, env, renderer) => {
  const children = tokens[index + 1]?.children
  if (children?.some((token) => token.type === 'image') && children.every((token) =>
    token.type === 'image' || token.type === 'softbreak' || token.type === 'text' && !token.content.trim(),
  )) tokens[index].attrJoin('class', 'media-paragraph')
  return renderer.renderToken(tokens, index, options)
}

export function renderArticleMarkdown(body: string) {
  return markdown.render(body)
}

export function articleToMessage(body: string, textLimit = 1800): h[] {
  const fragments: h[] = []
  let text = ''
  let remaining = textLimit
  let truncated = false
  const append = (value: string) => {
    if (value.length <= remaining) {
      text += value
      remaining -= value.length
    } else if (!truncated) {
      text += `${value.slice(0, remaining).trimEnd()}\n...`
      remaining = 0
      truncated = true
    }
  }
  const flush = () => {
    if (text) fragments.push(h.text(text.replace(/\n{3,}/g, '\n\n')))
    text = ''
  }
  const inline = (tokens: MarkdownToken[]) => {
    for (const token of tokens) {
      if (token.type === 'image') {
        const url = normalizeImageUrl(token.attrGet('src') || '', 'https://store.steampowered.com/')
        if (url) {
          flush()
          fragments.push(h.image(url))
          if (token.content) append(`\n${token.content}`)
        }
      } else if (token.type === 'text' || token.type === 'code_inline') {
        append(token.content)
      } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
        append('\n')
      } else if (token.children) {
        inline(token.children)
      }
    }
  }
  const listCounters: Array<number | null> = []
  for (const token of markdown.parse(body, {})) {
    if (token.type === 'inline') inline(token.children || [])
    else if (token.type === 'fence' || token.type === 'code_block') append(`${token.content}\n`)
    else if (token.type === 'bullet_list_open') listCounters.push(null)
    else if (token.type === 'ordered_list_open') listCounters.push(Number(token.attrGet('start') || 1))
    else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') listCounters.pop()
    else if (token.type === 'list_item_open') {
      const index = listCounters.length - 1
      const counter = listCounters[index]
      append(counter == null ? '- ' : `${counter}. `)
      if (counter != null) listCounters[index] = counter + 1
    } else if (token.type === 'paragraph_close' || token.type === 'heading_close') append('\n\n')
    else if (token.type === 'hr') append('\n——\n')
    else if (token.type === 'th_close' || token.type === 'td_close') append(' ')
    else if (token.type === 'tr_close') append('\n')
  }
  flush()
  return fragments
}

export function decodeHtmlEntities(input: string) {
  return input.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (entity, code: string) => {
    const lower = code.toLowerCase()
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
    if (Object.prototype.hasOwnProperty.call(named, lower)) return named[lower]
    if (lower.startsWith('#')) {
      const point = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10)
      if (Number.isFinite(point) && point >= 0 && point <= 0x10ffff) return String.fromCodePoint(point)
    }
    return entity
  })
}
