import {
  AUTH_UI_HINT_CLASS,
  clearAuthUiHint,
  readAuthUiHint,
  writeAuthUiHint,
  type AuthUiHint
} from '~/utils/authUiHint'

/**
 * キャッシュ済み HTML の初回表示で未ログイン UI が一瞬出るのを防ぐための表示専用ヒント。
 * SSR とハイドレーション直前までは null のまま保ち、app:mounted 後に localStorage から復元する。
 */
export const useAuthUiHint = () => {
  const authHint = useState<AuthUiHint | null>('auth-ui-hint', () => null)

  const restoreAuthUiHint = () => {
    const hint = readAuthUiHint()
    authHint.value = hint
    if (import.meta.client) {
      document.documentElement.classList.toggle(AUTH_UI_HINT_CLASS, hint !== null)
    }
  }

  const syncAuthUiHint = (user: { name?: string | null } | null) => {
    if (user) {
      const hint: AuthUiHint = { name: user.name ?? null }
      authHint.value = hint
      writeAuthUiHint(hint)
      if (import.meta.client) {
        document.documentElement.classList.add(AUTH_UI_HINT_CLASS)
      }
      return
    }

    authHint.value = null
    clearAuthUiHint()
    if (import.meta.client) {
      document.documentElement.classList.remove(AUTH_UI_HINT_CLASS)
    }
  }

  return {
    authHint,
    restoreAuthUiHint,
    syncAuthUiHint
  }
}
