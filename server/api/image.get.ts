import { blob } from '@nuxthub/blob'
import { imageHref } from '~/shared/imageUrl'
import { parseClampedInteger } from '~/server/utils/queryInteger'
import { getImagePathname, serveImage } from '~/server/utils/serveImage'

const MAX_LIMIT = 1000
const FALLBACK_CURSOR_PREFIX = 'offset:'

export default defineEventHandler(async (event) => {
  const pathname = getImagePathname(event)
  if (pathname) return serveImage(event, pathname)

  const query = getQuery(event)
  const limit = parseClampedInteger(query.limit, { fallback: MAX_LIMIT, minimum: 1, maximum: MAX_LIMIT })
  const cursor = parseCursor(query.cursor)
  const fallbackOffset = parseFallbackCursor(cursor)

  const config = useRuntimeConfig()
  const result = await blob.list(fallbackOffset === null ? { limit, cursor } : { limit: MAX_LIMIT })
  const fallbackPagination =
    fallbackOffset !== null || (!result.hasMore && !result.cursor && result.blobs.length > limit)
  const allBlobs = fallbackPagination
    ? [...result.blobs].sort((left, right) => left.pathname.localeCompare(right.pathname))
    : result.blobs
  const offset = fallbackOffset ?? 0
  const selectedBlobs = fallbackPagination ? allBlobs.slice(offset, offset + limit) : allBlobs
  const hasMore = fallbackPagination ? offset + limit < allBlobs.length : result.hasMore
  const nextCursor = fallbackPagination && hasMore ? `${FALLBACK_CURSOR_PREFIX}${offset + limit}` : result.cursor

  const images = selectedBlobs.map((b) => {
    return {
      name: b.pathname,
      url: imageHref(b.pathname, config.public.imageBasePath),
      created_at: b.uploadedAt
    }
  })

  return {
    images,
    cursor: nextCursor,
    hasMore
  }
})

function parseFallbackCursor(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith(FALLBACK_CURSOR_PREFIX)) return null

  const offset = Number(value.slice(FALLBACK_CURSOR_PREFIX.length))
  return Number.isInteger(offset) && offset >= 0 ? offset : null
}

function parseCursor(value: unknown) {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value

  throw createError({ statusCode: 400, message: 'Invalid cursor.' })
}
