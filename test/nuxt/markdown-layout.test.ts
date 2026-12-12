import { describe, expect, test } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { MDCRenderer } from '#components'
import SafeMarkdown from '../../components/SafeMarkdown.vue'
import Sortable from '../../components/mdc/Sortable.vue'
import { parseSafeMarkdown } from '../../server/utils/markdown'

const value =
  '<div style="text-align:center;position:fixed;display:none"><ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby><img src="/example.png" style="width:160px;max-width:100%;height:auto;top:0;background:url(https://example.com)"></div>\n\nText[^a]\n\n[^a]: A footnote'
describe('safe HTML layout', () => {
  for (const mode of ['preview', 'stored'] as const) {
    test(`keeps ruby, alignment, image dimensions and footnote structure in ${mode}`, async () => {
      const { ast } = await parseSafeMarkdown(value)
      const wrapper =
        mode === 'preview'
          ? await mountSuspended(SafeMarkdown, { props: { value } })
          : await mountSuspended(MDCRenderer, { props: { body: ast.body, data: ast.data } })
      expect(wrapper.get('ruby rt').text()).toBe('かんじ')
      const block = wrapper.get('ruby').element.parentElement!
      expect(block.style.textAlign).toBe('center')
      expect(block.style.position).toBe('')
      expect(block.style.display).toBe('')
      const image = wrapper.get('img').element
      expect(image.style.width).toBe('160px')
      expect(image.style.maxWidth).toBe('100%')
      expect(image.style.height).toBe('auto')
      expect(image.style.top).toBe('')
      expect(image.style.background).toBe('')
      expect(wrapper.find('section.footnotes').exists()).toBe(true)
      wrapper.unmount()
    })
  }
})

test('sorts plain rows in both directions and keeps vertically merged rows together', async () => {
  for (const merged of [false, true]) {
    const source = [
      '::sortable',
      '| Song | Level |',
      '| --- | --- |',
      '| A | 3 |',
      merged ? '| ~ | 1 |' : '| C | 1 |',
      '| B | 2 |',
      '::'
    ].join('\n')
    const wrapper = await mountSuspended(SafeMarkdown, {
      props: { value: source },
      attrs: { components: { sortable: Sortable } },
      global: { components: { Sortable }, stubs: { Icon: true } }
    })
    const levels = () => wrapper.findAll('tbody tr').map((row) => row.findAll('td').at(-1)?.text())
    const header = wrapper.findAll('thead th')[1]!
    expect(levels()).toEqual(['3', '1', '2'])
    expect(header.attributes('title')).toBe(merged ? undefined : 'クリックでソート')
    await header.trigger('click')
    expect(levels()).toEqual(merged ? ['3', '1', '2'] : ['1', '2', '3'])
    await header.trigger('click')
    expect(levels()).toEqual(merged ? ['3', '1', '2'] : ['3', '2', '1'])
    if (merged) expect(wrapper.get('tbody td[rowspan="2"]').text()).toBe('A')
    wrapper.unmount()
  }
})

const legacyValue =
  '<nobr>No break</nobr> after <font color="red" size="+1">red</font>\n\n' +
  '<center>\n\nCentered\n\n</center>\n\n' +
  '<span class="nobr">Class</span> <span style="white-space:nowrap">Style</span>'
describe('legacy HTML tags', () => {
  for (const mode of ['preview', 'stored'] as const) {
    test(`renders obsolete tags as plain elements in ${mode}`, async () => {
      const { ast } = await parseSafeMarkdown(legacyValue)
      const wrapper =
        mode === 'preview'
          ? await mountSuspended(SafeMarkdown, { props: { value: legacyValue } })
          : await mountSuspended(MDCRenderer, { props: { body: ast.body, data: ast.data } })
      const paragraph = wrapper.get('nobr').element.parentElement!
      expect(paragraph.tagName).toBe('P')
      expect(paragraph.textContent).toBe('No break after red')
      const font = wrapper.get('font')
      expect(font.attributes('color')).toBe('red')
      expect(font.attributes('size')).toBe('4')
      expect(wrapper.get('center').text()).toBe('Centered')
      expect(wrapper.get('span.nobr').text()).toBe('Class')
      expect((wrapper.get('span[style]').element as HTMLElement).style.whiteSpace).toBe('nowrap')
      wrapper.unmount()
    })
  }
})
