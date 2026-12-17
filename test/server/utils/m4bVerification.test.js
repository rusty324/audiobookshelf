const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')
const Path = require('path')
const os = require('os')
const fs = require('fs')
const { spawnSync } = require('child_process')

const Logger = require('../../../server/Logger')
const { verifyMergedFile, durationsMatch, durationTolerance, timemarkToSeconds, DecodeOutputParser } = require('../../../server/utils/m4bVerification')

describe('m4bVerification', () => {
  describe('durationTolerance / durationsMatch', () => {
    it('allows 1% of the length, at least 10 seconds', () => {
      expect(durationTolerance(60)).to.equal(10)
      expect(durationTolerance(13 * 3600)).to.equal(468)
    })

    it('accepts small differences and rejects a book that came out an hour long', () => {
      expect(durationsMatch(13 * 3600, 13 * 3600 - 2)).to.equal(true)
      expect(durationsMatch(13 * 3600, 13 * 3600 + 400)).to.equal(true)
      expect(durationsMatch(13 * 3600, 58 * 60)).to.equal(false)
      expect(durationsMatch(300, 289)).to.equal(false)
    })
  })

  describe('timemarkToSeconds', () => {
    it('reads ffmpeg time marks', () => {
      expect(timemarkToSeconds('13:02:44.51')).to.be.closeTo(46964.51, 0.001)
      expect(timemarkToSeconds('00:00:05.00')).to.equal(5)
      expect(timemarkToSeconds('N/A')).to.equal(null)
    })
  })

  describe('DecodeOutputParser', () => {
    it('keeps the last position and counts every other line as an error, across chunk boundaries', () => {
      const parser = new DecodeOutputParser()
      expect(parser.push('size=N/A time=00:00:10.00 bitrate=N/A speed=280x    \rsize=N/A ti')).to.equal(10)
      expect(parser.push('me=00:01:00.50 bitrate=N/A\r[aac @ 0x1] Reserved bit set.\n[aac @ 0x1] Prediction')).to.equal(60.5)
      parser.push(' is not allowed in AAC-LC.\n')
      parser.end()
      expect(parser.lastTime).to.equal(60.5)
      expect(parser.errorCount).to.equal(2)
      expect(parser.errors).to.deep.equal(['[aac @ 0x1] Reserved bit set.', '[aac @ 0x1] Prediction is not allowed in AAC-LC.'])
    })
  })

  describe('verifyMergedFile (with ffmpeg)', function () {
    this.timeout(60000)
    let dir
    const hasFfmpeg = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-version']).status === 0 && spawnSync(process.env.FFPROBE_PATH || 'ffprobe', ['-version']).status === 0
    const ffmpeg = (...args) => {
      const result = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-y', ...args])
      if (result.status !== 0) throw new Error(result.stderr.toString())
    }

    before(function () {
      if (!hasFfmpeg) return this.skip()
      dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'm4bverify-'))
      // Two 30s mp3 "tracks" and the 60s m4b made from them, with 2 chapters
      ffmpeg('-f', 'lavfi', '-i', 'sine=f=440:d=30', '-b:a', '64k', Path.join(dir, 'a.mp3'))
      ffmpeg('-f', 'lavfi', '-i', 'sine=f=660:d=30', '-b:a', '64k', Path.join(dir, 'b.mp3'))
      fs.writeFileSync(Path.join(dir, 'meta.txt'), ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=30000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=30000\nEND=60000\ntitle=Two\n')
      ffmpeg('-f', 'lavfi', '-i', 'sine=f=440:d=60', '-i', Path.join(dir, 'meta.txt'), '-map', '0:a', '-map_metadata', '1', '-c:a', 'aac', '-b:a', '64k', '-f', 'mp4', Path.join(dir, 'good.m4b'))
      // Only the first 20 seconds: what a squeezed encode looks like
      ffmpeg('-f', 'lavfi', '-i', 'sine=f=440:d=20', '-i', Path.join(dir, 'meta.txt'), '-map', '0:a', '-map_metadata', '1', '-c:a', 'aac', '-b:a', '64k', '-f', 'mp4', Path.join(dir, 'short.m4b'))
    })

    after(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    })

    beforeEach(() => {
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
    })

    afterEach(() => sinon.restore())

    const inputs = () => [Path.join(dir, 'a.mp3'), Path.join(dir, 'b.mp3')]

    it('passes a complete file and reports its length and chapters', async () => {
      const progress = []
      const result = await verifyMergedFile({ filepath: Path.join(dir, 'good.m4b'), expectedDuration: 60, expectedChapterCount: 2, inputPaths: inputs(), onProgress: (f) => progress.push(f) })
      expect(result.ok).to.equal(true)
      expect(result.duration).to.be.closeTo(60, 0.5)
      expect(result.chapterCount).to.equal(2)
      expect(progress.at(-1)).to.be.closeTo(1, 0.05)
    })

    it('fails a file that plays for less time than the audio files', async () => {
      const result = await verifyMergedFile({ filepath: Path.join(dir, 'short.m4b'), expectedDuration: 60, expectedChapterCount: 2, inputPaths: inputs() })
      expect(result.ok).to.equal(false)
      expect(result.reason.key).to.equal('MessageTaskM4bVerifyDurationMismatch')
      expect(result.reason.subs).to.deep.equal(['00:00:20', '00:01:00'])
      expect(result.reason.text).to.include('The original audio files were not changed')
    })

    it('passes when only the library track lengths are stale and the files themselves match', async () => {
      const result = await verifyMergedFile({ filepath: Path.join(dir, 'good.m4b'), expectedDuration: 20, expectedChapterCount: 2, inputPaths: inputs() })
      expect(result.ok).to.equal(true)
    })

    it('does not measure the inputs again when the caller already measured them', async () => {
      const result = await verifyMergedFile({ filepath: Path.join(dir, 'good.m4b'), expectedDuration: 20, expectedChapterCount: 2, inputPaths: inputs(), inputsMeasured: true })
      expect(result.ok).to.equal(false)
      expect(result.reason.subs).to.deep.equal(['00:01:00', '00:00:20'])
    })

    it('fails when chapters are missing', async () => {
      const result = await verifyMergedFile({ filepath: Path.join(dir, 'good.m4b'), expectedDuration: 60, expectedChapterCount: 3, inputPaths: inputs() })
      expect(result.ok).to.equal(false)
      expect(result.reason.key).to.equal('MessageTaskM4bVerifyChapterMismatch')
    })

    it('fails a file with damaged audio', async () => {
      const bad = Path.join(dir, 'damaged.m4b')
      const bytes = fs.readFileSync(Path.join(dir, 'good.m4b'))
      // Overwrite part of the audio data in the middle of the file
      for (let i = Math.floor(bytes.length / 2); i < Math.floor(bytes.length / 2) + 4000; i++) bytes[i] = (i * 7919) & 0xff
      fs.writeFileSync(bad, bytes)
      const result = await verifyMergedFile({ filepath: bad, expectedDuration: 60, expectedChapterCount: 2, inputPaths: inputs() })
      expect(result.ok).to.equal(false)
      expect(result.reason.key).to.equal('MessageTaskM4bVerifyDecodeErrors')
    })

    it('fails a truncated file', async () => {
      const truncated = Path.join(dir, 'truncated.m4b')
      const bytes = fs.readFileSync(Path.join(dir, 'good.m4b'))
      fs.writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 3)))
      const result = await verifyMergedFile({ filepath: truncated, expectedDuration: 60, expectedChapterCount: 2, inputPaths: inputs() })
      expect(result.ok).to.equal(false)
      expect(result.reason.key).to.equal('MessageTaskM4bVerifyUnreadable')
    })
  })
})
