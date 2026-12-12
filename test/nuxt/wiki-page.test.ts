import { describe, expect, test, vi } from 'vitest'
import { createError } from 'h3'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { parseMarkdown } from '@nuxtjs/mdc/runtime'
import { useRouter } from '#imports'
import { editPageHref, pageHref, pagePathFromParams } from '../../utils/pageHref'
import WikiPage from '../../pages/[...path].vue'
import { sanitizeUnknownMdcMetadata } from '../../utils/markdown-security'

describe('wiki link navigation', () => {
  test('round-trips names with URL delimiters through view and edit routes', async () => {
    const router = useRouter()
    for (const name of ['/', 'editor/難易度 #1?2%', '曲名/%23', 'genre/%2F']) {
      for (const link of [pageHref(name), editPageHref(name)]) {
        const route = router.resolve(link)
        expect(pagePathFromParams(route.params.path)).toBe(name)
        expect(route.hash).toBe('')
        expect(route.query).toEqual({})
      }
    }
  })

  test('removes only the legacy query and keeps the fragment on client navigation', async () => {
    const router = useRouter()
    await router.push('/genre/popn?idx=wiki#comment-42')
    expect(router.currentRoute.value.fullPath).toBe('/genre/popn#comment-42')
    await router.push('/genre/popn?do=media&ns=wiki')
    expect(router.currentRoute.value.fullPath).toBe('/genre/popn')
    await router.push('/genre/popn?player')
    expect(router.currentRoute.value.fullPath).toBe('/genre/popn?player')
  })
})

describe('stored page metadata', () => {
  test('can retry a failed page request without offering to create a new page', async () => {
    let unavailable = true
    const path = 'retry-after-error'
    const unregister = registerEndpoint('/api/page', {
      handler: () => {
        if (unavailable) throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
        return { path, title: 'Recovered', body: 'Recovered page', revision: 1 }
      }
    })
    const wrapper = await mountSuspended(WikiPage, {
      route: '/' + path,
      global: { stubs: { Header: true, Footer: true, Sidebar: true, USlideover: true } }
    })
    try {
      expect(wrapper.text()).toContain('ページの読み込みに失敗しました。')
      expect(wrapper.text()).not.toContain('このページはまだ存在しません。')
      unavailable = false
      await wrapper
        .findAll('button')
        .find((button) => button.text() === '再試行')!
        .trigger('click')
      await vi.waitFor(() => expect(wrapper.text()).toContain('Recovered page'))
      expect(wrapper.text()).not.toContain('ページの読み込みに失敗しました。')
    } finally {
      wrapper.unmount()
      unregister()
    }
  })

  test('keeps discussion and metadata when an old table AST requires fresh rendering', async () => {
    const body = [
      '---',
      'title: Table page',
      'description: Table description',
      'discussion: true',
      'discussion-title: Table discussion',
      'component: iframe',
      '---',
      '| A | B |',
      '| --- | --- |',
      '| Joined | > |'
    ].join('\n')
    const legacy = await parseMarkdown(body)
    const unregister = registerEndpoint('/api/page', {
      handler: () => ({
        path: 'metadata-review',
        title: 'Table page',
        revision: 1,
        body,
        bodyAst: JSON.stringify(legacy)
      })
    })
    try {
      const wrapper = await mountSuspended(WikiPage, {
        route: '/metadata-review',
        global: {
          stubs: {
            Header: true,
            Footer: true,
            Sidebar: true,
            USlideover: true,
            Discussion: { props: ['discussionTitle'], template: '<div data-discussion>{{ discussionTitle }}</div>' }
          }
        }
      })
      expect(wrapper.get('[data-discussion]').text()).toBe('Table discussion')
      expect(wrapper.get('tbody td').attributes('colspan')).toBe('2')
      expect(wrapper.find('iframe').exists()).toBe(false)
      expect(sanitizeUnknownMdcMetadata(legacy)).toMatchObject({
        title: 'Table page',
        description: 'Table description',
        discussion: true
      })
      expect(sanitizeUnknownMdcMetadata(legacy)).not.toHaveProperty('component')
      wrapper.unmount()
    } finally {
      unregister()
    }
  })
})
