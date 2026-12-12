<script setup lang="ts">
import { wikiProse } from '~/utils/wikiProse'
import type { Page } from '~/shared/types'
import { usePendingPage } from '~/composables/usePendingPage'
import { selectNewestPage } from '~/utils/pageFreshness'
import { sanitizeUnknownMdcDocument, sanitizeUnknownMdcMetadata } from '~/utils/markdown-security'

const route = useRoute()
const { user } = useUserSession()
const { authHint } = useAuthUiHint()
const { isSidebarOpen, setRevision, setCanEdit } = usePageActions()
const { app } = useAppConfig()
const pendingPage = usePendingPage()
const isSignedInForUi = computed(() => Boolean(user.value || authHint.value))

const path = computed(() => pagePathFromParams(route.params.path))
const {
  data: fetchedPage,
  error: fetchError,
  refresh,
  status
} = await useFetch<Page>('/api/page', {
  query: { path }
})

const page = computed(() => selectNewestPage(path.value, fetchedPage.value, pendingPage.value))

watch(
  [fetchedPage, pendingPage],
  ([fetched, pending]) => {
    if (fetched && pending?.path === fetched.path && fetched.revision >= pending.revision) {
      pendingPage.value = null
    }
  },
  { immediate: true }
)

// ページの状態
const pageNotFound = computed(() => !page.value && fetchError.value?.statusCode === 404)
const loadFailed = computed(() => !page.value && !!fetchError.value && !pageNotFound.value)
if (import.meta.server && loadFailed.value) setResponseStatus(fetchError.value?.statusCode || 500)
const isDeleted = computed(() => page.value?.body === '')

// AST をパースして保持（API からは JSON 文字列で届く）
const storedDocument = computed<unknown>(() => {
  if (!page.value?.bodyAst) return null
  try {
    const parsed = typeof page.value.bodyAst === 'string' ? JSON.parse(page.value.bodyAst) : page.value.bodyAst
    return parsed
  } catch {
    return null
  }
})

const mdcAst = computed(() => sanitizeUnknownMdcDocument(storedDocument.value))
const pageMetadata = computed(() => mdcAst.value?.data ?? sanitizeUnknownMdcMetadata(storedDocument.value))

watchEffect(() => {
  setCanEdit(isSignedInForUi.value && !loadFailed.value)
  if (page.value) {
    setRevision(page.value.revision)
  } else {
    setRevision(null)
  }
})

const hasDiscussion = computed(() => {
  return pageMetadata.value?.discussion === true
})

// 未作成・削除済み・旧形式のページは本文更新タグを残し、保存期間は延長しない。
useHtmlCacheTags(path.value, {
  discussion: hasDiscussion.value,
  updatedAt: !isDeleted.value && mdcAst.value ? page.value?.updatedAt : undefined
})

const discussionTitle = computed(() => {
  return pageMetadata.value?.['discussion-title'] || pageMetadata.value?.discussionTitle
})

const pageTitle = computed(() =>
  loadFailed.value ? '読み込みエラー' : pageMetadata.value?.title || (page.value ? path.value : 'Page Not Found')
)
const pageDescription = computed(() => pageMetadata.value?.description || app.description)
const canonicalUrl = computed(() => (path.value === '/' ? app.url : app.url + pageHref(path.value)))

useHead(() => ({
  title: pageTitle.value,
  link: [{ rel: 'canonical', href: canonicalUrl.value }]
}))

useSeoMeta({
  ogTitle: () => pageTitle.value,
  ogDescription: () => pageDescription.value,
  ogUrl: () => canonicalUrl.value,
  ogType: 'article',
  twitterTitle: () => pageTitle.value,
  twitterDescription: () => pageDescription.value
})
</script>

<template>
  <Header />

  <u-container class="flex flex-col lg:flex-row gap-4">
    <!-- デスクトップ用サイドバー -->
    <Sidebar class="hidden lg:block border-r border-default w-[250px] shrink-0" />

    <!-- モバイル用サイドバー (Slideover) -->
    <u-slideover v-model:open="isSidebarOpen" title="Menu" side="left">
      <template #body>
        <Sidebar />
      </template>
    </u-slideover>

    <main class="w-full overflow-hidden">
      <u-alert
        v-if="loadFailed"
        color="error"
        variant="subtle"
        title="ページの読み込みに失敗しました。"
        :actions="[{ label: '再試行', loading: status === 'pending', onClick: () => refresh() }]"
      />
      <!-- ページが存在しない場合 -->
      <template v-else-if="pageNotFound">
        <div class="py-12 text-center">
          <p class="text-muted mb-6 text-lg">このページはまだ存在しません。</p>
          <u-button v-if="isSignedInForUi" size="lg" icon="i-lucide-plus" :to="editPageHref(path)">新規作成</u-button>
        </div>
      </template>

      <!-- 削除済みページ -->
      <template v-else-if="isDeleted">
        <div class="text-center py-12">
          <p class="text-muted mb-6 text-lg">このページは削除されています。</p>
          <u-button v-if="isSignedInForUi" size="lg" icon="i-lucide-rotate-ccw" :to="editPageHref(path)">
            新規作成 または 復元
          </u-button>
        </div>
      </template>

      <!-- 通常のページ表示 -->
      <template v-else-if="page">
        <!-- キャッシュされた AST があれば MDCRenderer を使用し、なければ MDC Components を使用（案Aのフォールバック） -->
        <MDCRenderer v-if="mdcAst" :components="wikiProse" :body="mdcAst.body" :data="mdcAst.data" class="content" />
        <SafeMarkdown v-else :value="page.body" class="content" />

        <!-- ディスカッション機能 -->
        <div v-if="hasDiscussion" class="mt-12 pt-8 border-t border-default">
          <Discussion :key="path" :path="path" :discussion-title="discussionTitle" />
        </div>
        <ClientOnly v-else>
          <u-alert
            v-if="/^#comment-\d+$/.test(route.hash)"
            class="mt-8"
            color="warning"
            title="このページではコメント欄が無効になっています。"
          />
        </ClientOnly>
      </template>
    </main>
  </u-container>
  <Footer />
</template>
