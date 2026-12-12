import { describe, expect, test } from 'bun:test'
import { legacyPageRedirectPath, resolveLegacyRoute } from '../utils/legacyPageRedirect'

const encode = (path: string) => path.split('/').map(encodeURIComponent).join('/')

describe('legacy page redirects', () => {
  test('maps old wiki page URLs to their current pages', () => {
    expect(legacyPageRedirectPath('/start')).toBe('/')
    expect(legacyPageRedirectPath('/その他/comment/質問箱_/12')).toBe(encode('/その他/comment/質問箱/12'))
    expect(legacyPageRedirectPath('/その他/comment/親/質問箱_/12')).toBe(encode('/その他/comment/親/質問箱/12'))
    expect(legacyPageRedirectPath('/難易度表/lv48/曲名')).toBe(encode('/難易度表/曲名'))
    expect(legacyPageRedirectPath('/難易度表/LV48/曲名')).toBe(encode('/難易度表/曲名'))
    expect(legacyPageRedirectPath('/難易度表/lv48/親/曲名')).toBe(encode('/難易度表/親/曲名'))
  })

  test('leaves current pages alone', () => {
    for (const path of [
      '/',
      '/starting',
      '/start/',
      '/start/child',
      '/難易度表/lv48',
      '/難易度表/lv48/',
      '/その他/comment/質問箱/12',
      '/その他/comment/_/12'
    ]) {
      expect(legacyPageRedirectPath(path)).toBeNull()
    }
  })

  test('accepts request paths that are percent-encoded', () => {
    expect(legacyPageRedirectPath(encode('/難易度表/lv48/曲名'))).toBe(encode('/難易度表/曲名'))
    expect(legacyPageRedirectPath(encode('/その他/comment/質問箱_/12'))).toBe(encode('/その他/comment/質問箱/12'))
  })

  test('keeps escaped reserved characters inside the page name', () => {
    // デコードしてから encodeURI すると # や ? が URL の区切りに化けてしまう。
    for (const name of ['A#B', 'A?B', '100%', 'A%23B', 'A/B']) {
      const target = legacyPageRedirectPath(`${encode('/難易度表')}/lv48/${encodeURIComponent(name)}`)

      expect(target).toBe(`${encode('/難易度表')}/${encodeURIComponent(name)}`)
      expect(new URL(target!, 'https://popn.wiki').hash).toBe('')
      expect(new URL(target!, 'https://popn.wiki').search).toBe('')
    }

    expect(legacyPageRedirectPath(`${encode('/その他/comment')}/A%23B_/12`)).toBe(
      `${encode('/その他/comment')}/A%23B/12`
    )
    expect(legacyPageRedirectPath(`${encode('/その他/comment')}/A%3FB_/12`)).toBe(
      `${encode('/その他/comment')}/A%3FB/12`
    )
    expect(legacyPageRedirectPath(`${encode('/その他/comment')}/100%25_/12`)).toBe(
      `${encode('/その他/comment')}/100%25/12`
    )
  })

  test('keeps a malformed escape as a literal percent sign', () => {
    expect(legacyPageRedirectPath(`${encode('/難易度表')}/lv48/100%`)).toBe(`${encode('/難易度表')}/100%25`)
  })
})

describe('legacy wiki request routing', () => {
  test('strips only index and media manager queries, in any field order', () => {
    for (const search of [
      '?idx=genre%3Apopn',
      '?do=media',
      '?image=a%26b&do=media&tab_details=view&ns=&tab_files=files'
    ]) {
      expect(resolveLegacyRoute('/', search)).toEqual({ kind: 'page', target: '/' })
      const path = encode('/その他/曲#1?100%')
      expect(resolveLegacyRoute(path, search, 'HEAD')).toEqual({ kind: 'page', target: path })
      expect(resolveLegacyRoute(path, '')).toBeNull()
    }
  })

  test('preserves ID generator links, search, unknown keys and ambiguous parameters', () => {
    for (const search of [
      '?プレーヤー',
      '?do%3Dmedia',
      '?idx',
      '?idx=',
      '?idx=a&idx=b',
      '?q=test&idx=a',
      '?rev=123',
      '?do=edit',
      '?do=media&do=media',
      '?do=media&ns=x&ns=y',
      '?do=media&idx=x',
      '?do=media&token=x',
      '?tab_files=files&image=a'
    ]) {
      expect(resolveLegacyRoute('/wiki', search)).toBeNull()
    }
  })

  test('leaves application routes, non-read methods and unsafe paths alone', () => {
    for (const path of [
      '/search',
      '/%73earch',
      '/EDIT/page',
      '/reset',
      '/api/page',
      '/_nuxt/file.js',
      '/sitemap.xml',
      '//example.com',
      '/%2Fexample.com',
      '/%5Cexample.com',
      '/..//example.com',
      'https://example.com'
    ]) {
      expect(resolveLegacyRoute(path, '?idx=wiki')).toBeNull()
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      for (const path of ['/wiki', '/sitemap.txt', '/feed.php']) {
        expect(resolveLegacyRoute(path, '?do=media', method)).toBeNull()
      }
    }
  })

  test('keeps old page and image mappings ahead of query handling', () => {
    expect(resolveLegacyRoute('/start', '?idx=wiki')).toEqual({ kind: 'page', target: '/' })
    expect(resolveLegacyRoute('/score/start/icon.png', '?do=media')).toEqual({
      kind: 'file',
      target: '/api/image/icon.png?do=media'
    })
    expect(resolveLegacyRoute('/sitemap.html', '')).toEqual({ kind: 'file', target: '/sitemap.xml' })
    expect(resolveLegacyRoute('/feed.php', '', 'HEAD')).toEqual({ kind: 'gone' })
    for (const path of ['/feed.php/', '/sitemap.xml', '/other/feed.php', '/lib/exe/other.php']) {
      expect(resolveLegacyRoute(path, '')).toBeNull()
    }
  })
})
