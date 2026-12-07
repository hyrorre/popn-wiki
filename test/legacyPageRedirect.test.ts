import { describe, expect, test } from 'bun:test'
import { legacyPageRedirectPath } from '../utils/legacyPageRedirect'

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
