export type AuthUiHint = {
  name: string | null
}

// キャッシュ済み HTML をログイン中ユーザーが受け取った際、/api/_auth/session 応答前の
// 「ログイン / 新規登録」ボタンのチラつきを抑えるための表示専用ヒント。
// 認可判定には使わず、表示用のユーザー名だけを localStorage に保持する。
export const AUTH_UI_HINT_STORAGE_KEY = 'popn-wiki:auth-hint'
export const AUTH_UI_HINT_CLASS = 'auth-hint'

// <head> で初回ペイント前に同期実行し、ログインヒントがある場合だけ未ログイン専用 UI を隠す。
export const AUTH_UI_HINT_HEAD_SCRIPT = `try{if(localStorage.getItem(${JSON.stringify(AUTH_UI_HINT_STORAGE_KEY)}))document.documentElement.classList.add(${JSON.stringify(AUTH_UI_HINT_CLASS)})}catch{}`

export function parseAuthUiHint(raw: string | null | undefined): AuthUiHint | null {
  if (!raw) {
    return null
  }

  try {
    const parsed = JSON.parse(raw) as { name?: unknown } | null
    if (!parsed || typeof parsed !== 'object') {
      return null
    }

    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : null
    return { name }
  } catch {
    return null
  }
}

export function serializeAuthUiHint(hint: AuthUiHint): string {
  const name = typeof hint.name === 'string' && hint.name.trim() ? hint.name : null
  return JSON.stringify({ name })
}

export function readAuthUiHint(storage?: Pick<Storage, 'getItem'>): AuthUiHint | null {
  try {
    const target = storage ?? globalThis.localStorage
    return parseAuthUiHint(target?.getItem(AUTH_UI_HINT_STORAGE_KEY))
  } catch {
    return null
  }
}

export function writeAuthUiHint(hint: AuthUiHint, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const target = storage ?? globalThis.localStorage
    target?.setItem(AUTH_UI_HINT_STORAGE_KEY, serializeAuthUiHint(hint))
  } catch {
    // プライベートブラウジング等で storage が使えない場合は何もしない。
  }
}

export function clearAuthUiHint(storage?: Pick<Storage, 'removeItem'>): void {
  try {
    const target = storage ?? globalThis.localStorage
    target?.removeItem(AUTH_UI_HINT_STORAGE_KEY)
  } catch {
    // storage が使えない場合は何もしない。
  }
}
