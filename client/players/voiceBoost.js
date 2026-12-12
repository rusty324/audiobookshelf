/**
 * Fork: "Voice boost" for audiobook playback.
 *
 * Routes the player's <audio> element through a small Web Audio chain that
 * makes speech clearer and more even:
 *
 *   high-pass (rumble) -> low-mid cut (mud) -> presence lift (consonants)
 *     -> compressor (evens out quiet and loud passages) -> make-up gain -> limiter -> trim
 *
 * Levels: 'off', 'light', 'strong'. Nothing is processed until a level other
 * than 'off' is first chosen: until then the element plays exactly as before.
 * Once an element has been routed through Web Audio it cannot be un-routed
 * (a browser rule), so 'off' afterwards bypasses the chain instead.
 *
 * The audio must be same-origin (it is: the server serves it) or the browser
 * would feed the chain silence.
 *
 * Plain JS, no Vue; the React client has a TypeScript copy.
 */

export const VOICE_BOOST_LEVELS = ['off', 'light', 'strong']

/** @returns {'off'|'light'|'strong'} */
export function normalizeVoiceBoostLevel(level) {
  return VOICE_BOOST_LEVELS.includes(level) ? level : 'off'
}

/**
 * Chain settings per level. Frequencies in Hz, gains in dB, times in seconds.
 * The limiter and output trim are the same for both levels and keep the
 * make-up gain from clipping. (A DynamicsCompressorNode also adds its own
 * automatic make-up gain, the limiter's included, hence the trim.)
 *
 * Measured in Chromium with a speech-like test signal, against no boost:
 *   light:  quiet speech +14 dB, loud +2 dB; quiet-to-loud gap 22 dB -> 10 dB
 *   strong: quiet speech +21 dB, loud +1 dB; gap 22 dB -> 2.4 dB
 *   peaks stay below 0.86 of full scale, even for a full-scale square wave
 */
export const VOICE_BOOST_PRESETS = {
  light: {
    highpassHz: 80,
    mudHz: 300,
    mudDb: -1.5,
    presenceHz: 3000,
    presenceQ: 1,
    presenceDb: 4,
    compressor: { threshold: -24, knee: 10, ratio: 3, attack: 0.01, release: 0.25 },
    makeupDb: 4
  },
  strong: {
    highpassHz: 100,
    mudHz: 300,
    mudDb: -3,
    presenceHz: 2500,
    presenceQ: 0.8,
    presenceDb: 7,
    compressor: { threshold: -34, knee: 8, ratio: 6, attack: 0.005, release: 0.2 },
    makeupDb: 9
  }
}

export const VOICE_BOOST_LIMITER = { threshold: -6, knee: 0, ratio: 20, attack: 0.001, release: 0.1 }
export const VOICE_BOOST_OUTPUT_TRIM_DB = -1

const dbToGain = (db) => Math.pow(10, db / 20)

function setParam(ctx, param, value) {
  // setValueAtTime rather than .value: some browsers ignore .value once automation has been used
  param.setValueAtTime(value, ctx.currentTime)
}

function setCompressor(ctx, node, settings) {
  setParam(ctx, node.threshold, settings.threshold)
  setParam(ctx, node.knee, settings.knee)
  setParam(ctx, node.ratio, settings.ratio)
  setParam(ctx, node.attack, settings.attack)
  setParam(ctx, node.release, settings.release)
}

/**
 * Build the processing chain in a context (an AudioContext, or an OfflineAudioContext in tests).
 *
 * @param {BaseAudioContext} ctx
 * @returns {{ input: AudioNode, output: AudioNode, apply: (level: string) => void }}
 */
export function createVoiceBoostChain(ctx) {
  const highpass = ctx.createBiquadFilter()
  highpass.type = 'highpass'
  setParam(ctx, highpass.Q, 0.707)

  const mud = ctx.createBiquadFilter()
  mud.type = 'peaking'
  setParam(ctx, mud.Q, 1)

  const presence = ctx.createBiquadFilter()
  presence.type = 'peaking'

  const compressor = ctx.createDynamicsCompressor()
  const makeup = ctx.createGain()
  const limiter = ctx.createDynamicsCompressor()
  setCompressor(ctx, limiter, VOICE_BOOST_LIMITER)
  const trim = ctx.createGain()
  setParam(ctx, trim.gain, dbToGain(VOICE_BOOST_OUTPUT_TRIM_DB))

  highpass.connect(mud)
  mud.connect(presence)
  presence.connect(compressor)
  compressor.connect(makeup)
  makeup.connect(limiter)
  limiter.connect(trim)

  const apply = (level) => {
    const preset = VOICE_BOOST_PRESETS[normalizeVoiceBoostLevel(level)]
    if (!preset) return
    setParam(ctx, highpass.frequency, preset.highpassHz)
    setParam(ctx, mud.frequency, preset.mudHz)
    setParam(ctx, mud.gain, preset.mudDb)
    setParam(ctx, presence.frequency, preset.presenceHz)
    setParam(ctx, presence.Q, preset.presenceQ)
    setParam(ctx, presence.gain, preset.presenceDb)
    setCompressor(ctx, compressor, preset.compressor)
    setParam(ctx, makeup.gain, dbToGain(preset.makeupDb))
  }

  return { input: highpass, output: trim, apply }
}

// One AudioContext for the page: browsers limit how many can exist
let sharedContext = null

function resumeShared() {
  if (sharedContext && sharedContext.state !== 'running' && sharedContext.state !== 'closed') {
    sharedContext.resume().catch(() => {})
  }
}

/**
 * The page's AudioContext, created on first use. Null where Web Audio is missing.
 *
 * A context that is not running plays silence, and browsers (Safari on iPhone
 * above all) only let it start from a tap or key press, and suspend it in the
 * background. So every tap or key press, and returning to the page, resumes it.
 */
export function getSharedAudioContext() {
  if (sharedContext) return sharedContext
  if (typeof window === 'undefined') return null
  const Context = window.AudioContext || window.webkitAudioContext
  if (!Context) return null
  try {
    sharedContext = new Context({ latencyHint: 'playback' })
  } catch (error) {
    console.error('[VoiceBoost] Could not create an AudioContext', error)
    return null
  }
  for (const type of ['pointerdown', 'touchend', 'keydown']) {
    document.addEventListener(type, resumeShared, { capture: true, passive: true })
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resumeShared()
  })
  return sharedContext
}

export class VoiceBoost {
  /**
   * @param {HTMLAudioElement} audioEl
   * @param {{ getContext?: () => AudioContext|null }} [options] getContext is for tests
   */
  constructor(audioEl, options = {}) {
    this.audioEl = audioEl
    this.getContext = options.getContext || getSharedAudioContext
    this.level = 'off'
    this.ctx = null
    this.source = null
    this.chain = null
  }

  /** True once the element plays through Web Audio */
  get isRouted() {
    return !!this.source
  }

  /** @param {string} level 'off', 'light' or 'strong' */
  setLevel(level) {
    const next = normalizeVoiceBoostLevel(level)
    // Unchanged: reconnecting mid-playback could click, so only make sure the context runs
    if (next === this.level && (this.source || next === 'off')) {
      this.resume()
      return
    }
    this.level = next
    // Never routed and still off: leave the element alone
    if (this.level === 'off' && !this.source) return
    if (!this.ensureGraph()) return
    if (this.level !== 'off') this.chain.apply(this.level)
    this.source.disconnect()
    this.source.connect(this.level === 'off' ? this.ctx.destination : this.chain.input)
    this.resume()
  }

  /** Call when playback starts: a suspended context would play silence */
  resume() {
    const ctx = this.ctx
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {})
  }

  ensureGraph() {
    if (this.source) return true
    const ctx = this.getContext()
    if (!ctx || !this.audioEl) return false
    try {
      this.source = ctx.createMediaElementSource(this.audioEl)
    } catch (error) {
      console.error('[VoiceBoost] Could not route the audio element', error)
      return false
    }
    this.ctx = ctx
    this.chain = createVoiceBoostChain(ctx)
    this.chain.output.connect(ctx.destination)
    return true
  }

  destroy() {
    if (this.source) this.source.disconnect()
    if (this.chain) this.chain.output.disconnect()
    this.source = null
    this.chain = null
    this.ctx = null
    this.audioEl = null
  }
}
