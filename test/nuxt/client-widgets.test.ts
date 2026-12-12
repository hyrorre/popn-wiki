import { describe, expect, test, vi } from 'vitest'
import { createError, getQuery } from 'h3'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useState } from '#imports'
import ProfilePage from '../../pages/profile.vue'
import ImageList from '../../components/mdc/ImageList.vue'
import ImageUploader from '../../components/mdc/ImageUploader.vue'
import RecentComments from '../../components/mdc/RecentComments.vue'
import RecentEdits from '../../components/mdc/RecentEdits.vue'

test('loads profile fields only after a signed-in user enters the profile page', async () => {
  const session = useState('nuxt-session')
  const previous = session.value
  session.value = null
  const user = { id: 1, name: 'Editor', email: 'user@example.com', avatar: '' }
  const profile = vi.fn(() => user)
  const unregister = registerEndpoint('/api/profile', { handler: profile })
  const wrapper = await mountSuspended(ProfilePage, {
    route: '/profile',
    global: { stubs: { Header: true, Footer: true, ProfileEmail: true, ProfileDelete: true } }
  })
  try {
    expect(wrapper.text()).toContain('ログインが必要です。')
    expect(profile).not.toHaveBeenCalled()
    session.value = { user }
    await vi.waitFor(() => expect(wrapper.get('input').element.value).toBe('Editor'))
    expect(profile).toHaveBeenCalledTimes(1)
    session.value = null
    await vi.waitFor(() => expect(wrapper.find('input').exists()).toBe(false))
  } finally {
    wrapper.unmount()
    unregister()
    session.value = previous
  }
})

// 最近の編集・コメント・画像一覧は、キャッシュ済み HTML を古くしないよう SSR せず、ブラウザで取得する。
describe('client-loaded widgets', () => {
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

  test('ImageUploader copies a Markdown link rooted at the public image URL', async () => {
    const filename = '譜面 #1?.png'
    const unregister = registerEndpoint('/api/image', {
      method: 'POST',
      handler: () => ({ filename, url: filename })
    })
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    const wrapper = await mountSuspended(ImageUploader, { route: '/nested/upload' })
    try {
      const input = wrapper.get('input[type="file"]')
      Object.defineProperty(input.element, 'files', { value: [new File(['image'], filename, { type: 'image/png' })] })
      await input.trigger('change')
      const link = `![${filename}](/api/image/${encodeURIComponent(filename)})`
      await vi.waitFor(() => expect(wrapper.get('code').text()).toBe(link))
      await wrapper
        .findAll('button')
        .find((button) => button.text() === 'コピー')!
        .trigger('click')
      expect(copied).toHaveBeenCalledWith(link)
    } finally {
      wrapper.unmount()
      copied.mockRestore()
      unregister()
    }
  })

  test('ImageList loads the image list in the browser', async () => {
    const unregister = registerEndpoint('/api/image', {
      handler: () => ({
        images: [{ name: 'score.png', url: '/api/image/score.png', created_at: '2026-12-01T00:00:00Z' }],
        hasMore: false
      })
    })
    try {
      const wrapper = await mountSuspended(ImageList)
      await vi.waitFor(() => expect(wrapper.text()).toContain('score.png'))
      expect(wrapper.text()).not.toContain('読み込み中...')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })

  test('ImageList reports a failed load instead of claiming there are no images', async () => {
    const unregister = registerEndpoint('/api/image', {
      handler: () => {
        throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
      }
    })
    try {
      const wrapper = await mountSuspended(ImageList)
      await vi.waitFor(() => expect(wrapper.text()).toContain('画像一覧を読み込めませんでした。'))
      expect(wrapper.text()).not.toContain('画像がありません。')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })
})
