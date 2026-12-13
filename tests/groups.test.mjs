import test from 'node:test'
import assert from 'node:assert/strict'
import { groupClips, series } from '../server/groups.mjs'
import { capacity, MiB } from '../server/capacity.mjs'

test('series names preserve the season and ignore quality tags',()=>{
  assert.equal(series('Movie1.mp4'),'Movie')
  assert.equal(series('Show.S02E11.1080p.mkv'),'Show.S02')
  assert.equal(series('春日 第十一集【4K】.mp4'),'春日')
  assert.equal(series('花絮 1080p.mp4'),undefined)
})
test('smart groups respect current order, series, folders and unmatched files', () => {
  const clips = [
    '电影B 下集',
    '旅行 S01E02',
    '电影B 上集',
    '课程 第10集',
    '课程 第2集',
    '旅行 S01E01',
    '花絮',
    'demo-Part01',
    'demo-Part02',
  ].map((name, i) => ({ id: String(i), name: name + '.mp4' }))
  const out = groupClips(clips)
  assert.deepEqual(
    out.groups.map((g) => g.ids),
    [
      ['0', '2'],
      ['1', '5'],
      ['3', '4'],
      ['7', '8'],
    ],
  )
  assert.deepEqual(out.skipped, ['6'])
  const nested = clips
    .slice(0, 4)
    .map((c, i) => ({ ...c, folder: i < 2 ? '甲/课程' : '乙/课程', name: (i % 2) + '.mp4' }))
  for (const mode of ['smart', 'folder'])
    assert.deepEqual(groupClips(nested, mode).groups, [
      { name: '课程', ids: ['0', '1'] },
      { name: '课程_2', ids: ['2', '3'] },
    ])
  assert.throws(() => groupClips(clips, 'fixed', 1))
})
test('queued jobs reserve future writes, cancellation frees the reservation', () => {
  const job = { state: { status: 'queued' }, budget: 30 * MiB }
  const room = () =>
    capacity({ bsize: MiB, bavail: 3000, blocks: 5000 }, [], [job], 'a', { storage: 100 * MiB }).headroom
  assert.equal(room(), 70 * MiB)
  job.state.status = 'cancelled'
  assert.equal(room(), 100 * MiB)
})
