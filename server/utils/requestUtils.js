const querystring = require('querystring')

/**
 * Parse a query string into string values. If a key is repeated, use the first value.
 * https://nodejs.org/api/querystring.html#querystringparsestr-sep-eq-options
 *
 * @param {string} str
 * @returns {Record<string, string>}
 */
function parseQueryString(str) {
  const query = querystring.parse(str)
  for (const key of Object.keys(query)) {
    if (Array.isArray(query[key])) {
      query[key] = query[key][0]
    }
  }
  return query
}

/**
 * Whether the request was made over HTTPS.
 * Uses Express `req.secure` and `x-forwarded-proto`
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isRequestSecure(req) {
  if (req.secure) return true
  const xfp = (req.get('x-forwarded-proto') || '').toLowerCase()
  // Nginx Proxy Manager sends "http, https"; see https://github.com/advplyr/audiobookshelf/pull/4635
  return (
    xfp === 'https' ||
    xfp
      .split(',')
      .map((s) => s.trim())
      .includes('https')
  )
}

/**
 * @param {import('express').Request} req
 * @returns {'https' | 'http'}
 */
function getRequestProtocol(req) {
  return isRequestSecure(req) ? 'https' : 'http'
}

/**
 * @param {import('express').Request} req
 * @returns {{ protocol: 'https' | 'http', host: string, origin: string }}
 */
function getRequestOrigin(req) {
  const protocol = getRequestProtocol(req)
  const host = req.get('host')
  return { protocol, host, origin: `${protocol}://${host}` }
}

module.exports = {
  isRequestSecure,
  getRequestProtocol,
  getRequestOrigin,
  parseQueryString
}
