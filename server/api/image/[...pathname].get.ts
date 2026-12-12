import { getImagePathname, serveImage } from '~/server/utils/serveImage'

export default defineEventHandler(async (event) => {
  const pathname = getImagePathname(event)

  if (!pathname) {
    throw createError({ statusCode: 400, message: 'Missing pathname.' })
  }

  return serveImage(event, pathname)
})
