import { describe, expect, test } from 'bun:test'
import { hasUncacheableAsyncDataError } from '../utils/htmlCacheability'

describe('HTML cacheability after SSR data fetching', () => {
  test('successful fetches and intended 404s keep the HTML cacheable', () => {
    expect(hasUncacheableAsyncDataError(undefined)).toBe(false)
    expect(hasUncacheableAsyncDataError({})).toBe(false)
    expect(hasUncacheableAsyncDataError({ page: undefined, sidebar: null })).toBe(false)
    expect(hasUncacheableAsyncDataError({ page: { statusCode: 404 }, sidebar: { status: 404 } })).toBe(false)
  })

  test('server errors and failures without a status make the HTML uncacheable', () => {
    expect(hasUncacheableAsyncDataError({ page: undefined, sidebar: { statusCode: 503 } })).toBe(true)
    expect(hasUncacheableAsyncDataError({ comments: { status: 500 } })).toBe(true)
    expect(hasUncacheableAsyncDataError({ page: new Error('network') })).toBe(true)
    expect(hasUncacheableAsyncDataError({ page: { statusCode: 404 }, comments: { statusCode: 502 } })).toBe(true)
  })
})
