/**
 * URL admission for the link-title pipeline.
 *
 * The renderer's title-fetch path can send ANY href-shaped string to the
 * ``hermes:fetchLinkTitle`` IPC; the main process must re-validate before
 * anything reaches curl or the hidden title window's ``loadURL()``. A leaked
 * directive-shaped string (``@url:`https://…```, #93893) navigates Chromium to
 * a non-URL and surfaces as repeating ``ERR_NAME_NOT_RESOLVED`` console noise.
 *
 * Pure and dependency-free so the admission rule is testable without
 * Electron; ``main.ts`` imports both helpers.
 */

/**
 * Only public, bounded HTTP(S) URLs may enter the background title fetcher.
 * Desktop link previews consume untrusted text; a syntactically valid
 * docker-internal URL or one containing pasted environment assignments must
 * never be sent to curl or the hidden Electron window.
 *
 * This does NOT prevent the user from opening local links deliberately. It
 * only disables automatic title-network-fetching for those links.
 */
export function isFetchableHttpUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) {
    return false
  }

  // URL() normalizes away some raw whitespace; inspect it before parsing.
  if (
    [...raw].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    /\\[nr]/i.test(raw)
  ) {
    return false
  }

  let url: URL

  try {
    url = new URL(raw)
  } catch {
    return false
  }

  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    return false
  }

  const hostname = url.hostname.toLowerCase()

  // Bare Docker/host-service names, loopback, local networks, and literal IPs
  // are not publicly fetchable preview targets.
  if (
    !hostname.includes('.') ||
    hostname.startsWith('[') ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    /\.(?:localhost|local|internal|test)$/.test(hostname)
  ) {
    return false
  }

  // Pasted runtime environment output can accidentally become a *valid* URL
  // with a giant path. Never send those strings through a network preview.
  if (/N8N_[A-Z0-9_]+=/i.test(url.href) || /%0[ad]/i.test(url.href)) {
    return false
  }

  return true
}

/**
 * Cache key for a fetched title: host + normalized path + search, or '' when
 * the input is not a parseable URL (never the raw string — an unparseable
 * value must not become a loadable-looking key).
 */
export function canonicalTitleCacheKey(rawUrl: string): string {
  const value = String(rawUrl || '').trim()

  if (!value) {
    return ''
  }

  try {
    const url = new URL(value)
    const host = url.hostname.replace(/^www\./i, '').toLowerCase()
    const pathname = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '') || '/'

    return `${host}${pathname}${url.search || ''}`
  } catch {
    // Not a parseable URL (e.g. leaked @url: markup): an empty key makes every
    // consumer bail out instead of feeding the string downstream (#93893).
    return ''
  }
}
