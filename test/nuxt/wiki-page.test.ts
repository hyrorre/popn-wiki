import { describe, expect, test } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { parseMarkdown } from '@nuxtjs/mdc/runtime'
import { useRouter } from '#imports'
import WikiPage from '../../pages/[...path].vue'
import { sanitizeUnknownMdcMetadata } from '../../utils/markdown-security'

describe('wiki link navigation', () => {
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
