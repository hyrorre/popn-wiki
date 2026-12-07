import { sanitizeLinkTarget } from './markdown-security'

export const LEGACY_HREF_FALLBACK = '#legacy-url'

export function isLegacyPercentEncodedUrl(value: string) {
  const safeUrl = sanitizeLinkTarget(value)
  if (!safeUrl || !/^https?:\/\//i.test(safeUrl) || !safeUrl.includes('%')) return false

  return decodeUriComponentOrNull(safeUrl) === null
}

// Rolldown treats decodeURIComponent as side-effect free and drops a call whose result is unused,
// even though it throws on malformed input. Keep the decoded value so the client and SSR bundles
// still detect legacy URLs that MDC would fail to decode.
function decodeUriComponentOrNull(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}
