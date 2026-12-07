<script setup lang="ts">
type ImageItem = {
  name: string
  url: string
  created_at: string
}

type ImageResponse = {
  images: ImageItem[]
  cursor?: string
  hasMore: boolean
}

const images = ref<ImageItem[]>([])
const cursor = ref<string | undefined>()
const hasMore = ref(false)
// SSR では一覧を描画しないため、初回の取得が終わるまでは読み込み中として表示する。
const loading = ref(true)
const loadFailed = ref(false)

const loadImages = async (nextCursor?: string) => {
  loading.value = true
  loadFailed.value = false
  try {
    const data = await $fetch<ImageResponse>('/api/image', {
      query: { cursor: nextCursor, limit: 1000 }
    })
    if (nextCursor) {
      images.value.push(...data.images)
    } else {
      images.value = data.images
    }
    cursor.value = data.cursor
    hasMore.value = data.hasMore
  } catch {
    loadFailed.value = true
  } finally {
    loading.value = false
  }
}

// 画像のアップロードではキャッシュ済みの HTML を purge しないため、一覧は SSR せずブラウザで取得する。
// SSR すると、未ログイン向けにキャッシュした HTML の一覧が最大24時間古いままになる。
onMounted(() => loadImages())
</script>

<template>
  <div class="my-3">
    <div v-if="!images.length && loading" class="text-muted">読み込み中...</div>
    <p v-else-if="!images.length && loadFailed" class="text-muted">画像一覧を読み込めませんでした。</p>
    <p v-else-if="!images.length" class="text-muted">画像がありません。</p>
    <div v-else class="">
      <ul class="">
        <li v-for="image in images" :key="image.name" class="">
          <u-link :to="image.url" external>{{ image.name }}</u-link>
        </li>
      </ul>
      <div v-if="hasMore" class="mt-4">
        <button
          class="border px-4 py-2 rounded hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors text-sm"
          :disabled="loading"
          @click="loadImages(cursor)"
        >
          {{ loading ? '読み込み中...' : 'さらに読み込む' }}
        </button>
      </div>
    </div>
  </div>
</template>
