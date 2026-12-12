import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test'
import type { H3Event } from 'h3'
import * as workers from '../server/utils/workersCache'
import * as cdn from '../server/utils/cfCachePurge'
import { invalidateCommentMutationCaches, runBestEffortCacheInvalidations } from '../server/utils/mutationCache'

describe('mutation cache invalidation', () => {
  test('reports success when every invalidation succeeds', async () => {
    const calls: string[] = []
    const success = await runBestEffortCacheInvalidations('TestCache', [
      {
        name: 'internal cache',
        run: async () => {
          calls.push('internal')
        }
      },
      {
        name: 'external cache',
        run: async () => {
          calls.push('external')
          return true
        }
      }
    ])

    expect(success).toBe(true)
    expect(calls).toEqual(['internal', 'external'])
  })

  test('attempts every invalidation and returns false when some fail', async () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    const calls: string[] = []

    try {
      const success = await runBestEffortCacheInvalidations('TestCache', [
        {
          name: 'rejected cache',
          run: async () => {
            calls.push('rejected')
            throw new Error('storage unavailable')
          }
        },
        {
          name: 'unsuccessful cache',
          run: async () => {
            calls.push('unsuccessful')
            return false
          }
        },
        {
          name: 'healthy cache',
          run: async () => {
            calls.push('healthy')
            return true
          }
        }
      ])

      expect(success).toBe(false)
      expect(calls).toEqual(['rejected', 'unsuccessful', 'healthy'])
      expect(warning).toHaveBeenCalledWith(
        '[TestCache] Cache invalidation did not fully succeed: rejected cache: storage unavailable; unsuccessful cache'
      )
    } finally {
      warning.mockRestore()
    }
  })

  test('handles synchronous driver errors and still attempts both external purges', async () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    const calls: string[] = []
    try {
      const ok = await runBestEffortCacheInvalidations('TestCache', [
        {
          name: 'KV',
          run: () => {
            throw new Error('write failed')
          }
        },
        { name: 'Workers Cache', run: async () => calls.push('workers') },
        { name: 'CDN', run: async () => calls.push('cdn') }
      ])
      expect(ok).toBe(false)
      expect(calls).toEqual(['workers', 'cdn'])
    } finally {
      warning.mockRestore()
    }
  })
})

describe('recent-list invalidation during a burst of writes', () => {
  const globals = globalThis as unknown as { useStorage?: unknown }
  const initialStorage = globals.useStorage
  const background: Promise<unknown>[] = []
  const event = { waitUntil: (work: Promise<unknown>) => background.push(work) } as unknown as H3Event
  const invalidate = () => invalidateCommentMutationCaches(event, 'songs/test', 'create')
  const setItem = mock(async () => {})
  let writes: number[]

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 })
    spyOn(console, 'warn').mockImplementation(() => {})
    spyOn(workers, 'purgeWorkersCache').mockResolvedValue(true)
    spyOn(cdn, 'purgeCdnByPrefixes').mockResolvedValue(true)
    background.length = 0
    writes = []
    setItem.mockReset().mockImplementation(async () => {
      if (Date.now() - (writes.at(-1) ?? -Infinity) < 1000) throw new Error('write rate limited')
      writes.push(Date.now())
    })
    globals.useStorage = () => ({ setItem })
  })

  afterEach(() => {
    if (initialStorage === undefined) delete globals.useStorage
    else globals.useStorage = initialStorage
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  test('coalesces new mutations until the reserved retry can run', async () => {
    await invalidate()
    for (const time of [100, 1000, 1100]) {
      jest.advanceTimersByTime(time - Date.now())
      await invalidate()
    }
    jest.advanceTimersByTime(100)
    await Promise.all(background)
    expect(writes).toEqual([0, 1200])
    expect(setItem).toHaveBeenCalledTimes(3)
    expect(workers.purgeWorkersCache).toHaveBeenCalledTimes(5)
    expect(cdn.purgeCdnByPrefixes).toHaveBeenCalledTimes(5)
  })

  test('continues a slow external purge in the background after the response deadline', async () => {
    const started = Promise.withResolvers<undefined>()
    const slow = Promise.withResolvers<boolean>()
    spyOn(workers, 'purgeWorkersCache').mockImplementationOnce(() => {
      started.resolve(undefined)
      return slow.promise
    })
    const response = invalidate()
    await started.promise
    jest.advanceTimersByTime(1000)
    expect(await response).toBe(false)
    expect(cdn.purgeCdnByPrefixes).toHaveBeenCalledTimes(1)
    expect(background).toHaveLength(1)
    slow.resolve(true)
    await Promise.all(background)
  })

  test('allows a slow KV write to finish after responding and spaces the next write from that success', async () => {
    const slow = Promise.withResolvers<undefined>()
    setItem.mockImplementationOnce(async () => {
      await slow.promise
      writes.push(Date.now())
    })
    const response = invalidate()
    jest.advanceTimersByTime(1000)
    expect(await response).toBe(false)
    expect(workers.purgeWorkersCache).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(800)
    slow.resolve(undefined)
    await background[0]
    jest.advanceTimersByTime(100)
    await invalidate()
    jest.advanceTimersByTime(200)
    await Promise.resolve()
    jest.advanceTimersByTime(800)
    await Promise.all(background)
    expect(writes).toEqual([1800, 2900])
    expect(workers.purgeWorkersCache).toHaveBeenCalledTimes(3)
  })
})
