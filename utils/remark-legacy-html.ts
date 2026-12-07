import type { Html, Paragraph, Root } from 'mdast'
import { visit } from 'unist-util-visit'
import { LEGACY_HTML_TAGS } from './markdown-security'

const LEGACY_TAGS = new Set(LEGACY_HTML_TAGS)
const TAG_NAME_PATTERN = /^<\/?([A-Za-z][\w-]*)/
const FONT_OPENING_TAG_PATTERN = /<font\b[^>]*>/gi
const RELATIVE_SIZE_PATTERN = /(\ssize\s*=\s*)(["']?)([+-])(\d+)\2(?=[\s/>])/i
const BASE_FONT_SIZE = 3

export default function remarkLegacyHtml() {
  return (tree: Root) => {
    // Parsing raw HTML turns <font size="+1"> into the number 1, the smallest absolute size.
    // Resolve relative sizes against the browser's default base size while the HTML is still text.
    visit(tree, 'html', (node: Html) => {
      node.value = node.value.replace(FONT_OPENING_TAG_PATTERN, resolveRelativeFontSize)
    })

    // MDC treats a paragraph that starts with a tag it does not know as a block component: it drops
    // the paragraph and then the text that follows the tag. A leading empty text keeps legacy inline
    // tags inside their paragraph.
    visit(tree, 'paragraph', (node: Paragraph) => {
      const first = node.children[0]
      if (first?.type !== 'html') return
      const tag = first.value.match(TAG_NAME_PATTERN)?.[1]?.toLowerCase()
      if (tag && LEGACY_TAGS.has(tag)) {
        node.children.unshift({ type: 'text', value: '' })
      }
    })
  }
}

function resolveRelativeFontSize(tag: string) {
  return tag.replace(RELATIVE_SIZE_PATTERN, (_, prefix: string, quote: string, sign: string, value: string) => {
    const offset = Number(value) * (sign === '-' ? -1 : 1)
    const size = Math.min(7, Math.max(1, BASE_FONT_SIZE + offset))
    return `${prefix}${quote}${size}${quote}`
  })
}
