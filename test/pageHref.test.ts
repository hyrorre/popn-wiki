import { describe, expect, test } from 'bun:test'
import { editPageHref, pageHref } from '../utils/pageHref'

describe('page links', () => {
  test('links the top page to the site root instead of a protocol-relative URL', () => {
    expect(pageHref('/')).toBe('/')
    expect(editPageHref('/')).toBe('/edit/')
  })

  test('prefixes other stored paths with a single slash', () => {
    expect(pageHref('難易度表/lv50')).toBe('/' + encodeURIComponent('難易度表') + '/lv50')
    expect(pageHref('/genre/A#B?C %23')).toBe('/genre/A%23B%3FC%20%2523')
    expect(editPageHref('genre/A?B')).toBe('/edit/genre/A%3FB')
  })
})
