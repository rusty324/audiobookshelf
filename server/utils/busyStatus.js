/**
 * Fork-only: tells an auto-updater (Watchtower) whether restarting the server now would
 * interrupt work. Served at GET /healthcheck/busy to loopback callers only, so the
 * Watchtower pre-update hook (which runs inside the container) can ask before a restart.
 * See docs/fork-auto-update.md.
 */

const DEFAULT_PLAYBACK_MINUTES = 5

/**
 * @param {string} [address] req.socket.remoteAddress
 * @returns {boolean}
 */
function isLoopbackAddress(address) {
  if (!address) return false
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
}

/**
 * Work the server is doing right now, gathered from its managers.
 *
 * @param {Object} server the Server instance
 * @returns {Object}
 */
function gatherActivity(server) {
  const TaskManager = require('../managers/TaskManager')
  const LibraryScanner = require('../scanner/LibraryScanner')
  return {
    tasks: TaskManager.tasks,
    librariesScanning: LibraryScanner.librariesScanning,
    metadataEmbedsQueued: server.audioMetadataManager?.tasksQueued?.length || 0,
    podcastDownloadsQueued: server.podcastManager?.downloadQueue?.length || 0,
    backupsRunning: server.backupManager?.backupsRunning || 0,
    sessions: server.playbackSessionManager?.sessions || []
  }
}

/**
 * Decide whether the server is busy.
 *
 * @param {Object} activity from gatherActivity
 * @param {Object} [options]
 * @param {number} [options.playbackMinutes] a playback session synced within this many minutes counts as active; 0 ignores playback
 * @param {number} [options.now]
 * @returns {{busy: boolean, reasons: string[]}}
 */
function getBusyStatus(activity, options = {}) {
  const now = options.now ?? Date.now()
  const playbackMinutes = Number.isFinite(options.playbackMinutes) && options.playbackMinutes >= 0 ? options.playbackMinutes : DEFAULT_PLAYBACK_MINUTES
  const reasons = []

  const runningTasks = (activity.tasks || []).filter((task) => !task.isFinished)
  const countsByAction = {}
  for (const task of runningTasks) {
    countsByAction[task.action] = (countsByAction[task.action] || 0) + 1
  }
  for (const [action, count] of Object.entries(countsByAction)) {
    reasons.push(`${count} running task(s): ${action}`)
  }

  // Scans normally also show up as tasks, but the scanner's own list is the source of truth
  const scanning = activity.librariesScanning?.length || 0
  if (scanning && !countsByAction['library-scan']) reasons.push(`${scanning} library scan(s) in progress`)

  if (activity.metadataEmbedsQueued) reasons.push(`${activity.metadataEmbedsQueued} metadata embed(s) queued`)
  if (activity.podcastDownloadsQueued) reasons.push(`${activity.podcastDownloadsQueued} podcast episode download(s) queued`)
  if (activity.backupsRunning) reasons.push(`${activity.backupsRunning} backup(s) in progress`)

  if (playbackMinutes > 0) {
    const cutoff = now - playbackMinutes * 60 * 1000
    const playing = (activity.sessions || []).filter((session) => Number(session.updatedAt) >= cutoff)
    if (playing.length) reasons.push(`${playing.length} playback session(s) active in the last ${playbackMinutes} min`)
  }

  return { busy: reasons.length > 0, reasons }
}

/**
 * Express handler for GET /healthcheck/busy
 *
 * @param {Object} server
 */
function busyStatusHandler(server) {
  return (req, res) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return res.sendStatus(403)
    }
    const playbackMinutes = req.query.playbackMinutes !== undefined ? Number(req.query.playbackMinutes) : undefined
    res.json(getBusyStatus(gatherActivity(server), { playbackMinutes }))
  }
}

module.exports = { isLoopbackAddress, getBusyStatus, gatherActivity, busyStatusHandler, DEFAULT_PLAYBACK_MINUTES }
