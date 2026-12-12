<script setup lang="ts">
const { app } = useAppConfig()
const { user } = useUserSession()

useSeoMeta({
  title: 'マイプロフィール',
  ogTitle: 'マイプロフィール',
  ogUrl: `${app.url}/profile`,
  robots: 'noindex'
})
</script>

<template>
  <Header :show-buttons="false" />
  <u-container>
    <template v-if="user">
      <Profile class="mt-8" />
      <ProfileEmail class="mt-8" />
      <ProfileDelete class="mt-8" />
    </template>
    <div v-else class="py-12 text-center">
      <p class="text-muted text-lg">プロフィールを表示するにはログインが必要です。</p>
      <u-button class="mt-4" to="/signin">ログインページへ</u-button>
    </div>
  </u-container>
  <Footer />
</template>
