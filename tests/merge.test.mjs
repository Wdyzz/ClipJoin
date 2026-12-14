import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtemp, readFile, rm, readdir, writeFile } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { setTimeout as pause } from 'node:timers/promises'
import { root, ffmpeg, run, probe, encoders } from '../server/media.mjs'
import { execute } from '../server/jobs.mjs'
import { randomUUID } from 'node:crypto'
import { plan, filename } from '../server/plan.mjs'

test('filename and dimension checks', () => {
  for (const bad of ['CON', '../video', 'a/b', 'a:b', 'a\\b', 'a\nb']) {
    assert.throws(() => filename(bad, 'mp4'))
  }
  assert.equal(filename('作品.mov', 'mp4'), '作品.mp4')
  const file = { v: { codec_name: 'h264' }, info: { width: 360, height: 640, duration: 1, fps: 30 } }
  assert.throws(() => plan([file, file], { resolution: { width: 511, height: 200 } }, []))
  assert.equal(plan([file, file], { mode: 'encode' }, []).acceleration, 'CPU 回退')
  assert.throws(() => plan([file, file], { nvPreset: 'p1' }, []))
})

test('NVDEC and matching stereo AAC respect stream metadata and filters', () => {
  const devices = [{ engine: 'NVENC', scale: true, cuda: true, cudaPad: true }]
  const a = { codec_name: 'aac', channels: 2, extradata_hash: 'same', duration: '1.005', start_time: '0' }
  const v = {
    codec_name: 'hevc',
    pix_fmt: 'yuv420p',
    start_time: '0',
    r_frame_rate: '30/1',
    avg_frame_rate: '30/1',
  }
  const first = { a, v, info: { width: 1920, height: 1080, duration: 1, fps: 30 } }
  const next = {
    ...first,
    a: { ...a, channel_layout: 'stereo' },
    info: { ...first.info, width: 1280, height: 720 },
  }
  const evaluate = (other, opts = {}) => plan([first, other], opts, devices)
  assert.equal(evaluate(next).cuda, true)
  assert.equal(evaluate(next).nvPreset, 'p2')
  assert.equal(evaluate(next, { nvPreset: 'p2' }).nvPreset, 'p2')
  assert.equal(evaluate(next, { hardware: 'cpu' }).cuda, false)
  assert.equal(evaluate(next, { hardware: 'gpu' }).cuda, true)
  assert.throws(() => evaluate(next, { hardware: 'bad' }))
  const vfr = {
    ...next,
    v: { ...v, avg_frame_rate: '30000/1001' },
    info: { ...next.info, fps: 30000 / 1001 },
  }
  // 30 vs 29.97 数值差 < 0.05，新判定不再强制 fps filter，cuda 继续可用
  assert.equal(evaluate(vfr).cuda, true)
  assert.equal(evaluate(vfr, { hardware: 'gpu' }).cuda, true)
  assert.equal(evaluate(next).copyAudio, true)
  assert.equal(evaluate({ ...next, a: { ...a, extradata_hash: 'different' } }).copyAudio, false)
  assert.equal(evaluate({ ...next, a: { ...a, duration: '1.5' } }).copyAudio, false)
  assert.equal(evaluate({ ...next, rotation: 90 }).cuda, false)
  assert.equal(evaluate(next, { format: 'webm' }).copyAudio, false)
  assert.equal(evaluate(next, { engine: 'CPU' }).cuda, false)
  assert.equal(evaluate(first).copy, true)
})

test('end-to-end FFmpeg API', { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(root, '.test-merge-'))
  const port = String(32000 + Math.floor(Math.random() * 10000))
  const server = spawn(process.execPath, ['server/index.mjs'], {
    windowsHide: true,
    env: {
      ...process.env,
      PORT: port,
      HOST: '127.0.0.1',
      DATA_DIR: dir,
      CACHE_DIR: path.join(dir, 'cache'),
      MAX_JOBS: '1',
      MAX_QUEUE: '2',
      FILE_MB: '8',
      STORAGE_MB: '60',
    },
  })
  t.after(async () => {
    if (server.exitCode === null) {
      await new Promise((resolve) => {
        server.once('close', resolve)
        server.kill()
      })
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Backend timeout')), 50000)
    server.stderr.on('data', (data) => console.error(String(data)))
    server.stdout.on('data', (data) => {
      if (String(data).includes('ClipJoin http')) {
        clearTimeout(timer)
        resolve()
      }
    })
    server.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('Backend exited'))
    })
  })
  let cookie
  async function call(route, body, code = 200, method = body ? 'POST' : 'GET') {
    const file = Buffer.isBuffer(body)
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method,
      headers: {
        'X-ClipJoin': '1',
        ...(cookie ? { cookie } : {}),
        ...(body ? { 'Content-Type': file ? 'application/octet-stream' : 'application/json' } : {}),
      },
      body: file ? body : JSON.stringify(body),
    })
    cookie ||= response.headers.get('set-cookie')?.split(';')[0]
    if (response.status !== code) assert.fail(route + ' ' + response.status + ' ' + (await response.text()))
    if (code === 200 && (route.endsWith('/download') || route.endsWith('/thumb')))
      return Buffer.from(await response.arrayBuffer())
    return code === 204 ? null : response.json()
  }
  const { devices, limits, watermark } = await call('config')
  assert.equal(limits.parallelUploads, 4)
  assert.equal(limits.file, 8 * 1024 ** 2)
  assert.equal(limits.total, 20 * 1024 ** 2)
  assert.equal(limits.remaining, limits.total)
  assert.ok(limits.free > limits.reserve)
  // A concurrent client must see the declared size reserved even before the body is complete.
  const partial = request('http://127.0.0.1:' + port + '/api/files?name=pending.mp4', {
    method: 'POST',
    headers: {
      'X-ClipJoin': '1',
      'Content-Type': 'application/octet-stream',
      'Content-Length': 5 * 1024 ** 2,
      cookie,
    },
  })
  partial.on('error', () => {})
  try {
    partial.write(Buffer.alloc(1024))
    for (let i = 0; i < 50 && (await call('config')).limits.used === 0; i++) await pause(20)
    const reserved = (await call('config')).limits
    assert.equal(reserved.used, 5 * 1024 ** 2)
    assert.equal(reserved.remaining, 15 * 1024 ** 2)
  } finally {
    partial.destroy()
  }
  for (let i = 0; i < 50 && (await call('config')).limits.used !== 0; i++) await pause(20)
  assert.equal((await call('config')).limits.remaining, limits.total)
  const ids = []
  for (const [i, color] of ['red', 'green', 'blue', 'tall'].entries()) {
    const file = path.join(dir, color + '.mp4')
    const input =
      color === 'tall'
        ? ['testsrc2=s=360x800:d=1']
        : ['color=c=' + color + ':s=640x360:d=1', '-f', 'lavfi', '-i', 'sine=duration=1']
    await run(ffmpeg, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      ...input,
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      file,
    ])
    ids.push((await call('files?name=' + i + '.mp4', await readFile(file), 201)).id)
  }
  assert.equal((await call('files/' + ids[3])).width, 360)
  const days = await readdir(path.join(dir, 'cache'))
  assert.equal(days.length, 1)
  assert.match(days[0], /^\d{4}-\d{2}-\d{2}$/)
  const cacheDir = path.join(dir, 'cache', days[0])
  assert.ok(!(await readdir(cacheDir)).some((name) => name.endsWith('.jpg')))
  const thumb = 'files/' + ids[0] + '/thumb'
  const [first, second] = await Promise.all([call(thumb), call(thumb)])
  assert.equal(first.readUInt16BE(), 0xffd8)
  assert.deepEqual(first, second)
  assert.deepEqual(
    (await readdir(cacheDir)).filter((name) => name.endsWith('.jpg')),
    [port + '-' + ids[0] + '.jpg'],
  )
  assert.equal((await call('session')).clips.length, 4)
  const uploaded = (await call('config')).limits
  assert.equal(uploaded.slots, limits.count - 4)
  assert.ok(uploaded.used > 0)
  assert.equal(uploaded.used + uploaded.remaining, limits.total)
  const owner = cookie
  cookie = undefined
  await call('files/' + ids[0], undefined, 404)
  await call(thumb, undefined, 404)
  await call('files/' + ids[0] + '/preview', undefined, 404)
  cookie = owner
  const previewUrl = 'http://127.0.0.1:' + port + '/api/files/' + ids[0]
  const piece = await fetch(previewUrl + '/preview', { headers: { cookie, range: 'bytes=0-15' } })
  assert.equal(piece.status, 206)
  assert.equal((await piece.arrayBuffer()).byteLength, 16)
  const proxy = await fetch(previewUrl + '/proxy?start=0.2', { headers: { cookie } })
  assert.equal(proxy.status, 200)
  assert.equal(Buffer.from(await proxy.arrayBuffer()).toString('ascii', 4, 8), 'ftyp')
  const wave = await call('files/' + ids[0] + '/waveform')
  assert.equal(wave.length, 480)
  assert.ok(Math.max(...wave) > 0)
  assert.equal((await call('files/' + ids[0] + '/keyframe?start=0.6')).seconds, 0)
  await call('files?name=..%2Ffile.mp4', Buffer.from('a'), 400)
  await call('files?name=bad.mp4', Buffer.from('not media'), 422)
  const mixed = { ids: [ids[0], ids[3]] }
  const blocked = await call('plan', { ...mixed, mode: 'copy' })
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.estimate, undefined)
  await call('jobs', mixed, 409)
  async function finish(job, status = 'done') {
    let observed = false
    for (let i = 0; i < 600 && ['queued', 'running'].includes(job.status); i++) {
      await pause(100)
      job = await call('jobs/' + job.id)
      if (job.percent > 0 && job.percent < 100) observed = true
    }
    const { log } = await call('jobs/' + job.id + '/log')
    assert.equal(job.status, status, log)
    console.log(job.stage, job.acceleration, job.result?.format, observed ? 'progress' : '')
    return { job, log }
  }
  const ordered = { ids: [ids[2], ids[0], ids[1]] }
  const directEstimate = (await call('plan', ordered)).estimate
  assert.ok(directEstimate.seconds[0] > 0 && directEstimate.seconds[1] >= directEstimate.seconds[0])
  assert.equal(directEstimate.bytes[0], directEstimate.bytes[1])
  const { job: copy, log } = await finish(await call('jobs', { ...ordered, chapters: true }, 202))
  assert.match(log, /"-c" "copy"/)
  const result = path.join(dir, 'result.mp4')
  await writeFile(result, await call('jobs/' + copy.id + '/download'))
  assert.equal((await probe(result)).info.width, 640)
  assert.deepEqual(
    (await probe(result, { chapters: true })).chapters.map((c) => [c.tags.title, Number(c.start_time)]),
    [
      ['2', 0],
      ['0', 1],
      ['1', 2],
    ],
  )
  const frames = execFileSync(
    ffmpeg,
    [
      '-v',
      'error',
      '-i',
      result,
      '-vf',
      'fps=1,scale=1:1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { windowsHide: true },
  )
  const dominant = (i) => {
    const rgb = [...frames.subarray(i * 3, i * 3 + 3)]
    return rgb.indexOf(Math.max(...rgb))
  }
  assert.deepEqual([0, 1, 2].map(dominant), [2, 0, 1])
  cookie = undefined
  await call('jobs/' + copy.id, undefined, 404, 'DELETE')
  cookie = owner
  assert.ok((await readdir(dir)).includes(copy.id + '.mp4'))
  await call('jobs/' + copy.id, undefined, 204, 'DELETE')
  assert.ok(!(await readdir(dir)).includes(copy.id + '.mp4'))
  await call('jobs/' + copy.id + '/download', undefined, 404)
  const session = await call('session')
  assert.equal(session.job, undefined)
  assert.equal(session.clips.length, 4)
  const cuts = {
    ids: [ids[2], ids[0]],
    ranges: {
      [ids[2]]: [
        { start: 0, end: 0.2 },
        { start: 0.6, end: 1 },
      ],
      [ids[0]]: [{ start: 0.2, end: 0.8 }],
    },
  }
  const preview = await call('plan', cuts)
  assert.ok(Math.abs(preview.duration - 1.2) < 1e-6)
  assert.ok(preview.trimmed && !preview.copy && !preview.copyAudio && !preview.copyVideo)
  assert.ok(preview.estimate.bytes[1] > preview.estimate.bytes[0])
  assert.ok((await call('plan', { ...cuts, mode: 'copy' })).blocked)
  await call('jobs', cuts, 409)
  for (const invalid of [
    [{ start: -1, end: 1 }],
    [{ start: 0, end: 1.2 }],
    [
      { start: 0, end: 0.5 },
      { start: 0.4, end: 1 },
    ],
    [],
    [{ start: '0', end: 1 }],
  ])
    await call('plan', { ...ordered, ranges: { [ids[2]]: invalid } }, 400)
  const edited = await finish(await call('jobs', { ...cuts, chapters: true, allowEncode: true }, 202))
  assert.deepEqual(
    edited.job.chapters.map((c) => c.start),
    [0, 600],
  )
  const output = path.join(dir, 'edited.mp4')
  await writeFile(output, await call('jobs/' + edited.job.id + '/download'))
  const media = await probe(output)
  assert.equal(Number(media.v.nb_frames), 30)
  assert.ok(Math.abs(media.a.duration - 1.2) < 0.05)
  const single = await finish(
    await call(
      'jobs',
      { ids: [ids[0]], ranges: { [ids[0]]: [{ start: 0.4, end: 0.8 }] }, engine: 'CPU', allowEncode: true },
      202,
    ),
  )
  assert.ok(Math.abs(single.job.result.duration - 0.4) < 0.05)
  // Three different colors and tones reveal an accidental seek to the first frame.
  const montage = path.join(dir, 'source-abc.mp4')
  await run(ffmpeg, [
    '-v',
    'error',
    ...['red', 'green', 'blue'].flatMap((color, i) => [
      '-f',
      'lavfi',
      '-i',
      'color=' + color + ':s=320x180:d=1:r=25',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=1:frequency=' + [330, 660, 990][i],
    ]),
    '-filter_complex',
    '[0:v][1:a][2:v][3:a][4:v][5:a]concat=n=3:v=1:a=1[v][a]',
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    montage,
  ])
  const sourceId = (await call('files?name=abc.mp4', await readFile(montage), 201)).id
  const montageEdit = await finish(
    await call(
      'jobs',
      {
        ids: [sourceId],
        ranges: {
          [sourceId]: [
            { start: 0.2, end: 0.8 },
            { start: 2.2, end: 2.8 },
          ],
        },
        allowEncode: true,
      },
      202,
    ),
  )
  const editedPath = path.join(dir, 'ac.mp4')
  await writeFile(editedPath, await call('jobs/' + montageEdit.job.id + '/download'))
  const rgb = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', editedPath, '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { windowsHide: true },
  )
  assert.equal(rgb.length, 90)
  for (let i = 0; i < 30; i++) assert.ok(rgb[i * 3 + (i < 15 ? 0 : 2)] > 200)
  const pcm = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', editedPath, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1'],
    { windowsHide: true },
  )
  for (const [start, hz] of [
    [800, 330],
    [5600, 990],
  ]) {
    let edges = 0
    for (let i = start; i < start + 3200; i++)
      if (pcm.readInt16LE(2 * i) < 0 && pcm.readInt16LE(2 * i + 2) >= 0) edges++
    assert.ok(Math.abs(edges / 0.4 - hz) < 8)
  }
  await call('files/' + sourceId, undefined, 204, 'DELETE')
  assert.equal((await call('plan', ordered)).copy, true)
  const quick = await finish(
    await call('jobs', { ...ordered, mode: 'encode', nvPreset: 'p4', allowEncode: true }, 202),
  )
  assert.equal(quick.job.plan.copyAudio, true)
  assert.match(quick.log, /"-c:a" "copy"/)
  if (devices[0]?.cuda) {
    assert.equal(quick.job.plan.cuda, true)
    assert.match(quick.log, /"-hwaccel" "cuda"/)
    assert.match(quick.log, /"-preset" "p4" "-rc" "vbr" "-cq" "16"/)
    assert.doesNotMatch(quick.log, /hwdownload|软件解码|兼容处理流程/)
  }
  const fastPath = path.join(dir, 'quick.mp4')
  await writeFile(fastPath, await call('jobs/' + quick.job.id + '/download'))
  const fastMedia = await probe(fastPath)
  assert.equal(fastMedia.a.sample_rate, '44100')
  assert.equal(Number(fastMedia.v.nb_frames), 75)
  const { job, log: gpuLog } = await finish(await call('jobs', { ...mixed, allowEncode: true }, 202))
  assert.equal(job.result.width, 360)
  assert.equal(job.result.height, 800)
  assert.equal(job.result.audio, 'aac')
  const mixedFile = path.join(dir, 'mixed.mp4')
  await writeFile(mixedFile, await call('jobs/' + job.id + '/download'))
  const blackBars = execFileSync(
    ffmpeg,
    [
      '-v',
      'error',
      '-ss',
      '0.5',
      '-i',
      mixedFile,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { windowsHide: true },
  )
  const redAt = (y) => blackBars[(360 * y + 180) * 3]
  assert.ok(redAt(200) < 12 && redAt(400) > 200 && redAt(600) < 12)
  if (devices[0]?.engine === 'NVENC' && devices[0].scale) {
    assert.match(gpuLog, /scale_cuda/)
    if (devices[0].cudaPad) assert.match(gpuLog, /pad_cuda/)
    assert.equal(job.acceleration, 'NVENC GPU 加速', gpuLog)
  }
  for (const format of ['mkv', 'mov', 'webm']) {
    const { job: j } = await finish(
      await call(
        'jobs',
        {
          ...mixed,
          format,
          chapters: true,
          engine: 'CPU',
          allowEncode: true,
          resolution: { width: 480, height: 270 },
        },
        202,
      ),
    )
    assert.equal(j.result.width, 480)
    assert.equal(j.result.codec, format === 'webm' ? 'vp9' : 'h264')
    assert.equal(j.result.audio, format === 'webm' ? 'opus' : 'aac')
  }
  const { groups } = await call('groups', { ids, mode: 'fixed', size: 2 })
  assert.deepEqual(
    groups.map((g) => g.ids),
    [ids.slice(0, 2), ids.slice(2)],
  )
  const batch = { groups, chapters: true }
  const before = (await call('jobs')).length
  const batchPlans = await call('batches/plan', batch)
  assert.deepEqual(batchPlans.map((b) => b.plan.copy), [true, false])
  assert.ok(batchPlans.every(({ plan }) => plan.estimate.seconds[0] > 0 && plan.estimate.bytes[0] > 0))
  await call('batches', batch, 409)
  await call('batches', { ...batch, groups: [groups[0], groups[0]] }, 400)
  await call(
    'batches',
    { ...batch, groups: [groups[0], { ...groups[1], name: '../oops' }], allowEncode: true },
    400,
  )
  assert.equal((await call('jobs')).length, before)
  const long = await call(
    'jobs',
    { ...ordered, allowEncode: true, format: 'webm', resolution: { width: 1920, height: 1080 } },
    202,
  )
  await call('jobs', ordered, 429)
  const pending = await call('batches', { ...batch, allowEncode: true }, 202)
  await call('batches', { ...batch, allowEncode: true }, 429)
  assert.deepEqual(
    pending.map((j) => j.status),
    ['queued', 'queued'],
  )
  await call('files/' + ids[3], undefined, 409, 'DELETE')
  cookie = undefined
  assert.deepEqual(await call('jobs'), [])
  await call('jobs/' + pending[0].id + '/cancel', {}, 404)
  cookie = owner
  const cancelled = await call('jobs/' + pending[1].id + '/cancel', {})
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.elapsed, 0)
  const retried = await call('jobs/' + cancelled.id + '/retry', {}, 202)
  assert.notEqual(retried.id, cancelled.id)
  await call('jobs/' + long.id, undefined, 409, 'DELETE')
  await pause(350)
  await call('jobs/' + long.id + '/cancel', {})
  await finish(long, 'cancelled')
  const firstGroup = await finish(pending[0])
  const nextGroup = await finish(retried)
  assert.ok(firstGroup.job.ended <= nextGroup.job.started)
  assert.equal(firstGroup.job.result.name, groups[0].name + '.mp4')
  assert.equal(nextGroup.job.result.width, 360)
  assert.equal((await call('jobs/' + nextGroup.job.id + '/download')).length, nextGroup.job.result.size)
  await pause(120)
  assert.equal(
    (await readdir(dir)).some((s) => s.startsWith('task-')),
    false,
  )
  for (const id of ids) await call('files/' + id, undefined, 204, 'DELETE')
  assert.ok(!(await readdir(cacheDir)).includes(port + '-' + ids[0] + '.jpg'))
  if (watermark) {
    const logo = path.join(dir, 'logo.mp4')
    await run(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x404040:s=320x180:r=20:d=3',
      '-f',
      'lavfi',
      '-i',
      'color=white:s=40x20:r=20:d=3,drawbox=5:4:10:12:black:fill,drawbox=22:2:15:9:black:fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=420:duration=3',
      '-filter_complex',
      "[0:v][1:v]overlay=x='if(lt(t,1),20+80*t,240)':y=60:enable='lt(t,1)+gte(t,2)',drawbox=10:120:32:18:white:fill[v]",
      '-map',
      '[v]',
      '-map',
      '2:a',
      '-c:a',
      'aac',
      '-c:v',
      'libx264',
      '-crf',
      '10',
      logo,
    ])
    const markId = (await call('files?name=logo.mp4', await readFile(logo), 201)).id
    const track = {
      mode: 'track',
      mask: 'box',
      x: 18 / 320,
      y: 58 / 180,
      w: 44 / 320,
      h: 24 / 180,
      sample: 0,
    }
    const fixed = { mode: 'fixed', mask: 'box', x: 8 / 320, y: 118 / 180, w: 36 / 320, h: 22 / 180 }
    const marked = { ids: [markId], watermarks: { [markId]: [track, fixed] }, chapters: true }
    assert.equal((await call('plan', { ...marked, mode: 'copy' })).blocked, true)
    await call('plan', { ...marked, watermarks: { [markId]: [{ ...track, x: 1 }] } }, 400)
    for (const params of [{ ink: 'unknown' }, { threshold: 4 }, { threshold: 60.5 }]) {
      await call('plan', { ...marked, watermarks: { [markId]: [{ ...track, mask: 'ai', ...params }] } }, 400)
    }
    await call('jobs', marked, 409)
    const route = 'files/' + markId + '/watermark-preview'
    cookie = undefined
    await call(route, { start: 0, regions: [track] }, 404)
    cookie = owner
    const comparison = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json', 'X-ClipJoin': '1' },
      body: JSON.stringify({ start: 0, regions: [track, fixed] }),
    })
    if (!comparison.ok) assert.fail(await comparison.text())
    assert.deepEqual(JSON.parse(comparison.headers.get('X-ClipJoin-Hits')), [
      { frames: 60, hits: 40 },
      { frames: 60, hits: 60 },
    ])
    const previewPath = path.join(dir, 'compare.mp4')
    await writeFile(previewPath, new Uint8Array(await comparison.arrayBuffer()))
    assert.equal((await probe(previewPath)).info.width, 640)
    const repaired = await finish(await call('jobs', { ...marked, allowEncode: true }, 202))
    assert.deepEqual(repaired.job.watermarkStats, [
      { frames: 60, hits: 40 },
      { frames: 60, hits: 60 },
    ])
    const markedOut = path.join(dir, 'marked.mp4')
    await writeFile(markedOut, await call('jobs/' + repaired.job.id + '/download'))
    const pixels = execFileSync(
      ffmpeg,
      ['-v', 'error', '-i', markedOut, '-an', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'],
      { windowsHide: true, maxBuffer: 8e6 },
    )
    assert.equal(pixels.length, 60 * 320 * 180)
    assert.ok(pixels.every((value) => Math.abs(value - 64) < 15))
    assert.equal((await probe(markedOut)).info.audio, 'aac')
    const linear = { ...track, mode: 'linear', tx: 98 / 320, ty: track.y, end: 1 }
    const cuts = {
      ...marked,
      engine: 'CPU',
      allowEncode: true,
      resolution: { width: 480, height: 360 },
      ranges: {
        [markId]: [
          { start: 0.25, end: 0.75 },
          { start: 2, end: 2.5 },
        ],
      },
      watermarks: { [markId]: [linear, { ...track, start: 2 }, fixed] },
    }
    const trimmed = await finish(await call('jobs', cuts, 202))
    assert.deepEqual(
      trimmed.job.watermarkStats.map((s) => s.hits),
      [10, 0, 10, 0, 10, 10],
    )
    assert.equal(trimmed.job.result.duration, 1)
    assert.equal(trimmed.job.result.width, 480)
    await writeFile(markedOut, await call('jobs/' + trimmed.job.id + '/download'))
    const resultMedia = await probe(markedOut, { chapters: true })
    assert.ok(Math.abs(resultMedia.a.duration - 1) < 0.05)
    assert.equal(resultMedia.chapters.length, 1)
    const cancellable = await call(
      'jobs',
      { ...marked, allowEncode: true, format: 'webm', resolution: { width: 1920, height: 1080 } },
      202,
    )
    await pause(300)
    await call('jobs/' + cancellable.id + '/cancel', {})
    await finish(cancellable, 'cancelled')
    assert.ok(!(await readdir(dir)).some((n) => n.includes(cancellable.id)))
    await call('files/' + markId, undefined, 204, 'DELETE')
  }
})

test('encoder failure, CPU recovery and failure log', async (t) => {
  const dir = await mkdtemp(path.join(root, '.test-fallback-'))
  const input = path.join(dir, 'clip.mp4')
  const original = encoders.NVENC
  t.after(async () => {
    encoders.NVENC = original
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x180:d=1', '-c:v', 'libx264', input])
  const clip = { path: input, ...(await probe(input)) }
  const clips = [clip, clip]
  encoders.NVENC = ['unavailable_encoder']
  const makeJob = () => ({
    state: { id: randomUUID(), plan: plan(clips, { mode: 'encode' }, [{ engine: 'NVENC', scale: false }]) },
    controller: new AbortController(),
    log: '',
    name: 'merged.mp4',
    path: path.join(dir, randomUUID() + '.mp4'),
  })
  const failed = makeJob()
  await execute(failed, [clip, { ...clip, path: path.join(dir, 'missing.media') }], dir)
  assert.equal(failed.state.status, 'failed')
  assert.match(failed.log, /missing\.media/)
  const retry = makeJob()
  await execute(retry, clips, dir)
  assert.equal(retry.state.status, 'done', retry.log)
  assert.match(retry.state.acceleration, /CPU 回退/)
})
