import { describe, expect, test, vi } from 'vitest'
import { getQuery } from 'h3'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import RecentComments from '../../components/mdc/RecentComments.vue'
import RecentEdits from '../../components/mdc/RecentEdits.vue'

// 最近の編集・コメントはキャッシュ済み HTML を古くしないよう SSR せず、ブラウザで取得する。
describe('recent list widgets', () => {
  test('RecentEdits loads the list in the browser', async () => {
    let requestedQuery: Record<string, unknown> | undefined
    const unregister = registerEndpoint('/api/page/recent', {
      handler: (event) => {
        requestedQuery = getQuery(event)
        return {
          data: [
            {
              path: 'genre/popn',
              revision: 3,
              message: '',
              updatedBy: 1,
              updatedAt: '2026-12-01T00:00:00Z',
              title: 'ポップン'
            }
          ],
          total: 1
        }
      }
    })
    try {
      const wrapper = await mountSuspended(RecentEdits, { props: { limit: 5 } })
      await vi.waitFor(() => expect(wrapper.text()).toContain('ポップン'))
      expect(wrapper.text()).not.toContain('読み込み中...')
      expect(requestedQuery).toMatchObject({ limit: '5', page: '1', includeMinor: 'false' })
      wrapper.unmount()
    } finally {
      unregister()
    }
  })

  test('RecentComments loads the list in the browser', async () => {
    const unregister = registerEndpoint('/api/comment/recent', {
      handler: () => ({
        data: [{ path: 'genre/popn', title: 'ポップン', created_at: '2026-12-01T00:00:00Z', commenter: 'commenter-a' }],
        total: 1
      })
    })
    try {
      const wrapper = await mountSuspended(RecentComments, { props: { limit: 5 } })
      await vi.waitFor(() => expect(wrapper.text()).toContain('commenter-a'))
      expect(wrapper.text()).toContain('ポップン')
      expect(wrapper.text()).not.toContain('読み込み中...')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })

  test('shows the empty message once an empty list arrives', async () => {
    const unregister = registerEndpoint('/api/comment/recent', { handler: () => ({ data: [], total: 0 }) })
    try {
      const wrapper = await mountSuspended(RecentComments, { props: { limit: 5 } })
      await vi.waitFor(() => expect(wrapper.text()).toContain('最近のコメントはありません。'))
      wrapper.unmount()
    } finally {
      unregister()
    }
  })
})
