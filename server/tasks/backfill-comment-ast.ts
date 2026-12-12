import { backfillCommentAst } from '../utils/backfillCommentAst'

export default defineTask({
  meta: {
    name: 'backfill-comment-ast',
    description: 'Backfill missing or outdated comment Markdown ASTs in small batches'
  },
  async run({ payload }) {
    return { result: await backfillCommentAst(payload) }
  }
})
