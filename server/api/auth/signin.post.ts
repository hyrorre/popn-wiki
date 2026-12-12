import { usersTable } from '../../db/schema'
import { and, eq } from 'drizzle-orm'
import { db } from '@nuxthub/db'
import { checkRateLimit } from '~/server/utils/rateLimit'
import { readZodBody } from '~/server/utils/validation'
import { signinSchema } from '~/shared/zod'
import { toSessionUser } from '~/server/utils/authorization'

export default defineEventHandler(async (event) => {
  await checkRateLimit(event, { key: 'auth:signin', limit: 10 })
  const { email, password } = await readZodBody(event, signinSchema)

  const user = await db.select().from(usersTable).where(eq(usersTable.email, email)).get()

  const isScrypt = user?.password.startsWith('$scrypt$')
  const isValidPassword =
    user &&
    ((isScrypt && (await verifyPassword(user.password, password))) ||
      (user.password.startsWith('$2y$') && verifyPasswordBcrypt(user.password, password)) ||
      (user.password.startsWith('$1$') && verifyPasswordMD5Crypt(user.password, password)))

  if (!isValidPassword) throw invalidCredentials()

  let authenticated = user
  if (!isScrypt) {
    const newPassword = await hashPassword(password)
    const account = and(
      eq(usersTable.id, user.id),
      eq(usersTable.email, email),
      eq(usersTable.authVersion, user.authVersion)
    )
    const migrated = await db
      .update(usersTable)
      .set({ password: newPassword })
      .where(and(account, eq(usersTable.password, user.password)))
      .returning()
      .get()
    if (migrated) {
      authenticated = migrated
    } else {
      // 別のログインが先に移行した場合だけ、その時点の情報で認証し直す。再設定後の世代は使わない。
      const current = await db.select().from(usersTable).where(account).get()
      if (!current?.password.startsWith('$scrypt$') || !(await verifyPassword(current.password, password))) {
        throw invalidCredentials()
      }
      authenticated = current
    }
  }

  if (authenticated.confirmed !== 1) {
    throw createError({
      statusCode: 403,
      message: 'Email not verified. Please check your inbox.'
    })
  }

  const session = await setUserSession(event, {
    user: toSessionUser(authenticated)
  })

  return session.user
})

function invalidCredentials() {
  return createError({ statusCode: 401, message: 'Invalid email or password' })
}
