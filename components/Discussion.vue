<script setup lang="ts">
import type { ComponentPublicInstance } from 'vue'
import type { Comment } from '~/shared/types'

const props = defineProps<{
  path: string
  discussionTitle?: string
}>()

type CommentLayout = 'thread' | 'flat'
type ThreadedComment = Omit<Comment, 'children'> & { children: ThreadedComment[] }
type FlatCommentThread = {
  root: Comment
  replies: Comment[]
}
type CommentListResponse = {
  comments: Comment[]
  total: number
  truncated?: boolean
  continuationIds?: number[]
  nodeLimitReached?: boolean
}

const { user } = useUserSession()
const route = useRoute()
const { authHint } = useAuthUiHint()
const isSignedInForUi = computed(() => Boolean(user.value || authHint.value))

const page = ref(1)
const itemsPerPage = 20
const commentLayout = ref<CommentLayout>('thread')
const collapsedThreadIds = ref(new Set<number>())

const commentLayoutOptions: { label: string; value: CommentLayout; icon: string }[] = [
  { label: 'ツリー', value: 'thread', icon: 'i-lucide-list-tree' },
  { label: 'フラット', value: 'flat', icon: 'i-lucide-align-justify' }
]

// 変更後はページを移動しても変更前のキャッシュを使わない。
let changedAt: string | undefined
let lastList: { page: number; data: CommentListResponse } | undefined
const refreshFailedAfterChange = ref(false)
const {
  data: commentData,
  error: commentError,
  status: commentStatus,
  refresh: retryComments
} = await useFetch<CommentListResponse>('/api/comment', {
  // 再取得の失敗で他のコメントの入力欄を破棄しない。別ページには引き継がない。
  default: () => (lastList?.page === page.value ? lastList.data : { total: 0, comments: [] }),
  query: {
    path: props.path,
    page,
    limit: itemsPerPage
  },
  onRequest({ options }) {
    if (changedAt) options.query = { ...options.query, fresh: changedAt }
  }
})

const additionalComments = ref<Comment[]>([])
const continuationIds = ref<number[]>([])
const nodeLimitReached = ref(false)
const loadingMore = ref(false)

watch(
  commentData,
  (value) => {
    if (commentStatus.value === 'success' && value) lastList = { page: page.value, data: value }
    additionalComments.value = []
    continuationIds.value = value?.continuationIds ?? []
    nodeLimitReached.value = value?.nodeLimitReached ?? (value?.truncated === true && !continuationIds.value.length)
  },
  { immediate: true }
)

const loadMoreReplies = async () => {
  const threadId = continuationIds.value[0]
  if (threadId === undefined || loadingMore.value) return
  const initialData = commentData.value
  loadingMore.value = true
  try {
    const loaded = await $fetch<CommentListResponse>('/api/comment', {
      query: { path: props.path, threadId }
    })
    if (commentData.value !== initialData) return
    additionalComments.value.push(...loaded.comments)
    continuationIds.value = [...new Set([...continuationIds.value.slice(1), ...(loaded.continuationIds ?? [])])]
    nodeLimitReached.value ||= loaded.nodeLimitReached === true
  } catch {
    alert('返信の読み込みに失敗しました。もう一度お試しください。')
  } finally {
    loadingMore.value = false
  }
}

const refreshCommentsAfterMutation = async () => {
  changedAt = Date.now().toString()
  // 一覧・エラー状態を同じリクエストで更新し、先行する古い応答は破棄する。
  await retryComments({ dedupe: 'cancel' })
  refreshFailedAfterChange.value = !!commentError.value
}

const comments = computed(() => {
  const initial = commentData.value?.comments ?? []
  if (additionalComments.value.length === 0) return initial

  // 続きの取得時だけ境界の返信を重複排除する。
  const byId = new Map(initial.map((comment) => [comment.id, comment]))
  for (const comment of additionalComments.value) byId.set(comment.id, comment)
  return [...byId.values()]
})
const totalRoots = computed(() => commentData.value?.total || 0)
const getLastPage = (total: number) => Math.max(1, Math.ceil(total / itemsPerPage))
const maxPage = computed(() => getLastPage(totalRoots.value))

const jumpPage = ref(1)

const handleJump = () => {
  const p = parseInt(jumpPage.value.toString())
  if (!isNaN(p) && p >= 1 && p <= maxPage.value) {
    page.value = p
  } else {
    jumpPage.value = page.value
  }
}

const newCommentBody = ref('')
const textareaRef = ref<ComponentPublicInstance | null>(null)
const isSubmitting = ref(false)

const submitComment = async () => {
  if (isSubmitting.value || !newCommentBody.value.trim() || !user.value) return
  isSubmitting.value = true
  try {
    await $fetch('/api/comment', {
      method: 'POST',
      body: {
        path: props.path,
        body: newCommentBody.value
      }
    })
    newCommentBody.value = ''
    await refreshCommentsAfterMutation()
  } catch (error) {
    console.error(error)
    alert('コメントの送信に失敗しました')
  } finally {
    isSubmitting.value = false
  }
}

const commentMap = computed(() => new Map(comments.value.map((comment) => [comment.id, comment])))

const anchorError = ref('')
const pendingAnchor = ref<{ id: number; page: number }>()

async function revealComment(hash: string) {
  anchorError.value = ''
  const id = Number(/^#comment-(\d+)$/.exec(hash)?.[1])
  pendingAnchor.value = undefined
  if (!Number.isSafeInteger(id) || id < 1) return
  // ページ切り替え中は前ページの一覧が残るため、必ず現在のリンク先の位置を調べる。
  if (commentStatus.value !== 'success' || !commentMap.value.has(id)) {
    const startPage = page.value
    try {
      const { offset } = await $fetch('/api/comment/position', { query: { path: props.path, id } })
      if (route.hash !== hash || startPage !== page.value) return
      const targetPage = Math.floor(offset / itemsPerPage) + 1
      if (targetPage !== page.value || commentStatus.value !== 'success') {
        pendingAnchor.value = { id, page: targetPage }
        page.value = targetPage
        return
      }
      // 古い HTML キャッシュや取得上限で抜けている場合は対象のスレッドを直接取得する。
      await loadLinkedThread(id)
    } catch {
      if (route.hash === hash) anchorError.value = 'リンク先のコメントを表示できませんでした。'
      return
    }
  }
  await scrollToComment(id)
}

async function loadLinkedThread(id: number) {
  const initialData = commentData.value
  const linked = await $fetch<CommentListResponse>('/api/comment', { query: { path: props.path, threadId: id } })
  if (route.hash !== '#comment-' + id || commentData.value !== initialData) return
  additionalComments.value.push(...linked.comments)
}

async function scrollToComment(id: number) {
  await nextTick()
  if (route.hash === '#comment-' + id) document.getElementById('comment-' + id)?.scrollIntoView({ block: 'center' })
}

onMounted(() => {
  watch(() => route.hash, revealComment, { immediate: true })
})

watch([commentData, commentStatus], async ([loaded, status]) => {
  // 失敗時はハッシュを保ち、再試行が成功した時点で表示する。
  if (status !== 'success' || !loaded) return
  const lastPage = getLastPage(loaded.total)
  if (page.value > lastPage) {
    // 他の利用者が削除した場合も、空になった最終ページから戻す。
    if (pendingAnchor.value) pendingAnchor.value.page = lastPage
    page.value = lastPage
    return
  }
  if (!pendingAnchor.value) return
  const { id, page: targetPage } = pendingAnchor.value
  pendingAnchor.value = undefined
  if (targetPage !== page.value || route.hash !== '#comment-' + id) return
  try {
    if (!commentMap.value.has(id)) await loadLinkedThread(id)
    await scrollToComment(id)
  } catch {
    if (route.hash === '#comment-' + id) anchorError.value = 'リンク先のコメントを表示できませんでした。'
  }
})

const compareCommentsAsc = (a: Comment, b: Comment) => {
  const createdAtDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  return createdAtDiff === 0 ? a.id - b.id : createdAtDiff
}

const resolveRootId = (comment: Comment) => {
  let current = comment
  const visitedIds = new Set<number>()

  while (current.replyTo && commentMap.value.has(current.replyTo) && !visitedIds.has(current.id)) {
    visitedIds.add(current.id)
    current = commentMap.value.get(current.replyTo)!
  }

  return current.id
}

const countReplies = (comment: ThreadedComment): number => {
  return comment.children.reduce((total, child) => total + 1 + countReplies(child), 0)
}

const isThreadCollapsed = (threadId: number) => collapsedThreadIds.value.has(threadId)

const toggleThread = (threadId: number) => {
  const nextCollapsedThreadIds = new Set(collapsedThreadIds.value)

  if (nextCollapsedThreadIds.has(threadId)) {
    nextCollapsedThreadIds.delete(threadId)
  } else {
    nextCollapsedThreadIds.add(threadId)
  }

  collapsedThreadIds.value = nextCollapsedThreadIds
}

// Flatなコメント一覧を、親コメントと子コメント（返信）のツリー構造に変換
const threadedComments = computed(() => {
  if (!comments.value) return []
  const map = new Map<number, ThreadedComment>()
  const roots: ThreadedComment[] = []

  // マップに事前にセット
  comments.value.forEach((c) => {
    map.set(c.id, { ...c, children: [] })
  })

  // 親子関係を構築
  comments.value.forEach((c) => {
    if (c.replyTo && map.has(c.replyTo)) {
      map.get(c.replyTo)?.children.push(map.get(c.id)!)
    } else {
      const root = map.get(c.id)
      if (root) roots.push(root)
    }
  })

  return roots
})

const flatCommentThreads = computed<FlatCommentThread[]>(() => {
  const threads = new Map<number, FlatCommentThread>()

  comments.value.forEach((comment) => {
    // 続きやリンクから親より先に取得した返信は、それ自体が表示上のルートとなる。
    if (!comment.replyTo || !commentMap.value.has(comment.replyTo)) {
      threads.set(comment.id, { root: comment, replies: [] })
    }
  })

  comments.value.forEach((comment) => {
    if (!threads.has(comment.id)) threads.get(resolveRootId(comment))?.replies.push(comment)
  })

  return [...threads.values()].map((thread) => ({
    root: thread.root,
    replies: [...thread.replies].sort(compareCommentsAsc)
  }))
})

// ページ遷移時に上部にスクロール
watch(page, (newVal) => {
  refreshFailedAfterChange.value = false
  jumpPage.value = newVal
  if (pendingAnchor.value?.page === newVal) return
  pendingAnchor.value = undefined
  const element = document.getElementById('discussion')
  if (element) {
    element.scrollIntoView()
  }
})
</script>

<template>
  <div id="discussion" class="discussion-container">
    <h3 class="text-xl font-bold mb-6 flex items-center gap-2">
      <u-icon name="i-lucide-messages-square" class="w-6 h-6" />
      {{ props.discussionTitle || 'コメント' }}
    </h3>

    <u-alert
      v-if="commentError"
      class="mb-6"
      color="error"
      title="コメントの読み込みに失敗しました。"
      :description="
        refreshFailedAfterChange ? '変更は保存されました。再試行して最新の一覧を取得してください。' : undefined
      "
      :actions="[{ label: '再試行', loading: commentStatus === 'pending', onClick: () => retryComments() }]"
    />
    <u-alert v-else-if="anchorError" class="mb-6" color="warning" variant="soft" :title="anchorError" />
    <u-alert
      v-if="nodeLimitReached || continuationIds.length"
      class="mb-6"
      color="warning"
      variant="soft"
      title="返信が多いか深いため、一部のコメントを省略しています。"
    />

    <u-button v-if="continuationIds.length" class="mb-6" :loading="loadingMore" @click="loadMoreReplies">
      続きの返信を読み込む
    </u-button>

    <div v-if="commentStatus === 'success' && !totalRoots && !comments.length" class="text-muted mb-6">
      コメントはまだありません。
    </div>

    <!-- 表示形式の切り替えは意図的に非表示 (fd908a6) -->
    <div v-else-if="false" class="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="text-sm text-muted">
        表示形式:
        <span class="font-medium text-foreground">
          {{ commentLayout === 'thread' ? '返信をネスト表示' : '返信をスレッドごとに古い順で表示' }}
        </span>
      </div>
      <div
        class="grid w-full grid-cols-2 rounded-lg border border-default bg-white p-1 shadow-sm dark:bg-gray-900 sm:w-auto"
      >
        <u-button
          v-for="option in commentLayoutOptions"
          :key="option.value"
          :icon="option.icon"
          size="sm"
          class="min-w-0 justify-center"
          :color="commentLayout === option.value ? 'primary' : 'neutral'"
          :variant="commentLayout === option.value ? 'solid' : 'ghost'"
          @click="commentLayout = option.value"
        >
          {{ option.label }}
        </u-button>
      </div>
    </div>

    <div v-if="commentLayout === 'thread'" class="flex flex-col gap-6 mb-8">
      <!-- 親コメントループ & 再帰コンポーネントへ移譲 -->
      <section v-for="comment in threadedComments" :key="comment.id" class="flex flex-col gap-4">
        <DiscussionComment
          :comment="comment"
          :path="path"
          :stale="commentStatus !== 'success'"
          :show-children="false"
          :show-reply-target="false"
          @refresh="refreshCommentsAfterMutation"
        />

        <div
          v-if="comment.children.length"
          class="flex flex-col gap-4 border-l-2 border-gray-200 pl-4 dark:border-gray-700 sm:pl-6"
        >
          <!-- 返信の折りたたみは意図的に非表示 (fd908a6) -->
          <div v-if="false">
            <u-button
              :icon="isThreadCollapsed(comment.id) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-up'"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="toggleThread(comment.id)"
            >
              {{ isThreadCollapsed(comment.id) ? '返信を表示' : '返信を折りたたむ' }}（{{ countReplies(comment) }}件）
            </u-button>
          </div>

          <template v-if="!isThreadCollapsed(comment.id)">
            <DiscussionComment
              v-for="child in comment.children"
              :key="child.id"
              :comment="child"
              :path="path"
              :stale="commentStatus !== 'success'"
              :show-reply-target="false"
              @refresh="refreshCommentsAfterMutation"
            />
          </template>
        </div>
      </section>
    </div>

    <div v-else class="flex flex-col gap-6 mb-8">
      <section v-for="thread in flatCommentThreads" :key="thread.root.id" class="flex flex-col gap-4">
        <DiscussionComment
          :comment="thread.root"
          :path="path"
          :stale="commentStatus !== 'success'"
          :show-children="false"
          :show-reply-target="false"
          @refresh="refreshCommentsAfterMutation"
        />

        <div
          v-if="thread.replies.length"
          class="ml-0 flex flex-col gap-4 border-l-2 border-gray-200 pl-4 dark:border-gray-700 sm:ml-4 sm:pl-5"
        >
          <div>
            <u-button
              :icon="isThreadCollapsed(thread.root.id) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-up'"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="toggleThread(thread.root.id)"
            >
              {{ isThreadCollapsed(thread.root.id) ? '返信を表示' : '返信を折りたたむ' }}（{{
                thread.replies.length
              }}件）
            </u-button>
          </div>

          <template v-if="!isThreadCollapsed(thread.root.id)">
            <DiscussionComment
              v-for="reply in thread.replies"
              :key="reply.id"
              :comment="reply"
              :path="path"
              :stale="commentStatus !== 'success'"
              :show-children="false"
              :show-reply-target="reply.replyTo !== thread.root.id"
              @refresh="refreshCommentsAfterMutation"
            />
          </template>
        </div>
      </section>
    </div>

    <!-- ページネーション & ジャンプ -->
    <div
      v-if="totalRoots > itemsPerPage"
      class="flex flex-col md:flex-row items-center justify-center gap-5 mb-8 bg-gray-50 dark:bg-gray-800/50 p-4 rounded-xl border border-default"
    >
      <div class="text-sm font-medium text-muted">
        全 <span class="text-foreground">{{ maxPage }}</span> ページ
      </div>

      <u-pagination v-model:page="page" :total="totalRoots" :items-per-page="itemsPerPage" size="md" color="primary" />

      <div class="flex items-center gap-2">
        <u-input
          v-model="jumpPage"
          type="number"
          size="sm"
          class="w-16"
          :min="1"
          :max="maxPage"
          @keyup.enter="handleJump"
        />
        <span class="text-xs text-muted font-medium">ページへ</span>
        <u-button size="xs" color="neutral" variant="ghost" icon="i-lucide-search" @click="handleJump" />
      </div>
    </div>

    <div v-if="isSignedInForUi" class="border border-default rounded-lg p-5 bg-white dark:bg-gray-900 shadow-sm">
      <h4 class="font-bold mb-3 flex items-center gap-2">
        <u-icon name="i-lucide-square-pen" class="w-5 h-5" />
        新しくコメントする
      </h4>
      <MarkdownToolbar v-model="newCommentBody" :textarea="textareaRef" :disabled="isSubmitting" />
      <u-textarea
        ref="textareaRef"
        v-model="newCommentBody"
        :disabled="isSubmitting"
        placeholder="ページについての意見や質問を書いてみましょう。"
        :rows="3"
        class="w-full"
        :ui="{ base: 'rounded-t-none' }"
      />

      <!-- プレビュー領域 -->
      <div
        v-if="newCommentBody.trim()"
        class="mt-3 p-3 border border-default rounded bg-gray-50 dark:bg-gray-800/50 transition-all"
      >
        <div class="text-xs text-muted mb-2 font-medium flex items-center gap-1">
          <u-icon name="i-lucide-eye" class="w-3.5 h-3.5" />プレビュー
        </div>
        <SafeMarkdown :value="newCommentBody" class="prose prose-sm dark:prose-invert max-w-none" />
      </div>

      <div class="flex justify-end mt-3">
        <u-button icon="i-lucide-send" color="primary" :loading="isSubmitting" :disabled="!user" @click="submitComment">
          送信
        </u-button>
      </div>
    </div>
    <div
      v-else
      class="auth-guest-only text-sm text-muted bg-gray-50 dark:bg-gray-800/50 border border-default p-4 rounded-md text-center"
    >
      コメントを投稿するにはログインしてください。
    </div>
  </div>
</template>
