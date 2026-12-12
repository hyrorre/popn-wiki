import { describe, expect, test } from 'bun:test'
import { resolveWikiLinkTarget } from '../server/utils/wikiLinkTarget'

const page = new URL('https://popn.wiki/list/entry')
const base = new URL('/media/', page)

describe('wiki link targets', () => {
  test('only excludes actual application pages and resolves sibling wiki paths', () => {
    for (const url of ['/search?q=test', '/profile/', '/edit/list/entry', '/admin/broken-links', '/sitemap.xml']) {
      expect(resolveWikiLinkTarget(url, page, base, false)).toBeNull()
    }
    for (const path of ['search/song', '_archive/song', 'admin/other']) {
      expect(resolveWikiLinkTarget('../' + path, page, base, false)).toEqual({ type: 'internal', path })
    }
    expect(resolveWikiLinkTarget('other%252Fsong#section', page, base, false)).toEqual({
      type: 'internal',
      path: 'list/other%2Fsong'
    })
  })

  test.each(['/media/', 'https://images.example.test/assets/', 'https://images.example.test/'])(
    'recognizes links and images under the configured base %s',
    (url) => {
      const imageBase = new URL(url, page)
      for (const image of [true, false]) {
        const actual = resolveWikiLinkTarget(url + 'songs/track%3F1.png?download=1', page, imageBase, image)
        expect(actual).toEqual({ type: 'image', path: 'songs/track?1.png' })
      }
      expect(resolveWikiLinkTarget('https://elsewhere.example.test/song.png', page, imageBase, true)).toBeNull()
    }
  )

  test('checks both legacy and API paths when a custom image base is in use', () => {
    for (const source of ['../score/start/a.gif', '../_media/score/start/a.gif', '../api/image/a.gif']) {
      expect(resolveWikiLinkTarget(source, page, base, false)).toEqual({ type: 'image', path: 'a.gif' })
    }
    expect(resolveWikiLinkTarget('a.gif', page, base, true)).toEqual({ type: 'image', path: null })
  })
})
