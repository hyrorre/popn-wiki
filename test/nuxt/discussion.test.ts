import { describe, expect, test, vi } from 'vitest'
import { createError, getQuery } from 'h3'
import { defineComponent } from 'vue'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useRouter, useState } from '#imports'
import { flushPromises } from '@vue/test-utils'
import Discussion from '../../components/Discussion.vue'
import { formatDate } from '../../utils/formatDate'

const root = { id: 1, body: 'root', replyTo: null, createdAt: '2026-01-01' }
const child = { id: 2, body: 'child', replyTo: 1, createdAt: '2026-01-02' }
const deep = { id: 3, body: 'deep reply', replyTo: 2, createdAt: '2026-01-03' }

// Renders nested replies like DiscussionComment, so the thread layout shows every loaded comment.
const DiscussionCommentStub = defineComponent({
  name: 'DiscussionComment',
  props: {
    comment: { type: Object, required: true },
    showChildren: { type: Boolean, default: true }
  },
  template: `<div>
    <p class="review-comment" :id="'comment-' + comment.id">{{ comment.body }}</p>
    <template v-if="showChildren">
      <DiscussionComment v-for="reply in comment.children ?? []" :key="reply.id" :comment="reply" />
    </template>
  </div>`
})

const stubs = { DiscussionComment: DiscussionCommentStub, SafeMarkdown: true, MarkdownToolbar: true }

test('reused comment date formatters preserve the configured date and time including invalid inputs', () => {
  const { format } = useAppConfig()
  for (const value of ['2026-01-01T23:45:00Z', '2026-05-01T02:25:00Z', 'invalid']) {
    expect(formatDate(value)).toBe(new Date(value).toLocaleDateString(format.locale, format.dateTimeFormatOptions))
  }
})

describe('Discussion continuations', () => {
  test('retains a reply draft through a failed refresh of a different comment and prevents stale edits', async () => {
    const session = useState('nuxt-session')
    const previous = session.value
    session.value = { user: { id: 1, name: 'Editor' } }
    const gate = Promise.withResolvers<undefined>()
    let failing = true
    let refreshing = false
    const update = registerEndpoint('/api/comment', { method: 'PUT', handler: () => ({ ...root, body: 'Updated' }) })
    const list = registerEndpoint('/api/comment', {
      method: 'GET',
      async handler(event) {
        if (getQuery(event).fresh && failing) {
          refreshing = true
          await gate.promise
          throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
        }
        return {
          total: 2,
          comments: [
            { ...root, userId: 1, body: refreshing ? 'Updated' : 'Old' },
            { ...root, id: 2 }
          ]
        }
      }
    })
    const wrapper = await mountSuspended(Discussion, {
      props: { path: 'reply-during-refresh' },
      global: { stubs: { MarkdownToolbar: true, SafeMarkdown: true } }
    })
    const button = (label: string, selector = '') =>
      wrapper.findAll((selector + ' button').trim()).find((b) => b.text().trim() === label)!
    try {
      await button('返信', '#comment-2').trigger('click')
      await wrapper.get('#comment-2 textarea').setValue('Keep this draft')
      await button('編集', '#comment-1').trigger('click')
      await wrapper.get('#comment-1 textarea').setValue('Updated')
      await button('更新', '#comment-1').trigger('click')
      await vi.waitFor(() => expect(refreshing).toBe(true))
      expect(button('編集', '#comment-1').attributes('disabled')).toBeDefined()
      gate.resolve(undefined)
      await vi.waitFor(() => expect(wrapper.text()).toContain('コメントの読み込みに失敗'))
      expect((wrapper.get('#comment-2 textarea').element as HTMLTextAreaElement).value).toBe('Keep this draft')
      expect(button('編集', '#comment-1').attributes('disabled')).toBeDefined()
      failing = false
      await button('再試行').trigger('click')
      await vi.waitFor(() => expect(wrapper.text()).not.toContain('読み込みに失敗'))
      await button('編集', '#comment-1').trigger('click')
      expect((wrapper.get('#comment-1 textarea').element as HTMLTextAreaElement).value).toBe('Updated')
      expect((wrapper.get('#comment-2 textarea').element as HTMLTextAreaElement).value).toBe('Keep this draft')
    } finally {
      gate.resolve(undefined)
      wrapper.unmount()
      update()
      list()
      session.value = previous
    }
  })

  test('recovers from a failed initial list when posting and locks the draft while sending', async () => {
    const session = useState('nuxt-session')
    const previous = session.value
    session.value = { user: { name: 'Editor' } }
    const gate = Promise.withResolvers<undefined>()
    const post = vi.fn(async () => {
      await gate.promise
      return root
    })
    const stopPost = registerEndpoint('/api/comment', { method: 'POST', handler: post })
    const stopList = registerEndpoint('/api/comment', {
      method: 'GET',
      handler(event) {
        if (!getQuery(event).fresh) throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
        return { total: 1, comments: [root] }
      }
    })
    const wrapper = await mountSuspended(Discussion, { props: { path: 'failed-initial-list' }, global: { stubs } })
    try {
      expect(wrapper.text()).toContain('コメントの読み込みに失敗')
      await wrapper.get('textarea').setValue(root.body)
      await wrapper
        .findAll('button')
        .find((button) => button.text().trim() === '送信')!
        .trigger('click')
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce())
      expect(wrapper.get('textarea').element.disabled).toBe(true)
      gate.resolve(undefined)
      await vi.waitFor(() => expect(wrapper.get('.review-comment').text()).toBe(root.body))
      expect(wrapper.text()).not.toContain('コメントの読み込みに失敗')
      expect(wrapper.get('textarea').element.disabled).toBe(false)
    } finally {
      gate.resolve(undefined)
      wrapper.unmount()
      stopList()
      stopPost()
      session.value = previous
    }
  })

  test('discards a late refresh from an earlier change on the same page', async () => {
    const gate = Promise.withResolvers<undefined>()
    let changes = 0
    const stop = registerEndpoint('/api/comment', {
      method: 'GET',
      async handler(event) {
        if (!getQuery(event).fresh) return { total: 1, comments: [root] }
        if (++changes === 1) {
          await gate.promise
          return { total: 1, comments: [{ ...root, body: 'Stale comment' }] }
        }
        return { total: 0, comments: [] }
      }
    })
    const wrapper = await mountSuspended(Discussion, { props: { path: 'delayed-change' }, global: { stubs } })
    try {
      const refresh = wrapper.getComponent(DiscussionCommentStub).vm.$attrs.onRefresh as () => Promise<void>
      const earlier = refresh()
      await vi.waitFor(() => expect(changes).toBe(1))
      await refresh()
      await vi.waitFor(() => expect(wrapper.text()).toContain('コメントはまだありません。'))
      gate.resolve(undefined)
      await earlier
      await flushPromises()
      expect(wrapper.text()).not.toContain('Stale comment')
      expect(wrapper.text()).toContain('コメントはまだありません。')
    } finally {
      gate.resolve(undefined)
      wrapper.unmount()
      stop()
    }
  })

  test('follows the latest hash even while another page is being loaded', async () => {
    const router = useRouter()
    const gate = Promise.withResolvers<undefined>()
    let waiting = false
    const path = 'rapid-hash-changes'
    const requested: string[] = []
    const position = registerEndpoint('/api/comment/position', {
      handler: (event) => {
        const id = String(getQuery(event).id)
        requested.push(id)
        return { offset: id === '23' ? 0 : 20 }
      }
    })
    const list = registerEndpoint('/api/comment', {
      handler: async (event) => {
        if (getQuery(event).page === '2') {
          waiting = true
          await gate.promise
          return { comments: [root, child], total: 21 }
        }
        return { comments: [{ ...root, id: 23 }], total: 21 }
      }
    })
    const wrapper = await mountSuspended(Discussion, {
      route: '/' + path + '#comment-2',
      props: { path },
      global: { stubs }
    })
    try {
      await vi.waitFor(() => expect(waiting).toBe(true))
      await router.push('/' + path + '#comment-23')
      gate.resolve(undefined)
      await vi.waitFor(() => expect(requested).toContain('23'))
      await vi.waitFor(() => expect(wrapper.find('#comment-23').exists()).toBe(true))
      expect(wrapper.find('#comment-2').exists()).toBe(false)
    } finally {
      gate.resolve(undefined)
      wrapper.unmount()
      position()
      list()
    }
  })

  test('retries the failed page of a linked reply and scrolls to it', async () => {
    const path = 'retry-linked-reply'
    let failing = true
    const position = registerEndpoint('/api/comment/position', { handler: () => ({ offset: 20 }) })
    const list = registerEndpoint('/api/comment', {
      handler: (event) => {
        if (getQuery(event).page !== '2') return { comments: [{ ...root, id: 23 }], total: 21 }
        if (failing) throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
        return { comments: [root, child], total: 21 }
      }
    })
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    const wrapper = await mountSuspended(Discussion, {
      attachTo: document.body,
      route: '/' + path + '#comment-2',
      props: { path },
      global: { stubs }
    })
    try {
      await vi.waitFor(() => expect(wrapper.text()).toContain('コメントの読み込みに失敗'))
      expect(wrapper.text()).not.toContain('コメントはまだありません')
      failing = false
      await wrapper
        .findAll('button')
        .find((b) => b.text() === '再試行')!
        .trigger('click')
      await vi.waitFor(() => expect(scroll.mock.contexts).toContain(wrapper.get('#comment-2').element))
      expect(wrapper.text()).not.toContain('失敗')
    } finally {
      wrapper.unmount()
      scroll.mockRestore()
      position()
      list()
    }
  })

  test('opens a reply on an older page and follows hash changes without remounting', async () => {
    const router = useRouter()
    const path = 'linked-discussion'
    const latest = { ...root, id: 23, body: 'Latest' }
    const requested: string[] = []
    const position = registerEndpoint('/api/comment/position', {
      handler(event) {
        const { id } = getQuery(event)
        requested.push(String(id))
        return { offset: id === '23' ? 0 : 20 }
      }
    })
    const list = registerEndpoint('/api/comment', {
      handler: (event) => ({ comments: getQuery(event).page === '2' ? [root, child] : [latest], total: 21 })
    })
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
    try {
      const wrapper = await mountSuspended(Discussion, {
        attachTo: document.body,
        route: '/' + path + '#comment-2',
        props: { path },
        global: { stubs }
      })
      await vi.waitFor(() => expect(wrapper.find('#comment-2').exists()).toBe(true))
      await vi.waitFor(() => expect(scroll.mock.contexts).toContain(wrapper.get('#comment-2').element))
      await router.push('/' + path + '#comment-1')
      await vi.waitFor(() => expect(scroll.mock.contexts).toContain(wrapper.get('#comment-1').element))
      await router.push('/' + path + '#comment-23')
      await vi.waitFor(() => expect(wrapper.find('#comment-23').exists()).toBe(true))
      expect(requested).toEqual(['2', '23'])
      wrapper.unmount()
    } finally {
      scroll.mockRestore()
      position()
      list()
    }
  })

  test('fetches a linked reply directly when the cached page omits the target', async () => {
    const position = registerEndpoint('/api/comment/position', { handler: () => ({ offset: 20 }) })
    const list = registerEndpoint('/api/comment', {
      handler(event) {
        const { threadId } = getQuery(event)
        return threadId === '3' ? { comments: [deep], total: 1 } : { comments: [root], total: 21 }
      }
    })
    const wrapper = await mountSuspended(Discussion, {
      route: '/omitted-reply#comment-3',
      props: { path: 'omitted-reply' },
      global: { stubs }
    })
    try {
      await vi.waitFor(() => expect(wrapper.get('#comment-3').text()).toBe('deep reply'))
      expect(wrapper.findAll('#comment-3')).toHaveLength(1)
      expect(wrapper.get('#comment-1').text()).toBe('root')
    } finally {
      wrapper.unmount()
      position()
      list()
    }
  })

  test('loads omitted replies without duplicating the boundary comment', async () => {
    let requestedThread: unknown
    const unregister = registerEndpoint('/api/comment', {
      handler: (event) => {
        const { threadId } = getQuery(event)
        if (threadId) {
          requestedThread = threadId
          return { comments: [child, deep], total: 1, continuationIds: [], truncated: false }
        }
        return { comments: [root, child], total: 1, continuationIds: [2], truncated: true }
      }
    })
    try {
      const wrapper = await mountSuspended(Discussion, {
        props: { path: 'discussion-test' },
        global: { stubs }
      })
      const loadButton = wrapper.findAll('button').find((button) => button.text() === '続きの返信を読み込む')!
      await loadButton.trigger('click')
      await vi.waitFor(() => expect(requestedThread).toBe('2'))
      await vi.waitFor(() => expect(wrapper.findAll('.review-comment')).toHaveLength(3))
      expect(wrapper.text()).toContain('deep reply')
      expect(wrapper.text()).not.toContain('続きの返信を読み込む')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })
})

describe('Discussion controls', () => {
  test('returns to an available page when another user deletes the last root', async () => {
    let total = 21
    const pages: string[] = []
    const unregister = registerEndpoint('/api/comment', {
      handler: (event) => {
        const page = String(getQuery(event).page)
        pages.push(page)
        return { comments: page === '2' ? [] : [{ ...root, body: 'Count ' + total }], total }
      }
    })
    const wrapper = await mountSuspended(Discussion, {
      route: '/remote-deletion',
      props: { path: 'remote-deletion' },
      global: {
        stubs: {
          ...stubs,
          UPagination: { template: `<button class="more" @click="$emit('update:page', 2)">Next</button>` }
        }
      }
    })
    try {
      total = 20
      await wrapper.get('.more').trigger('click')
      await vi.waitFor(() => expect(wrapper.text()).toContain('Count 20'))
      expect(pages).toEqual(['1', '2', '1'])
    } finally {
      wrapper.unmount()
      unregister()
    }
  })

  test.each([21, 41, 1])('clamps the active page after deleting the last of %i roots', async (initial) => {
    let total = initial
    const pages: number[] = []
    const last = Math.ceil(initial / 20)
    const unregister = registerEndpoint('/api/comment', {
      handler(event) {
        const page = Number(getQuery(event).page)
        pages.push(page)
        const offset = (page - 1) * 20
        return {
          total,
          comments: Array.from({ length: Math.min(20, total - offset) }, (_, index) => ({
            ...root,
            id: offset + index + 1,
            body: 'Root ' + (offset + index + 1)
          }))
        }
      }
    })
    try {
      const wrapper = await mountSuspended(Discussion, {
        props: { path: 'delete-last-' + initial },
        global: {
          stubs: {
            ...stubs,
            UPagination: { template: `<button class="last" @click="$emit('update:page', ${last})">Last</button>` },
            DiscussionComment: {
              props: ['comment'],
              template: `<button class="remove" @click="$emit('refresh')">{{ comment.body }}</button>`
            }
          }
        }
      })
      if (last > 1) await wrapper.get('.last').trigger('click')
      await vi.waitFor(() => expect(wrapper.get('.remove').text()).toBe('Root ' + initial))
      total--
      await wrapper.get('.remove').trigger('click')
      await vi.waitFor(() => expect(wrapper.findAll('.remove')).toHaveLength(total ? 20 : 0))
      expect(pages.at(-1)).toBe(Math.max(1, last - 1))
      expect(wrapper.text().includes('コメントはまだありません。')).toBe(total === 0)
      if (total) expect(wrapper.findAll('.remove').at(-1)?.text()).toBe('Root ' + total)
      wrapper.unmount()
    } finally {
      unregister()
    }
  })

  test('keeps the layout toggle and reply collapsing hidden', async () => {
    const unregister = registerEndpoint('/api/comment', {
      handler: () => ({ comments: [root, child], total: 1, continuationIds: [], truncated: false })
    })
    try {
      const wrapper = await mountSuspended(Discussion, {
        props: { path: 'discussion-controls' },
        global: { stubs }
      })
      await vi.waitFor(() => expect(wrapper.findAll('.review-comment')).toHaveLength(2))
      expect(wrapper.text()).not.toContain('表示形式')
      expect(wrapper.text()).not.toContain('返信を折りたたむ')
      expect(wrapper.findAll('button').map((button) => button.text())).not.toContain('フラット')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })
})
