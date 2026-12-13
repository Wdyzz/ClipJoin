import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { detect, ffmpeg, ffprobe, probe, root, run } from '../server/media.mjs'
import { plan } from '../server/plan.mjs'
import { execute } from '../server/jobs.mjs'
import {chapterList} from '../server/chapters.mjs'

async function setup(t) {
  const dir = await mkdtemp(path.join(root, '.test-streams-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const clip = async (args) => {
    const file = path.join(dir, randomUUID() + '.mp4')
    await run(ffmpeg, ['-v', 'error', ...args, file])
    return { path: file, ...(await probe(file)) }
  }
  const merge = async (files, options = {}, devices = [], cancel = false) => {
    const controller = new AbortController()
    const state = { id: randomUUID(), plan: plan(files, options, devices) }
    if(options.chapters) state.chapters=chapterList(files.map((f,i)=>({id:String(i), info:{...f.info,name:'第'+(i+1)+'段#;=旅行.mp4'}})))
    const job = { state, controller, path: path.join(dir, state.id + '.mp4'), log: '' }
    const promise = execute(job, files, dir)
    if (cancel) setTimeout(() => controller.abort(), 50)
    await promise
    assert.equal(state.status, cancel ? 'cancelled' : 'done', job.log)
    assert.ok(!(await readdir(dir)).includes('task-' + state.id))
    return job
  }
  return { clip, merge }
}

async function packets(file) {
  return JSON.parse(
    await run(ffprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_packets',
      '-show_data_hash',
      'sha256',
      '-show_entries',
      'packet=data_hash',
      '-of',
      'json',
      file,
    ]),
  ).packets.map((packet) => packet.data_hash)
}

test('audio-only conversion and direct AVC mux preserve the ordered video packets', async (t) => {
  const { clip, merge } = await setup(t)
  const red = await clip(['-f', 'lavfi', '-i', 'color=red:s=320x180:d=1', '-c:v', 'libx264'])
  const blue = await clip(['-f', 'lavfi', '-i', 'color=blue:s=320x180:d=1', '-c:v', 'libx264'])
  const voiced = await clip([
    '-i',
    blue.path,
    '-f',
    'lavfi',
    '-i',
    'sine=duration=1',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
  ])
  const r = await packets(red.path),
    b = await packets(blue.path)
  const direct = await merge([blue, red], { mode: 'copy',chapters:true })
  assert.match(direct.log, /"-auto_convert" "0"/)
  assert.deepEqual(await packets(direct.path), b.concat(r))
  const files = [red, voiced, blue]
  assert.equal(plan(files, { mode: 'copy' }, []).blocked, true)
  assert.equal(plan(files, { mode: 'encode' }, []).copyVideo, false)
  const mixed = await merge(files,{chapters:true})
  assert.ok(mixed.state.plan.copyVideo)
  assert.equal(mixed.state.result.audio, 'aac')
  assert.match(mixed.log, /"-c:v" "copy"/)
  assert.deepEqual(await packets(mixed.path), r.concat(b, b))
  const out = await probe(mixed.path)
  assert.ok(Math.abs(out.a.duration - 3) < 0.03)
  const reversed = await merge([voiced, red])
  assert.deepEqual(await packets(reversed.path), b.concat(r))
})

test('NVENC P6 uses the ordered part list and stops both workers on cancellation', async (t) => {
  const devices = await detect()
  if (!devices.some((d) => d.engine === 'NVENC' && d.cuda)) return t.skip('NVENC/CUDA unavailable')
  const { clip, merge } = await setup(t)
  const files = []
  for (const [color, d] of [
    ['blue', 4],
    ['red', 8],
    ['green', 5],
    ['white', 3],
  ]) {
    files.push(
      await clip([
        '-f',
        'lavfi',
        '-i',
        'color=' + color + ':s=640x360:d=' + d,
        '-f',
        'lavfi',
        '-i',
        'sine=duration=' + d,
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
      ]),
    )
  }
  const opts = { engine: 'NVENC', mode: 'encode', chapters:true }
  const job = await merge(files, opts, devices)
  assert.ok(job.state.plan.parallel)
  assert.match(job.log, /"-preset" "p6" "-rc" "vbr" "-cq" "16"/)
  assert.match(job.log, /"-i" "parts-list.txt"/)
  assert.match(job.log, /拼接点校验通过/)
  assert.doesNotMatch(job.log, /单进程|scale_cuda/)
  assert.equal(Number((await probe(job.path)).v.nb_frames), 500)
  for (const [second, channel] of [
    [2, 2],
    [8, 0],
    [14, 1],
    [18, 0],
  ]) {
    const pixel = [
      ...execFileSync(
        ffmpeg,
        [
          '-v',
          'error',
          '-ss',
          String(second),
          '-i',
          job.path,
          '-frames:v',
          '1',
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { windowsHide: true },
      ),
    ]
    if (second === 18) assert.ok(pixel.every((c) => c > 240))
    else assert.equal(pixel.indexOf(Math.max(...pixel)), channel)
  }
  const cancelled = await merge(files, opts, devices, true)
  assert.doesNotMatch(cancelled.log, /切回单进程/)
})

test('mixed sizes can reuse AVC packets while splitting the long P6 encode', async (t) => {
  const devices = await detect()
  if (!devices.some((d) => d.engine === 'NVENC' && d.cuda)) return t.skip('NVENC/CUDA unavailable')
  const { clip, merge } = await setup(t)
  const large = await clip([
    '-f',
    'lavfi',
    '-i',
    'color=red:s=640x360:r=30:d=5',
    '-c:v',
    'h264_nvenc',
    '-preset',
    'p6',
    '-rc',
    'vbr',
    '-cq',
    '16',
    '-b:v',
    '0',
  ])
  const small = await clip([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x180:r=30:d=32',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '60',
  ])
  const job = await merge([large, small], { engine: 'NVENC' }, devices)
  assert.equal(job.state.plan.partial, true)
  assert.match(job.log, /按关键帧分段/)
  assert.match(job.log, /1 段原画直出/)
  assert.doesNotMatch(job.log, /单进程/)
  const hashes = await packets(job.path)
  assert.equal(hashes.length, 1110)
  assert.deepEqual(hashes.slice(0, 150), await packets(large.path))
})
