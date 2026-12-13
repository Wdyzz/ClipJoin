import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { ffmpeg, probe, run, root } from '../server/media.mjs'
import { loadFeatures, dropFeatures, RATE, HASH_FPS } from '../server/features.mjs'
import { detect } from '../server/intro-outro.mjs'

const INTRO = 30
const OUTRO = 20
const CONTENT = 300
const EDGE = 300

function random(seed) {
  let x = seed >>> 0
  return () => (x = (x * 1664525 + 1013904223) >>> 0) / 4294967296
}

function pattern(length, seed) {
  const next = random(seed)
  return Uint8Array.from({ length }, () => 20 + Math.floor(next() * 220))
}

function concat(...arrays) {
  const out = new Uint8Array(arrays.reduce((sum, array) => sum + array.length, 0))
  let at = 0
  for (const array of arrays) {
    out.set(array, at)
    at += array.length
  }
  return out
}

function frames(seconds, label) {
  const count = Math.round(seconds * HASH_FPS)
  const out = new Uint8Array(count * 8)
  for (let i = 0; i < count; i++) out.set(label, i * 8)
  return out
}

const INTRO_SOUND = pattern(INTRO * RATE, 101)
const OUTRO_SOUND = pattern(OUTRO * RATE, 202)
const INTRO_FRAMES = frames(INTRO, pattern(8, 303))
const OUTRO_FRAMES = frames(OUTRO, pattern(8, 404))

// Synthetic episode: optional cold open + shared intro + unique body + shared outro.
function episode(id, seed, { cold = 0, uniqueIntro = false } = {}) {
  const sound = uniqueIntro ? pattern(INTRO * RATE, seed * 31 + 7) : INTRO_SOUND
  const label = uniqueIntro ? pattern(8, seed * 37 + 9) : pattern(8, 303)
  const prefix = cold ? pattern(cold * RATE, seed * 41 + 3) : new Uint8Array(0)
  const prefixFrames = cold ? frames(cold, pattern(8, seed * 43 + 5)) : new Uint8Array(0)
  const envelope = concat(prefix, sound, pattern(CONTENT * RATE, seed), OUTRO_SOUND)
  const hashes = concat(
    prefixFrames,
    frames(INTRO, label),
    frames(CONTENT, pattern(8, seed + 91)),
    OUTRO_FRAMES,
  )
  const duration = envelope.length / RATE
  const edge = EDGE * HASH_FPS * 8
  return {
    id,
    name: id + '.mp4',
    duration,
    size: 30 * 1024 * 1024,
    features: {
      v: 1,
      duration,
      audio: true,
      envelope,
      hashFps: HASH_FPS,
      head: { start: 0, hashes: hashes.slice(0, edge) },
      tail: {
        start: Math.max(0, duration - EDGE),
        hashes: hashes.slice(Math.max(0, hashes.length - edge)),
      },
    },
  }
}

test('extracts envelope and edge hashes, then reuses the cache', { timeout: 120000 }, async () => {
  const dir = await mkdtemp(path.join(root, '.test-analyze-'))
  const file = path.join(dir, 'clip.mp4')
  try {
    await run(ffmpeg, [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x180:d=4:r=25',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      file,
    ])
    const media = await probe(file)
    const source = {
      id: 'feature-test',
      path: file,
      local: false,
      info: media.info,
      v: media.v,
      a: media.a,
    }
    const folder = path.join(dir, '.analysis')
    const first = await loadFeatures(source, folder)
    assert.equal(first.audio, true)
    assert.ok(Math.abs(first.envelope.length - Math.round(media.info.duration * RATE)) <= 2)
    assert.ok(first.envelope.some((v) => v > 0))
    assert.ok(first.head.hashes.length >= Math.round(media.info.duration * HASH_FPS) * 8 - 8)
    // Short clips cover everything, so both ends share one extraction.
    assert.equal(first.tail.hashes.length, first.head.hashes.length)
    assert.deepEqual((await readdir(folder)).filter((n) => n.endsWith('.json')), ['feature-test.json'])
    const second = await loadFeatures(source, folder)
    assert.deepEqual(second.envelope, first.envelope)
    assert.deepEqual(second.head.hashes, first.head.hashes)
    await dropFeatures(folder, 'feature-test')
    assert.deepEqual(await readdir(folder), [])
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('silent sources keep video features and an empty envelope', { timeout: 120000 }, async () => {
  const dir = await mkdtemp(path.join(root, '.test-analyze-'))
  const file = path.join(dir, 'silent.mp4')
  try {
    await run(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=160x90:d=2', file])
    const media = await probe(file)
    const source = {
      id: 'silent',
      path: file,
      local: false,
      info: media.info,
      v: media.v,
      a: media.a,
    }
    const features = await loadFeatures(source, path.join(dir, '.analysis'))
    assert.equal(features.audio, false)
    assert.equal(features.envelope.length, 0)
    assert.ok(features.head.hashes.length >= HASH_FPS * 8)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('detects a shared intro and outro within one second', () => {
  const clips = [1, 2, 3, 4, 5].map((seed) => episode('c' + seed, seed))
  const result = detect(clips)
  assert.deepEqual(result.warnings, [])
  const intro = result.suggestions.filter((s) => s.kind === 'intro')
  const outro = result.suggestions.filter((s) => s.kind === 'outro')
  // 默认保留第一集片头与最后一集片尾。
  assert.equal(intro.length, 4)
  assert.equal(outro.length, 4)
  for (const item of intro) {
    assert.ok(Math.abs(item.start) <= 0.11)
    assert.ok(Math.abs(item.end - INTRO) <= 1, item.end)
    assert.ok(item.confidence >= 0.8)
    assert.equal(item.verified, true)
  }
  for (const item of outro) {
    assert.ok(Math.abs(item.end - 350) <= 0.11)
    assert.ok(Math.abs(item.start - 330) <= 1, item.start)
    assert.ok(item.confidence >= 0.8)
  }
  assert.equal(result.summary.introCount, 4)
  assert.equal(result.summary.outroCount, 4)
  assert.ok(Math.abs(result.summary.savedSeconds - 200) <= 4)
  assert.ok(result.summary.estimatedBytes > 0)
})

test('a cold open stays outside the suggested intro', () => {
  const clips = [1, 2, 3, 4, 5].map((seed) => episode('c' + seed, seed))
  clips[2] = episode('c3', 3, { cold: 15 })
  const result = detect(clips)
  const cold = result.suggestions.find((s) => s.clipId === 'c3' && s.kind === 'intro')
  assert.ok(cold, JSON.stringify(result.suggestions))
  assert.ok(Math.abs(cold.start - 15) <= 1, cold.start)
  assert.ok(Math.abs(cold.end - 45) <= 1, cold.end)
  assert.ok(cold.confidence >= 0.8)
  for (const item of result.suggestions.filter((s) => s.kind === 'intro' && s.clipId !== 'c3')) {
    assert.ok(Math.abs(item.start) <= 0.11)
    assert.ok(Math.abs(item.end - INTRO) <= 1)
  }
})

test('an episode with a different intro is not suggested', () => {
  const clips = [1, 2, 3, 4, 5].map((seed) => episode('c' + seed, seed))
  clips[3] = episode('c4', 4, { uniqueIntro: true })
  const result = detect(clips)
  assert.equal(
    result.suggestions.filter((s) => s.clipId === 'c4' && s.kind === 'intro').length,
    0,
  )
  assert.equal(result.suggestions.filter((s) => s.kind === 'intro').length, 3)
})

test('falls back to picture checks when no audio is usable', () => {
  const clips = [1, 2, 3, 4, 5].map((seed) => {
    const item = episode('c' + seed, seed)
    item.features.audio = false
    item.features.envelope = new Uint8Array(0)
    return item
  })
  const result = detect(clips)
  assert.ok(result.warnings.some((w) => w.includes('画面')))
  assert.ok(result.suggestions.length > 0)
  for (const item of result.suggestions) assert.ok(item.confidence <= 0.72)
})

test('supports two episodes and validates options', () => {
  const pair = detect([episode('a', 1), episode('b', 2)])
  const intro = pair.suggestions.filter((item) => item.kind === 'intro')
  assert.deepEqual(
    intro.map((item) => item.clipId),
    ['b'],
  )
  assert.ok(Math.abs(intro[0].end - INTRO) <= 1)
  const single = detect([episode('a', 1)])
  assert.equal(single.suggestions.length, 0)
  assert.ok(single.warnings[0].includes('样本不足'))
  assert.throws(() => detect([episode('a', 1), episode('b', 2), episode('c', 3)], { minLength: 1 }))
  assert.throws(() =>
    detect([episode('a', 1), episode('b', 2), episode('c', 3)], { threshold: 1.5 }),
  )
})

test('caps edges instead of removing the whole episode', () => {
  const sound = pattern(60 * RATE, 7)
  const hashes = frames(60, pattern(8, 5))
  const clips = [1, 2, 3].map((seed) => ({
    id: 'f' + seed,
    name: 'f' + seed + '.mp4',
    duration: 60,
    size: 1000,
    features: {
      v: 1,
      duration: 60,
      audio: true,
      envelope: sound,
      hashFps: HASH_FPS,
      head: { start: 0, hashes },
      tail: { start: 0, hashes },
    },
  }))
  const result = detect(clips, { minLength: 2 })
  for (const item of result.suggestions) assert.ok(item.end - item.start <= 21.1, item.end)
  const removed = new Map()
  for (const item of result.suggestions)
    removed.set(item.clipId, (removed.get(item.clipId) || 0) + item.end - item.start)
  for (const value of removed.values()) assert.ok(60 - value >= 2)
})

// 用户反馈的典型误判：多集共用相似的背景音乐，但正片画面完全不同。
test('similar background audio cannot extend an edge into the plot', () => {
  const BODY = 180
  const sound = pattern(BODY * RATE, 777)
  const clips = [1, 2, 3, 4].map((seed) => {
    const envelope = concat(INTRO_SOUND, sound, OUTRO_SOUND)
    const hashes = concat(
      INTRO_FRAMES,
      frames(BODY, pattern(8, seed + 501)),
      OUTRO_FRAMES,
    )
    const duration = envelope.length / RATE
    return {
      id: 'g' + seed,
      name: 'g' + seed + '.mp4',
      duration,
      size: 30 * 1024 * 1024,
      features: {
        v: 1,
        duration,
        audio: true,
        envelope,
        hashFps: HASH_FPS,
        head: { start: 0, hashes },
        tail: { start: 0, hashes },
      },
    }
  })
  const result = detect(clips)
  const intro = result.suggestions.filter((item) => item.kind === 'intro')
  const outro = result.suggestions.filter((item) => item.kind === 'outro')
  assert.equal(intro.length, 3)
  assert.equal(outro.length, 3)
  for (const item of intro) assert.ok(Math.abs(item.end - INTRO) <= 1, item.end)
  for (const item of outro) assert.ok(Math.abs(item.start - (INTRO + BODY)) <= 1, item.start)
})

test('audio stage tolerates clips with different cached video ranges', () => {
  const envelope = new Uint8Array(RATE * 60).fill(120)
  const hashes = new Uint8Array(HASH_FPS * 20 * 8).fill(90)
  const head = (filled) => ({
    start: 0,
    seconds: 20,
    hashes: filled ? hashes : new Uint8Array(0),
  })
  const features = (filled) => ({
    duration: 60,
    audio: true,
    edge: 180,
    envelope,
    head: head(filled),
    tail: { ...head(filled), start: 40 },
  })
  const clip = (id, filled) => ({
    id,
    name: id + '.mp4',
    duration: 60,
    size: 1,
    features: features(filled),
  })
  // 一集已预热出画面范围、另一集还没有，音轨阶段不能因此崩溃。
  const result = detect([clip('a', true), clip('b', false)], {
    edge: 60,
    minLength: 10,
    threshold: 0.9,
  })
  assert.ok(result)
  assert.equal(result.clips.length, 2)
})

test('analyze API runs a task and exposes its result', { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(root, '.test-analyze-api-'))
  const port = String(32000 + Math.floor(Math.random() * 8000))
  const server = spawn(process.execPath, ['server/index.mjs'], {
    windowsHide: true,
    env: {
      ...process.env,
      PORT: port,
      HOST: '127.0.0.1',
      DATA_DIR: dir,
      CACHE_DIR: path.join(dir, 'cache'),
      ANALYZE_JOBS: '1',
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
    const binary = Buffer.isBuffer(body)
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, {
      method,
      headers: {
        'X-ClipJoin': '1',
        ...(cookie ? { cookie } : {}),
        ...(body
          ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }
          : {}),
      },
      body: binary ? body : body ? JSON.stringify(body) : undefined,
    })
    cookie ||= response.headers.get('set-cookie')?.split(';')[0]
    if (response.status !== code)
      assert.fail(route + ' ' + response.status + ' ' + (await response.text()))
    return response.status === 204 ? null : response.json()
  }
  const config = await call('config')
  assert.equal(config.limits.segments, 128)
  assert.equal(config.smartCut, true)
  const file = path.join(dir, 'ep.mp4')
  await run(ffmpeg, [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=160x90:d=2:r=25',
    '-f',
    'lavfi',
    '-i',
    'sine=duration=2',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-shortest',
    file,
  ])
  const buffer = await readFile(file)
  const ids = []
  for (let i = 0; i < 3; i++)
    ids.push((await call('files?name=ep' + i + '.mp4', buffer, 201, 'POST')).id)
  await call('analyze', { ids: ids.slice(0, 1) }, 400)
  assert.equal((await call('prefs')).warm, true)
  assert.equal((await call('prefs', { warm: false })).warm, false)
  assert.equal((await call('prefs', { warm: true })).warm, true)
  const task = await call('analyze', { ids, options: { minLength: 2 } }, 202)
  assert.equal(task.total, 3)
  let state = task
  for (let i = 0; i < 300 && ['queued', 'running'].includes(state.status); i++) {
    await pause(100)
    state = await call('analyze/' + task.id)
  }
  assert.equal(state.status, 'done', state.error)
  const result = await call('analyze/' + task.id + '/result')
  assert.equal(result.clips.length, 3)
  assert.ok(Array.isArray(result.suggestions))
  assert.ok(Array.isArray(result.warnings))
  assert.equal(typeof result.summary.savedSeconds, 'number')
})
