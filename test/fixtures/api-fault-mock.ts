import { existsSync, readFileSync } from 'node:fs'
import { createError, defineEventHandler, getQuery, getRequestURL } from 'h3'

type ApiFault = {
  pathname: string
  query?: Record<string, string>
  status: number
}

// 統合テスト用のミドルウェア。NUXT_TEST_API_FAULT_PATH の JSON に書かれた API リクエストを、
// 一時的な障害として失敗させる。SSR 中の内部 API 取得にも適用される。
export default defineEventHandler((event) => {
  const faultPath = process.env.NUXT_TEST_API_FAULT_PATH
  if (!faultPath || !existsSync(faultPath)) {
    return
  }

  const faults = JSON.parse(readFileSync(faultPath, 'utf8')) as ApiFault[]
  const { pathname } = getRequestURL(event)
  const query = getQuery(event)
  const fault = faults.find(
    (candidate) =>
      candidate.pathname === pathname &&
      Object.entries(candidate.query ?? {}).every(([key, value]) => query[key] === value)
  )
  if (fault) {
    throw createError({ statusCode: fault.status, statusMessage: 'Injected test fault' })
  }
})
