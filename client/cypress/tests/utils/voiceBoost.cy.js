import { createVoiceBoostChain } from '@/players/voiceBoost'

// Renders a speech-like test signal through the real Web Audio chain (offline, so no
// speakers needed) and checks what Voice boost does to it.
const RATE = 44100
const SEGMENT = 3 // seconds per level: quiet, loud, full scale
const LEVELS_DB = [-30, -8, 0]

function speechLikeBuffer(ctx) {
  const n = RATE * SEGMENT * LEVELS_DB.length
  const buffer = ctx.createBuffer(1, n, RATE)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < n; i++) {
    const t = i / RATE
    const level = Math.pow(10, LEVELS_DB[Math.floor(t / SEGMENT)] / 20)
    // Harmonics of a 150 Hz voice, 4 syllables a second, plus 50 Hz hum
    let v = 0
    for (let h = 1; h <= 25; h++) v += Math.sin(2 * Math.PI * 150 * h * t) / h
    v *= 0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t)
    v = v / 1.6 + 0.15 * Math.sin(2 * Math.PI * 50 * t)
    data[i] = Math.max(-1, Math.min(1, v * level))
  }
  return buffer
}

async function render(level) {
  const n = RATE * SEGMENT * LEVELS_DB.length
  const ctx = new OfflineAudioContext(1, n, RATE)
  const source = ctx.createBufferSource()
  source.buffer = speechLikeBuffer(ctx)
  if (level === 'off') {
    source.connect(ctx.destination)
  } else {
    const chain = createVoiceBoostChain(ctx)
    chain.apply(level)
    source.connect(chain.input)
    chain.output.connect(ctx.destination)
  }
  source.start()
  const out = (await ctx.startRendering()).getChannelData(0)
  // Loudness and peak per segment, skipping its first second so the compressor has settled
  return LEVELS_DB.map((_, s) => {
    let sum = 0
    let peak = 0
    let count = 0
    for (let i = RATE * (s * SEGMENT + 1); i < RATE * (s + 1) * SEGMENT; i++) {
      sum += out[i] * out[i]
      peak = Math.max(peak, Math.abs(out[i]))
      count++
    }
    return { rmsDb: 10 * Math.log10(sum / count), peak }
  })
}

describe('Voice boost chain', () => {
  let results
  before(async () => {
    results = { off: await render('off'), light: await render('light'), strong: await render('strong') }
  })

  it('makes quiet speech louder, Strong more than Light', () => {
    const [offQuiet] = results.off
    expect(results.light[0].rmsDb - offQuiet.rmsDb).to.be.greaterThan(8)
    expect(results.strong[0].rmsDb - results.light[0].rmsDb).to.be.greaterThan(3)
  })

  it('narrows the gap between quiet and loud passages', () => {
    const gap = (r) => r[1].rmsDb - r[0].rmsDb
    expect(gap(results.off)).to.be.closeTo(22, 1)
    expect(gap(results.light)).to.be.lessThan(14)
    expect(gap(results.strong)).to.be.lessThan(gap(results.light))
  })

  it('does not make loud speech much louder', () => {
    for (const level of ['light', 'strong']) {
      expect(results[level][1].rmsDb - results.off[1].rmsDb).to.be.within(-3, 4)
    }
  })

  it('never clips, even for a full-scale input', () => {
    for (const level of ['light', 'strong']) {
      for (const segment of results[level]) expect(segment.peak).to.be.lessThan(0.95)
    }
  })
})
