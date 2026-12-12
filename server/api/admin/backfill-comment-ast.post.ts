import { requireApiAdmin } from '~/server/utils/authorization'
import { backfillCommentAst } from '~/server/utils/backfillCommentAst'

export default defineEventHandler(async (event) => {
  await requireApiAdmin(event)
  // runTask は同名の実行中タスクの結果を返すため、リクエストごとに処理する。
  return backfillCommentAst(await readBody(event), event)
})
