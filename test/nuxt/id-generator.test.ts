import { mountSuspended } from '@nuxt/test-utils/runtime'
import { expect, test, vi } from 'vitest'
import { useRouter, useState } from '#imports'
import IdGenerator from '../../components/mdc/IdGenerator.vue'

test.each([
  { loggedIn: false, query: '' },
  { loggedIn: false, query: '?LinkName' },
  { loggedIn: true, query: '' },
  { loggedIn: true, query: '?LinkName' }
])('resets the input and output with session=$loggedIn and query=$query', async ({ loggedIn, query }) => {
  const session = useState('nuxt-session')
  const previous = session.value
  session.value = loggedIn ? { user: { name: 'Editor' } } : null
  const router = useRouter()
  const wrapper = await mountSuspended(IdGenerator, { route: '/name-generator' + query })
  try {
    const input = wrapper.get('input')
    const defaultName = loggedIn ? 'Editor' : ''
    expect(input.element.value).toBe(query ? 'LinkName' : defaultName)
    await input.setValue('SampleName')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === '出力')!
      .trigger('click')
    await vi.waitFor(() => expect(wrapper.text()).toContain('SampleNameさんのID'))
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'リセット')!
      .trigger('click')
    expect(input.element.value).toBe(defaultName)
    expect(wrapper.text()).not.toContain('さんのID')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({}))
  } finally {
    wrapper.unmount()
    session.value = previous
  }
})
