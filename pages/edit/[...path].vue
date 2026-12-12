<script setup lang="ts">
import type { Page } from '~/shared/types'
import { usePendingPage } from '~/composables/usePendingPage'

const route = useRoute()
const { user } = useUserSession()
const { isSidebarOpen, setRevision, setCanEdit } = usePageActions()
const { app } = useAppConfig()
const pendingPage = usePendingPage()

const conflictMessage = ref('')
const reloading = ref(false)
const deleting = ref(false)
const isSaved = ref(false)
const editorRef = ref()

const path = pagePathFromParams(route.params.path)

onBeforeRouteLeave(() => {
  if (editorRef.value?.isDirty && !isSaved.value) {
    if (!confirm('変更が保存されていません。移動しますか？')) {
      return false
    }
  }
})

// ブラウザを閉じる際のアラート
const beforeUnload = (e: BeforeUnloadEvent) => {
  if (editorRef.value?.isDirty && !isSaved.value) {
    e.preventDefault()
    e.returnValue = ''
  }
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload))

const {
  data: page,
  error: fetchError,
  status,
  refresh
} = await useFetch<Page>('/api/page', {
  query: { path, fresh: '1' }
})

// ページの状態
const pageNotFound = computed(() => !page.value && fetchError.value?.statusCode === 404)
const loadFailed = computed(() => !page.value && !!fetchError.value && !pageNotFound.value)
if (import.meta.server && loadFailed.value) setResponseStatus(fetchError.value?.statusCode || 500)
const isDeleted = computed(() => page.value?.body === '')

watchEffect(() => {
  setCanEdit(!!user.value && !loadFailed.value)
  if (page.value) {
    setRevision(page.value.revision)
  } else {
    setRevision(null)
  }
})

useSeoMeta({
  title: `${path} を編集`,
  ogTitle: `${path} を編集`,
  ogUrl: app.url + editPageHref(path),
  robots: 'noindex'
})

const onSaved = async (saved: Page) => {
  conflictMessage.value = ''
  isSaved.value = true
  pendingPage.value = saved
  try {
    // 遷移確定後も次画面のデータ待ちで編集欄が残る。成功時は破棄までロックを維持する。
    const failure = await navigateTo({ path: pageHref(path) })
    if (failure === undefined) return
  } catch (error) {
    console.error(error)
  }
  page.value = saved
  isSaved.value = false
  alert('変更は保存されましたが、ページを開けませんでした。')
}

const onCancel = async () => {
  await navigateTo({ path: pageHref(path) })
}

const onConflict = (latestRevision: number) => {
  conflictMessage.value = `競合が発生しました。最新 revision は ${latestRevision} です。再読込してから再編集してください。`
}

const reloadLatest = async () => {
  if (reloading.value || editorRef.value?.busy) return
  reloading.value = true
  try {
    // useFetch の refresh は失敗時に既存の data を消すため、取得成功まで草稿と基準版を残す。
    page.value = await $fetch<Page>('/api/page', { query: { path, fresh: '1' } })
    conflictMessage.value = ''
  } catch {
    conflictMessage.value = '最新版の再読込に失敗しました。編集中の内容は残っています。'
  } finally {
    reloading.value = false
  }
}

// ページ削除
const deletePage = async () => {
  if (deleting.value || editorRef.value?.busy) return
  const message = editorRef.value?.isDirty
    ? 'このページを削除しますか？未保存の編集内容は破棄され、履歴から復元できません。'
    : 'このページを削除しますか？保存済みの内容は履歴から復元できます。'
  if (!confirm(message)) return
  deleting.value = true
  try {
    const deleted = await $fetch<Page>('/api/page', {
      method: 'DELETE',
      query: { path, baseRevision: page.value?.revision }
    })
    await onSaved(deleted)
  } catch (error: unknown) {
    const err = error as { statusCode?: number; data?: { data?: { latestRevision?: number } } }
    if (err.statusCode === 409) {
      onConflict(err.data?.data?.latestRevision ?? page.value?.revision ?? 0)
    } else {
      alert('削除に失敗しました。')
    }
  } finally {
    deleting.value = false
  }
}

useHead(() => ({
  title: loadFailed.value ? '読み込みエラー' : pageNotFound.value ? '新規作成' : `編集: ${path}`
}))
</script>

<template>
  <Header />

  <u-container class="flex flex-col gap-4">
    <!-- モバイル用サイドバー (Slideover) -->
    <u-slideover v-model:open="isSidebarOpen" title="Menu" side="left">
      <template #body>
        <Sidebar />
      </template>
    </u-slideover>

    <main class="w-full pb-12 overflow-hidden">
      <div v-if="!user" class="py-12 text-center">
        <p class="text-muted text-lg">編集するにはログインが必要です。</p>
        <u-button class="mt-4" to="/signin">ログインページへ</u-button>
      </div>

      <u-alert
        v-else-if="loadFailed"
        color="error"
        variant="subtle"
        title="ページの読み込みに失敗しました。"
        :actions="[{ label: '再試行', loading: status === 'pending', onClick: () => refresh() }]"
      />
      <template v-else-if="page || pageNotFound">
        <div class="mb-8">
          <h2 class="text-2xl font-bold flex items-center gap-2">
            <u-icon name="i-lucide-square-pen" class="text-primary" />
            {{ pageNotFound || isDeleted ? '新規作成' : '編集モード' }}
          </h2>
          <p class="text-muted text-sm mt-1">パス : {{ path === '/' ? '/' : '/' + path }}</p>
        </div>

        <u-alert
          v-if="conflictMessage"
          color="error"
          variant="subtle"
          :title="conflictMessage"
          class="mb-4"
          description="再読込すると編集中の内容を最新版で置き換えます。必要な内容は先にコピーしてください。"
          :actions="[{ label: '最新版を再読込', loading: reloading, disabled: editorRef?.busy, onClick: reloadLatest }]"
        />

        <WikiEditor
          ref="editorRef"
          :disabled="deleting || isSaved || reloading"
          :path="path"
          :initial-body="page?.body || ''"
          :base-revision="page?.revision || 0"
          @saved="onSaved"
          @cancel="onCancel"
          @conflict="onConflict"
        />

        <!-- 下部アクション -->
        <div v-if="page && !isDeleted" class="mt-12 pt-8 border-t border-default flex justify-center">
          <u-button
            class="text-red-600 border-red-300"
            variant="outline"
            icon="i-lucide-trash-2"
            size="lg"
            :disabled="deleting || editorRef?.busy"
            @click="deletePage"
          >
            {{ deleting ? '削除中...' : 'このページを削除する' }}
          </u-button>
        </div>
      </template>
    </main>
  </u-container>
  <Footer />
</template>
