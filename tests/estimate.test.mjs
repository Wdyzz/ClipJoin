import test from 'node:test'
import assert from 'node:assert/strict'
import { estimate } from '../server/estimate.mjs'
import { plan } from '../server/plan.mjs'
import { segments } from '../server/timeline.mjs'

const audio = { codec_name: 'aac', bit_rate: '128000', index: 1 }
const file = {
  id: 'a',
  info: { size: 600000000, duration: 600, width: 1920, height: 1080, fps: 30 },
  v: { codec_name: 'h264', index: 0 },
  layout: 'video:h264,audio:aac',
  a: audio,
  audios: [audio],
}
const files = [file, { ...file, id: 'b' }]
const direct = plan(files, {}, [])
const cpu = plan(files, { mode: 'encode' }, [])

test('copy uses original bytes and accounts for unselected tracks', () => {
  const full = estimate(files, direct)
  assert.deepEqual(full.bytes, [1200000000, 1200000000])
  const extra = { ...audio, bit_rate: '512000', index: 2 }
  const multi = { ...file, layout: file.layout + ',audio:aac', audios: [audio, extra] }
  const smaller = estimate([multi], direct).bytes[0]
  const larger = estimate([{ ...multi, a: extra }], direct).bytes[0]
  assert.ok(smaller > 0 && smaller < larger && larger < file.info.size)
  const audioOnly = estimate(files, { ...direct, copy: false, copyVideo: true })
  assert.ok(audioOnly.bytes[0] > full.bytes[0] && audioOnly.seconds[0] > full.seconds[0])
})

test('disjoint cuts scale encoded size by kept time even without stream bitrate', () => {
  const clips = segments(
    [file],
    {
      a: [
        { start: 0, end: 100 },
        { start: 300, end: 500 },
      ],
    },
    3,
  )
  const half = estimate(clips, plan(clips, {}, []))
  const whole = estimate([file], plan([file], { mode: 'encode' }, []))
  assert.ok(Math.abs(half.bytes[0] * 2 - whole.bytes[0]) <= 1)
  assert.ok(half.seconds[1] < whole.seconds[1])
})

test('resolution, NVENC preset, partial copy and AI affect estimates', () => {
  const gpuP6 = plan(files, { mode: 'encode', nvPreset: 'p6' }, [{ engine: 'NVENC' }])
  const normal = estimate(files, gpuP6)
  const fast = estimate(files, { ...gpuP6, nvPreset: 'p2' })
  assert.ok(fast.seconds[0] < normal.seconds[0] && fast.bytes[1] > normal.bytes[1])
  const large = estimate(files, { ...gpuP6, width: 3840, height: 2160 })
  assert.ok(large.seconds[0] > normal.seconds[0] && large.bytes[0] > normal.bytes[0])
  const avc = {
    ...file,
    v: { ...file.v, codec_tag_string: 'avc1', is_avc: 'true', nal_length_size: 4, extradata_hash: 'x' },
  }
  const partial = estimate([avc, files[1]], { ...gpuP6, partial: true })
  // estimate.mjs partial 上界加 fallback（最坏情况全重编码），下界不变
  assert.ok(partial.seconds[0] <= normal.seconds[0] && partial.seconds[1] > normal.seconds[1])
  const repair = estimate([{ ...file, marks: [{ mask: 'ai' }] }, files[1]], { ...gpuP6, watermark: true })
  assert.ok(repair.seconds[1] > normal.seconds[1])
})

test('repair time excludes discarded frames and overlapping windows count once', () => {
  const [clip] = segments([file], { a: [{ start: 20, end: 120 }] }, 1)
  const predict = (marks) => estimate([{ ...clip, marks }], { ...cpu, watermark: true }).seconds[1]
  const mark = (start, end) => ({ start, end, mask: 'ai' })
  assert.equal(predict([mark(0, 10)]), predict([]))
  assert.equal(predict([mark(10, 50), mark(45, 90)]), predict([mark(20, 90)]))
  assert.ok(predict([mark(0, 150)]) > predict([mark(30, 50)]))
})

test('only successful comparable jobs belonging to this session calibrate speed', () => {
  const state = {
    status: 'done',
    result: { size: 123 },
    plan: cpu,
    acceleration: cpu.acceleration,
    started: 2000,
    ended: 62000,
  }
  const job = { owner: 'me', state }
  const history = [
    job,
    { ...job, owner: 'other' },
    { ...job, state: { ...state, status: 'failed' } },
    { ...job, state: { ...state, acceleration: 'fallback' } },
    { ...job, destination: 'extra save' },
  ]
  const predicted = estimate(files, cpu, history, 'me')
  assert.equal(predicted.samples, 1)
  assert.ok(predicted.seconds[0] < 60 && predicted.seconds[1] > 60)
  assert.equal(estimate(files, direct, history, 'me').samples, 0)
  assert.equal(estimate(files, cpu, history, 'unknown').samples, 0)
})
