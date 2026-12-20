const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const Path = require('path')
const os = require('os')
const fs = require('fs')
const { spawnSync } = require('child_process')

const Logger = require('../../../server/Logger')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const { measureAudioFiles, remapChaptersToTracks, decodeAudio } = require('../../../server/utils/m4bVerification')

describe('M4B encode with measured track lengths', () => {
  describe('remapChaptersToTracks', () => {
    it('moves one-chapter-per-file chapters onto the measured lengths', () => {
      const chapters = [
        { id: 0, start: 0, end: 48, title: 'a' },
        { id: 1, start: 48, end: 96, title: 'b' },
        { id: 2, start: 96, end: 144, title: 'c' }
      ]
      const { chapters: out, remapped } = remapChaptersToTracks(chapters, [48, 48, 48], [120, 120, 120])
      expect(remapped).to.equal(true)
      expect(out.map((c) => [c.start, c.end])).to.deep.equal([
        [0, 120],
        [120, 240],
        [240, 360]
      ])
      expect(out[1].title).to.equal('b')
    })

    it('shifts embedded chapters inside each file by the measured lengths of the files before it', () => {
      // File 1 has chapters at 0 and 20; file 2 at 0 and 10 (stored lengths 48, 48; real 120, 120)
      const chapters = [
        { id: 0, start: 0, end: 20, title: '1a' },
        { id: 1, start: 20, end: 48, title: '1b' },
        { id: 2, start: 48, end: 58, title: '2a' },
        { id: 3, start: 58, end: 96, title: '2b' }
      ]
      const { chapters: out } = remapChaptersToTracks(chapters, [48, 48], [120, 120])
      expect(out.map((c) => [c.start, c.end])).to.deep.equal([
        [0, 20],
        [20, 120],
        [120, 130],
        [130, 240]
      ])
    })

    it('leaves chapters alone when they do not follow the files (for example looked up online)', () => {
      const chapters = [
        { id: 0, start: 0, end: 200, title: 'x' },
        { id: 1, start: 200, end: 360, title: 'y' }
      ]
      const result = remapChaptersToTracks(chapters, [48, 48, 48], [120, 120, 120])
      expect(result.remapped).to.equal(false)
      expect(result.chapters).to.equal(chapters)
    })
  })

  describe('with ffmpeg', function () {
    this.timeout(120000)
    let dir
    const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg'
    const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe'
    const hasFfmpeg = spawnSync(ffmpegPath, ['-version']).status === 0 && spawnSync(ffprobePath, ['-version']).status === 0
    const ffmpeg = (...args) => {
      const result = spawnSync(ffmpegPath, ['-v', 'error', '-y', ...args])
      if (result.status !== 0) throw new Error(result.stderr.toString())
    }
    const probeDuration = (path) => Number(spawnSync(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]).stdout.toString())
    const paths = () => ['t1.mp3', 't2.mp3', 't3.mp3'].map((f) => Path.join(dir, f))

    before(function () {
      if (!hasFfmpeg) return this.skip()
      dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'm4bmeasured-'))
      // 120s VBR MP3s with no Xing header: loud noise, then silence. ffprobe
      // estimates the length from the first frames' high bitrate, so it reads
      // each file as well under a minute, as an Audiobookshelf scan would.
      for (const path of paths()) {
        ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=r=44100:d=30', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=90', '-filter_complex', '[0][1]concat=n=2:v=0:a=1', '-c:a', 'libmp3lame', '-q:a', '0', '-write_xing', '0', path)
      }
    })

    after(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    })

    beforeEach(() => {
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
      sinon.stub(Logger, 'debug')
    })
    afterEach(() => sinon.restore())

    it('the test files have header lengths far shorter than the audio', () => {
      for (const path of paths()) expect(probeDuration(path)).to.be.below(80)
    })

    it('measures how long each file really plays', async () => {
      const result = await measureAudioFiles(paths())
      expect(result.durations).to.have.length(3)
      for (const d of result.durations) expect(d).to.be.closeTo(120, 0.5)
    })

    it('reports a file it cannot read', async () => {
      const bad = Path.join(dir, 'not-audio.mp3')
      fs.writeFileSync(bad, 'not audio')
      const result = await measureAudioFiles([paths()[0], bad])
      expect(result.failedPath).to.equal(bad)
    })

    const merge = async (durations, name) => {
      const tracks = paths().map((path, i) => ({ index: i + 1, duration: durations[i], metadata: { path, ext: '.mp3' } }))
      const output = Path.join(dir, name)
      await ffmpegHelpers.mergeAudioFiles(
        tracks,
        durations.reduce((a, b) => a + b, 0),
        dir,
        output,
        { codec: 'aac', bitrate: '64k', channels: 1 }
      )
      return (await decodeAudio(output)).duration
    }

    it('writes a short m4b when given the header lengths (the bug)', async () => {
      const length = await merge(paths().map(probeDuration), 'stored.m4b')
      expect(length).to.be.below(300)
    })

    it('writes the whole book when given the measured lengths', async () => {
      const { durations } = await measureAudioFiles(paths())
      const length = await merge(durations, 'measured.m4b')
      expect(length).to.be.closeTo(360, 1)
    })
  })
})
