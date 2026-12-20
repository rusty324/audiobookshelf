/**
 * Fork-only: Watchtower pre-update hook. Runs inside the container (node is always there).
 *
 *   node /app/server/utils/updateGateCheck.js [playbackMinutes]
 *
 * Exit codes (Watchtower lifecycle-hook contract):
 *   0  - update may go ahead (server idle, or server not running so nothing can be interrupted)
 *   75 - EX_TEMPFAIL: skip this container now, Watchtower retries on its next poll
 *
 * Anything this script can't make sense of (old image without the endpoint, timeout, bad JSON)
 * also exits 75: a held update is cheap, a killed m4b encode is not.
 * See docs/fork-auto-update.md.
 */

const EXIT_OK = 0
const EXIT_TEMPFAIL = 75

/**
 * @param {{ok: boolean, status?: number, body?: any, error?: any}} result
 * @returns {{code: number, message: string}}
 */
function decide(result) {
  if (result.error) {
    const code = result.error.cause?.code || result.error.code
    if (code === 'ECONNREFUSED') return { code: EXIT_OK, message: 'server is not listening; nothing to interrupt' }
    return { code: EXIT_TEMPFAIL, message: `could not ask the server (${code || result.error.name || result.error.message}); holding update` }
  }
  if (result.status !== 200) return { code: EXIT_TEMPFAIL, message: `busy check answered HTTP ${result.status}; holding update` }
  if (!result.body || typeof result.body.busy !== 'boolean') return { code: EXIT_TEMPFAIL, message: 'busy check answered something unexpected; holding update' }
  if (result.body.busy) return { code: EXIT_TEMPFAIL, message: `server busy: ${(result.body.reasons || []).join('; ')}` }
  return { code: EXIT_OK, message: 'server idle' }
}

async function check(port, playbackMinutes) {
  const query = playbackMinutes !== undefined ? `?playbackMinutes=${encodeURIComponent(playbackMinutes)}` : ''
  // The server prefixes the router base path itself, so the bare path works for any ROUTER_BASE_PATH
  const url = `http://127.0.0.1:${port}/healthcheck/busy${query}`
  try {
    const res = await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(15000) })
    let body = null
    try {
      body = await res.json()
    } catch {}
    return { ok: res.ok, status: res.status, body }
  } catch (error) {
    return { ok: false, error }
  }
}

if (require.main === module) {
  const port = process.env.PORT || 80
  const playbackMinutes = process.argv[2]
  check(port, playbackMinutes).then((result) => {
    const { code, message } = decide(result)
    console.log(`[update-gate] ${message}`)
    process.exit(code)
  })
}

module.exports = { decide, check, EXIT_OK, EXIT_TEMPFAIL }
