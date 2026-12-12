import { requireApiAdmin } from '~/server/utils/authorization'
import { rebuildPageSearchIndex } from '~/server/utils/pageSearchIndex'

export default defineEventHandler(async (event) => {
  await requireApiAdmin(event)
  // runTask は同名の実行中タスクの結果を返すため、リクエストごとに処理する。
  return rebuildPageSearchIndex(await readBody(event))
})
