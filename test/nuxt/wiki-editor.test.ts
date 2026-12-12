import { flushPromises } from '@vue/test-utils'
import { createError, readBody } from 'h3'
import { describe, expect, test, vi } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useRouter, useState } from '#imports'
import WikiEditor from '../../components/WikiEditor.vue'
import EditPage from '../../pages/edit/[...path].vue'
import { editPageHref, pageHref } from '../../utils/pageHref'

const savedPage = {
  path: 'characterization/editor',
  title: 'Changed',
  revision: 4,
  body: '# Changed',
  bodyAst: null,
  message: 'UI test',
  minor: 1,
  createdBy: '101',
  updatedBy: '101',
  createdAt: '2026-08-12T00:00:00.000Z',
  updatedAt: '2026-08-12T00:00:00.000Z'
}

function registerHistoryEndpoint() {
  return registerEndpoint('/api/page/history', {
    method: 'GET',
    handler: () => []
  })
}

describe('edit page', () => {
  const stubs = {
    Header: true,
    Footer: true,
    USlideover: true,
    Sidebar: true,
    UTooltip: { inheritAttrs: false, template: '<slot />' },
    SafeMarkdown: true,
    UModal: true
  }

  test('keeps a draft through a failed reload after a conflict and locks input while replacing it', async () => {
    const path = 'reload-conflict'
    const gate = Promise.withResolvers<undefined>()
    const session = useState('nuxt-session')
    const previous = session.value
    session.value = { user: { name: 'Editor' } }
    let failing = false
    let loaded = false
    const history = registerHistoryEndpoint()
    const page = registerEndpoint('/api/page', {
      method: 'GET',
      handler: async () => {
        if (failing) {
          loaded = true
          await gate.promise
          throw createError({ statusCode: 503, statusMessage: 'Unavailable' })
        }
        return { ...savedPage, path, revision: loaded ? 5 : 4, body: loaded ? 'Other update' : 'Old' }
      }
    })
    const save = registerEndpoint('/api/page', {
      method: 'PUT',
      handler: () => {
        throw createError({ statusCode: 409, data: { latestRevision: 5 } })
      }
    })
    const wrapper = await mountSuspended(EditPage, { route: editPageHref(path), global: { stubs } })
    const button = (text: string) => wrapper.findAll('button').find((b) => b.text().trim() === text)!
    try {
      await wrapper.get('textarea').setValue('Unsaved draft')
      await button('保存').trigger('click')
      await vi.waitFor(() => expect(wrapper.text()).toContain('競合が発生'))
      failing = true
      await button('最新版を再読込').trigger('click')
      await vi.waitFor(() => expect(loaded).toBe(true))
      expect(wrapper.get('textarea').element.disabled).toBe(true)
      gate.resolve(undefined)
      await vi.waitFor(() => expect(wrapper.text()).toContain('再読込に失敗'))
      expect(wrapper.get('textarea').element.value).toBe('Unsaved draft')
      expect(wrapper.get('textarea').element.disabled).toBe(false)
      expect(wrapper.getComponent(WikiEditor).props('baseRevision')).toBe(4)
      failing = false
      await button('最新版を再読込').trigger('click')
      await vi.waitFor(() => expect(wrapper.get('textarea').element.value).toBe('Other update'))
      expect(wrapper.getComponent(WikiEditor).props('baseRevision')).toBe(5)
    } finally {
      gate.resolve(undefined)
      wrapper.unmount()
      history()
      page()
      save()
      session.value = previous
    }
  })

  test('warns about unrecoverable draft changes before deleting the page', async () => {
    const path = 'delete-draft'
    const session = useState('nuxt-session')
    const previous = session.value
    session.value = { user: { name: 'Editor' } }
    const history = registerHistoryEndpoint()
    const page = registerEndpoint('/api/page', { method: 'GET', handler: () => ({ ...savedPage, path }) })
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    const remove = vi.fn(() => ({ ...savedPage, path, body: '' }))
    const unregister = registerEndpoint('/api/page', { method: 'DELETE', handler: remove })
    const wrapper = await mountSuspended(EditPage, { route: editPageHref(path), global: { stubs } })
    try {
      await wrapper.get('textarea').setValue('Unsaved draft')
      await wrapper
        .findAll('button')
        .find((b) => b.text().includes('このページを削除する'))!
        .trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/未保存.*復元できません/))
      expect(remove).not.toHaveBeenCalled()
      expect(wrapper.get('textarea').element.value).toBe('Unsaved draft')
    } finally {
      wrapper.unmount()
      history()
      page()
      unregister()
      vi.unstubAllGlobals()
      session.value = previous
    }
  })

  test('preserves a literal %2F after saving and keeps the old editor locked until it unmounts', async () => {
    const path = 'songs/A%2FB'
    const router = useRouter()
    const session = useState('nuxt-session')
    const pending = useState('pending-page')
    const previous = session.value
    session.value = { user: { name: 'Editor' } }
    const history = registerHistoryEndpoint()
    const page = registerEndpoint('/api/page', { method: 'GET', handler: () => ({ ...savedPage, path }) })
    const save = registerEndpoint('/api/page', { method: 'PUT', handler: () => ({ ...savedPage, path, revision: 5 }) })
    const wrapper = await mountSuspended(EditPage, { route: editPageHref(path), global: { stubs } })
    try {
      await wrapper.get('textarea').setValue('New draft')
      await wrapper
        .findAll('button')
        .find((b) => b.text().trim() === '保存')!
        .trigger('click')
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(pageHref(path)))
      await flushPromises()
      expect(wrapper.get('textarea').element.disabled).toBe(true)
    } finally {
      wrapper.unmount()
      history()
      page()
      save()
      pending.value = null
      session.value = previous
    }
  })
})

describe('WikiEditor', () => {
  test('submits the current body and emits the saved page', async () => {
    const unregisterHistory = registerHistoryEndpoint()
    const gate = Promise.withResolvers<undefined>()
    let receivedBody: unknown
    const unregisterSave = registerEndpoint('/api/page', {
      method: 'PUT',
      handler: async (event) => {
        receivedBody = await readBody(event)
        await gate.promise
        return savedPage
      }
    })

    try {
      const wrapper = await mountSuspended(WikiEditor, {
        props: {
          path: savedPage.path,
          initialBody: '# Before',
          baseRevision: 3
        },
        global: {
          stubs: {
            UTooltip: { inheritAttrs: false, template: '<slot />' },
            MDC: true,
            UModal: true
          }
        }
      })

      await wrapper.get('textarea').setValue(savedPage.body)
      const saveButton = wrapper.findAll('button').find((button) => button.text().trim() === '保存')
      expect(saveButton).toBeDefined()
      await saveButton!.trigger('click')
      await vi.waitFor(() => expect(receivedBody).toBeDefined())
      expect(wrapper.get('textarea').element.disabled).toBe(true)
      expect(wrapper.get('input[type="text"]').attributes()).toHaveProperty('disabled')
      const toolbar = wrapper.findAll('.markdown-toolbar button')
      expect(toolbar.length).toBeGreaterThan(0)
      expect(toolbar.every((button) => button.element.hasAttribute('disabled'))).toBe(true)
      expect(wrapper.emitted('saved')).toBeUndefined()
      gate.resolve(undefined)
      await vi.waitFor(() => expect(saveButton!.text().trim()).toBe('保存'))

      expect(receivedBody).toEqual({
        path: savedPage.path,
        body: savedPage.body,
        baseRevision: 3,
        message: '',
        minor: 0
      })
      expect(wrapper.emitted('saved')?.[0]).toEqual([savedPage])
    } finally {
      gate.resolve(undefined)
      unregisterSave()
      unregisterHistory()
    }
  })

  test('emits the latest revision returned by a conflict response', async () => {
    const unregisterHistory = registerHistoryEndpoint()
    const unregisterSave = registerEndpoint('/api/page', {
      method: 'PUT',
      handler: () => {
        throw createError({
          statusCode: 409,
          statusMessage: 'Revision conflict.',
          data: { latestRevision: 7 }
        })
      }
    })

    try {
      const wrapper = await mountSuspended(WikiEditor, {
        props: {
          path: savedPage.path,
          initialBody: '# Before',
          baseRevision: 3
        },
        global: {
          stubs: {
            MarkdownToolbar: true,
            MDC: true,
            UModal: true
          }
        }
      })
      const saveButton = wrapper.findAll('button').find((button) => button.text().trim() === '保存')

      await saveButton!.trigger('click')
      await flushPromises()

      expect(wrapper.emitted('conflict')?.[0]).toEqual([7])
      expect(wrapper.get('textarea').element.disabled).toBe(false)
    } finally {
      unregisterSave()
      unregisterHistory()
    }
  })
})
