const chai = require('chai')
const expect = chai.expect
const Path = require('path')

// A Vue client module (ES module syntax); mocha runs from the repository root
let vb
before(async () => {
  vb = await import(Path.resolve(process.cwd(), 'client/players/voiceBoost.js'))
})

/** Records what is connected to what, and what the audio params were set to */
function fakeContext() {
  const param = (value = 0) => ({
    value,
    setValueAtTime(v) {
      this.value = v
    }
  })
  const node = (name, params = {}) => ({
    name,
    outputs: [],
    ...params,
    connect(target) {
      this.outputs.push(target)
    },
    disconnect() {
      this.outputs = []
    }
  })
  const ctx = {
    state: 'suspended',
    currentTime: 0,
    resumes: 0,
    sources: 0,
    destination: node('destination'),
    resume() {
      this.resumes++
      this.state = 'running'
      return Promise.resolve()
    },
    createMediaElementSource(el) {
      if (el.routed) throw new Error('InvalidStateError: already routed')
      el.routed = true
      this.sources++
      return node('source')
    },
    createBiquadFilter: () => node('biquad', { type: '', frequency: param(), Q: param(), gain: param() }),
    createDynamicsCompressor: () => node('compressor', { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }),
    createGain: () => node('gain', { gain: param(1) })
  }
  return ctx
}

describe('voiceBoost (Vue client)', () => {
  it('accepts only off, light and strong', () => {
    expect(vb.normalizeVoiceBoostLevel('light')).to.equal('light')
    expect(vb.normalizeVoiceBoostLevel('strong')).to.equal('strong')
    expect(vb.normalizeVoiceBoostLevel('loud')).to.equal('off')
    expect(vb.normalizeVoiceBoostLevel(undefined)).to.equal('off')
  })

  it('leaves the audio element alone while it is off', () => {
    const ctx = fakeContext()
    const boost = new vb.VoiceBoost({}, { getContext: () => ctx })
    boost.setLevel('off')
    expect(boost.isRouted).to.be.false
    expect(ctx.sources).to.equal(0)
  })

  it('routes through the chain when turned on, and resumes the context', () => {
    const ctx = fakeContext()
    const boost = new vb.VoiceBoost({}, { getContext: () => ctx })
    boost.setLevel('light')
    expect(boost.isRouted).to.be.true
    expect(boost.source.outputs).to.deep.equal([boost.chain.input])
    expect(ctx.resumes).to.equal(1)
    // The chain ends at the speakers
    expect(boost.chain.output.outputs).to.deep.equal([ctx.destination])
  })

  it('applies the preset of the chosen level', () => {
    const ctx = fakeContext()
    const boost = new vb.VoiceBoost({}, { getContext: () => ctx })
    boost.setLevel('strong')
    expect(boost.chain.input.type).to.equal('highpass')
    expect(boost.chain.input.frequency.value).to.equal(vb.VOICE_BOOST_PRESETS.strong.highpassHz)
    boost.setLevel('light')
    expect(boost.chain.input.frequency.value).to.equal(vb.VOICE_BOOST_PRESETS.light.highpassHz)
  })

  it('bypasses the chain when turned off again, without routing the element twice', () => {
    const ctx = fakeContext()
    const el = {}
    const boost = new vb.VoiceBoost(el, { getContext: () => ctx })
    boost.setLevel('strong')
    boost.setLevel('off')
    expect(boost.source.outputs).to.deep.equal([ctx.destination])
    boost.setLevel('light')
    expect(boost.source.outputs).to.deep.equal([boost.chain.input])
    expect(ctx.sources).to.equal(1)
  })

  it('does not reconnect when the level is set again unchanged', () => {
    const ctx = fakeContext()
    const boost = new vb.VoiceBoost({}, { getContext: () => ctx })
    boost.setLevel('light')
    let disconnects = 0
    const original = boost.source.disconnect
    boost.source.disconnect = function () {
      disconnects++
      return original.call(this)
    }
    ctx.state = 'suspended'
    boost.setLevel('light')
    expect(disconnects).to.equal(0)
    // ...but still resumes a suspended context
    expect(ctx.resumes).to.equal(2)
  })

  it('does nothing where Web Audio is missing', () => {
    const boost = new vb.VoiceBoost({}, { getContext: () => null })
    boost.setLevel('strong')
    expect(boost.isRouted).to.be.false
    expect(() => boost.resume()).to.not.throw()
  })

  it('disconnects on destroy', () => {
    const ctx = fakeContext()
    const boost = new vb.VoiceBoost({}, { getContext: () => ctx })
    boost.setLevel('light')
    const { source, chain } = boost
    boost.destroy()
    expect(source.outputs).to.deep.equal([])
    expect(chain.output.outputs).to.deep.equal([])
    expect(boost.isRouted).to.be.false
  })

  it('keeps every preset within sensible bounds', () => {
    for (const level of ['light', 'strong']) {
      const p = vb.VOICE_BOOST_PRESETS[level]
      expect(p.highpassHz).to.be.within(40, 150)
      expect(p.presenceHz).to.be.within(1500, 5000)
      expect(p.presenceDb).to.be.within(0, 9)
      expect(p.makeupDb).to.be.within(0, 12)
      expect(p.compressor.ratio).to.be.within(1, 10)
    }
    expect(vb.VOICE_BOOST_PRESETS.strong.makeupDb).to.be.greaterThan(vb.VOICE_BOOST_PRESETS.light.makeupDb)
  })
})
