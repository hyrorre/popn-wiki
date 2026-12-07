import { describe, expect, test } from 'bun:test'
import { decodeRedirectPath, legacyPageRedirectPath } from '../utils/legacyPageRedirect'

describe('legacy page redirects', () => {
  test('maps old wiki page URLs to their current pages', () => {
    expect(legacyPageRedirectPath('/start')).toBe('/')
    expect(legacyPageRedirectPath('/その他/comment/質問箱_/12')).toBe('/その他/comment/質問箱/12')
    expect(legacyPageRedirectPath('/難易度表/lv48/曲名')).toBe('/難易度表/曲名')
    expect(legacyPageRedirectPath('/難易度表/LV48/曲名')).toBe('/難易度表/曲名')
  })

  test('leaves current pages alone', () => {
    for (const path of ['/', '/starting', '/start/child', '/難易度表/lv48', '/その他/comment/質問箱/12']) {
      expect(legacyPageRedirectPath(path)).toBeNull()
    }
  })

  test('matches percent-encoded request paths after decoding them', () => {
    const encoded = `/${encodeURIComponent('難易度表')}/lv48/${encodeURIComponent('曲名')}`

    expect(legacyPageRedirectPath(decodeRedirectPath(encoded))).toBe('/難易度表/曲名')
    expect(decodeRedirectPath('/100%')).toBe('/100%')
  })
})
