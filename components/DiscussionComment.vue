<script setup lang="ts">
import type { ComponentPublicInstance } from 'vue'
import type { Comment } from '~/shared/types'
import { wikiProse } from '~/utils/wikiProse'
import { sanitizeUnknownMdcDocument } from '~/utils/markdown-security'

const props = withDefaults(
  defineProps<{
    comment: Comment
    path: string
    stale?: boolean
    showChildren?: boolean
    showReplyTarget?: boolean
  }>(),
  {
    showChildren: true,
    showReplyTarget: true
  }
)

const emit = defineEmits<{
  (e: 'refresh'): void
}>()

const { user } = useUserSession()

const replyBody = ref('')
const isReplying = ref(false)
const isReplyingOpen = ref(false)

const editBody = ref(props.comment.body)
const isEditing = ref(false)
const isEditingOpen = ref(false)
const isDeleting = ref(false)
const busy = computed(() => isReplying.value || isEditing.value || isDeleting.value)
const actionsDisabled = computed(() => busy.value || props.stale || isReplyingOpen.value)

const replyTextareaRef = ref<ComponentPublicInstance | null>(null)
const editTextareaRef = ref<ComponentPublicInstance | null>(null)

const commentBodyAst = computed(() => {
  if (!props.comment.bodyAst) return null
  try {
    const parsed = typeof props.comment.bodyAst === 'string' ? JSON.parse(props.comment.bodyAst) : props.comment.bodyAst
    return sanitizeUnknownMdcDocument(parsed)
  } catch {
    return null
  }
})

const openReply = () => {
  isReplyingOpen.value = true
  replyBody.value = ''
  isEditingOpen.value = false
}

const openEdit = () => {
  isEditingOpen.value = true
  editBody.value = props.comment.body
  isReplyingOpen.value = false
}

const jumpToReplyTarget = () => {
  if (!props.comment.replyTo) return

  const target = document.getElementById(`comment-${props.comment.replyTo}`)
  target?.scrollIntoView({ block: 'center' })
}

const submitReply = async () => {
  if (busy.value || !replyBody.value.trim() || !user.value) return
  isReplying.value = true
  try {
    await $fetch('/api/comment', {
      method: 'POST',
      body: {
        path: props.path,
        body: replyBody.value,
        replyTo: props.comment.id
      }
    })
    isReplyingOpen.value = false
    replyBody.value = ''
    emit('refresh')
  } catch (error) {
    console.error(error)
    const status = (error as { statusCode?: number }).statusCode
    alert(
      status === 400
        ? '返信先が無効か、返信の深さの上限に達しています。浅い階層のコメントへ返信してください。'
        : '返信の送信に失敗しました'
    )
  } finally {
    isReplying.value = false
  }
}

const submitEdit = async () => {
  if (busy.value || !editBody.value.trim() || !user.value) return
  isEditing.value = true
  try {
    await $fetch('/api/comment', {
      method: 'PUT',
      body: {
        id: props.comment.id,
        body: editBody.value
      }
    })
    isEditingOpen.value = false
    emit('refresh')
  } catch (error) {
    console.error(error)
    alert('コメントの更新に失敗しました')
  } finally {
    isEditing.value = false
  }
}

const isAdminDelete = computed(() => user.value?.role === 'admin' && props.comment.userId !== user.value?.id)

const canDelete = computed(() => user.value && (props.comment.userId === user.value.id || user.value.role === 'admin'))

const submitDelete = async () => {
  if (actionsDisabled.value) return
  const message = isAdminDelete.value
    ? '（管理者として）このコメントを削除しますか？\n（返信がある場合、それらも非表示になります）'
    : 'このコメントを削除しますか？\n（返信がある場合、それらも非表示になります）'
  if (!confirm(message)) return
  isDeleting.value = true
  try {
    await $fetch('/api/comment', {
      method: 'DELETE',
      query: {
        id: props.comment.id
      }
    })
    emit('refresh')
  } catch (error) {
    console.error(error)
    alert('コメントの削除に失敗しました')
  } finally {
    isDeleting.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <CommentPanel
      :id="`comment-${comment.id}`"
      :author-name="comment.profiles?.name || '名無しさん'"
      :author-alt="comment.profiles?.name || '名無しさん'"
      :created-at="comment.createdAt"
      :updated-at="comment.updatedAt"
      class="relative"
    >
      <template v-if="showReplyTarget && comment.replyTo" #headerMeta>
        <div class="flex flex-wrap items-center gap-2">
          <span> >> {{ comment.replyToName || '名無しさん' }} </span>
          <u-button icon="i-lucide-corner-left-up" size="xs" color="neutral" variant="ghost" @click="jumpToReplyTarget">
            返信先へ
          </u-button>
        </div>
      </template>

      <!-- 編集モード -->
      <div v-if="isEditingOpen" class="mt-2 text-foreground">
        <MarkdownToolbar v-model="editBody" :textarea="editTextareaRef" :disabled="busy" />
        <u-textarea
          ref="editTextareaRef"
          v-model="editBody"
          :disabled="busy"
          :rows="3"
          class="w-full"
          :ui="{ base: 'rounded-t-none' }"
        />
        <div v-if="editBody.trim()" class="mt-3 p-3 border border-default rounded bg-white dark:bg-gray-900/50">
          <div class="text-xs text-muted mb-2 font-medium flex items-center gap-1">
            <u-icon name="i-lucide-eye" class="w-3.5 h-3.5" />プレビュー
          </div>
          <SafeMarkdown :value="editBody" class="content prose prose-sm dark:prose-invert max-w-none" />
        </div>
        <div class="flex justify-end gap-2 mt-2">
          <u-button size="sm" color="neutral" variant="ghost" :disabled="busy" @click="isEditingOpen = false"
            >キャンセル</u-button
          >
          <u-button size="sm" color="primary" :loading="isEditing" @click="submitEdit">更新</u-button>
        </div>
      </div>
      <!-- 通常表示 -->
      <div v-else class="text-foreground leading-relaxed">
        <MDCRenderer
          v-if="commentBodyAst"
          :components="wikiProse"
          :body="commentBodyAst.body"
          :data="commentBodyAst.data"
          class="content prose prose-sm dark:prose-invert max-w-none"
        />
        <SafeMarkdown v-else :value="comment.body" class="content prose prose-sm dark:prose-invert max-w-none" />
      </div>

      <!-- アクションボタン群 -->
      <div v-if="user && !isEditingOpen" class="flex justify-end gap-3 mt-3 text-sm">
        <!-- ユーザーIDチェック -->
        <button
          v-if="comment.userId === user.id"
          :disabled="actionsDisabled"
          class="text-muted hover:text-primary transition-colors flex items-center gap-1"
          @click="openEdit"
        >
          <u-icon name="i-lucide-square-pen" class="w-4 h-4" /> 編集
        </button>
        <button
          v-if="canDelete"
          class="text-muted hover:text-error transition-colors flex items-center gap-1"
          :disabled="actionsDisabled"
          @click="submitDelete"
        >
          <u-icon name="i-lucide-trash-2" class="w-4 h-4" /> 削除
        </button>
        <button
          class="text-muted hover:text-primary transition-colors flex items-center gap-1"
          :disabled="actionsDisabled"
          @click="openReply"
        >
          <u-icon name="i-lucide-undo-2" class="w-4 h-4" /> 返信
        </button>
      </div>

      <!-- 返信フォーム -->
      <div v-if="isReplyingOpen" class="mt-4 pl-4 border-l-2 border-primary">
        <MarkdownToolbar v-model="replyBody" :textarea="replyTextareaRef" :disabled="busy" />
        <u-textarea
          ref="replyTextareaRef"
          v-model="replyBody"
          :disabled="busy"
          placeholder="Markdownで返信を入力..."
          :rows="3"
          class="w-full"
          :ui="{ base: 'rounded-t-none' }"
        />
        <div v-if="replyBody.trim()" class="mt-3 p-3 border border-default rounded bg-white dark:bg-gray-900/50">
          <div class="text-xs text-muted mb-2 font-medium flex items-center gap-1">
            <u-icon name="i-lucide-eye" class="w-3.5 h-3.5" />プレビュー
          </div>
          <SafeMarkdown :value="replyBody" class="content prose prose-sm dark:prose-invert max-w-none" />
        </div>
        <div class="flex justify-end gap-2 mt-2">
          <u-button size="sm" color="neutral" variant="ghost" :disabled="busy" @click="isReplyingOpen = false"
            >キャンセル</u-button
          >
          <u-button size="sm" :loading="isReplying" @click="submitReply">返信を送信</u-button>
        </div>
      </div>
    </CommentPanel>

    <!-- 子コメント（再帰呼び出し） -->
    <div
      v-if="showChildren && comment.children && comment.children.length > 0"
      class="flex flex-col gap-4 border-l-2 border-gray-200 pl-4 dark:border-gray-700 sm:pl-6"
    >
      <DiscussionComment
        v-for="child in comment.children"
        :key="child.id"
        :comment="child"
        :path="path"
        :stale="stale"
        :show-children="showChildren"
        :show-reply-target="showReplyTarget"
        @refresh="emit('refresh')"
      />
    </div>
  </div>
</template>
