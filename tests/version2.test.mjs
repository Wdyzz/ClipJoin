import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { EventEmitter, once } from 'node:events'
import { NsisUpdater } from 'electron-updater'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import { request } from 'node:http'
import { updates } from '../desktop/updates.cjs'
import { plan } from '../server/plan.mjs'
import { recommend, samplePoints, inspectClip } from '../server/inspect.mjs'
import { root, ffmpeg, probe, run } from '../server/media.mjs'

async function scratch(t) {
  const dir = await mkdtemp(path.join(root, '.test-v2-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
test('inspection maps retained segments to source timestamps', () => {
  const pts = samplePoints([
    { seek: 10, info: { duration: 1 } },
    { seek: 40, info: { duration: 4 } },
  ])
  assert.deepEqual(
    pts.map((p) => p.start),
    [10, 41.125, 43.25],
  )
  assert.equal(samplePoints([{ seek: 7, info: { duration: 0.22 } }])[0].duration, 0.22)
})
test('inspection identifies a better container without discarding edits', async (t) => {
  const file = path.join(await scratch(t), 'source.mp4')
  await run(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=yellow:s=320x180:d=3',
    '-f',
    'lavfi',
    '-i',
    'sine=duration=3',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file,
  ])
  const clip = { path: file, ...(await probe(file)) }
  clip.size = clip.info.size
  const items = [clip, clip]
  const opts = { format: 'webm' }
  const candidate = recommend(items, opts, [], plan(items, opts, []))
  assert.equal(candidate.format, 'mp4')
  assert.equal(candidate.copy, true)
  const report = await inspectClip([clip], new Map(), new AbortController().signal)
  assert.equal(report.samples.length, 3)
  assert.equal(
    report.samples.some((p) => p.silent || p.black || p.unreadable),
    false,
  )
  clip.trimmed = true
  assert.equal(recommend(items, opts, [], plan(items, opts, [])), null)
})
test('updater refuses unrecognised assets and ignores repeated checks', () => {
  const mock = new EventEmitter()
  let checks = 0
  mock.checkForUpdates = async () => {
    checks++
  }
  const flow = updates(mock, () => {}, true)
  flow.check()
  flow.check()
  assert.equal(checks, 1)
  mock.emit('update-available', { version: '2.1.0', files: [{ url: 'other.exe' }] })
  assert.equal(flow.get().phase, 'error')
  mock.emit('update-not-available')
  assert.equal(flow.get().phase, 'current')
  mock.emit('error', new Error('No published versions on GitHub'))
  assert.match(flow.get().message, /发布页/)
})
for (const broken of [false, true])
  test(
    'isolated NSIS download ' + (broken ? 'rejects bad checksum' : 'verifies update without running it'),
    { timeout: 15000 },
    async (t) => {
      const dir = await scratch(t)
      const data = Buffer.from('Non-executable test payload')
      const sha512 = createHash('sha512')
        .update(broken ? 'bad' : data)
        .digest('base64')
      const url = 'ClipJoin-Setup-2.0.1-x64.exe'
      const manifest = JSON.stringify({
        version: '2.0.1',
        files: [{ url, sha512, size: data.length }],
        path: url,
        sha512,
      })
      const server = createServer((req, res) => {
        if (req.url.startsWith('/latest.yml')) return res.end(manifest)
        if (req.url === '/' + url) return res.end(data)
        res.writeHead(404).end()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => server.close())
      const config = path.join(dir, 'app-update.yml')
      await writeFile(config, 'updaterCacheDirName: test-cache')
      const updater = new NsisUpdater(null, {
        isPackaged: true,
        version: '2.0.0',
        name: 'test',
        whenReady: async () => {},
        appUpdateConfigPath: config,
        userDataPath: dir,
        baseCachePath: dir,
        onQuit: () => {},
      })
      updater.httpExecutor = new ElectronHttpExecutor()
      updater.httpExecutor.createRequest = (options, cb) => request(options, cb)
      updater.setFeedURL({ provider: 'generic', url: 'http://127.0.0.1:' + server.address().port + '/' })
      updater.logger = null
      let error
      updater.on('error', (e) => {
        error = e
      })
      updater.disableDifferentialDownload = true
      let finish
      const done = new Promise((resolve) => {
        finish = resolve
      })
      const flow = updates(
        updater,
        (s) => {
          if (['ready', 'error'].includes(s.phase)) finish(s.phase)
        },
        true,
      )
      flow.check()
      assert.equal(await done, broken ? 'error' : 'ready', error?.message)
      if (broken) assert.match(error.message, /checksum mismatch/i)
      assert.equal(updater.autoInstallOnAppQuit, false)
    },
  )
