import test from 'node:test'
import assert from 'node:assert/strict'
import { capacity, diskSpace, MiB, outputBudget } from '../server/capacity.mjs'

const GB = 1024 * MiB
function disk(free, size = 200) {
  return { bsize: 4096, blocks: (size * GB) / 4096, bavail: (free * GB) / 4096 }
}

test('capacity adjusts to the working volume and keeps a bounded free-space reserve', () => {
  const initial = capacity(disk(100), [], [], 'a')
  assert.equal(initial.reserve, 10 * GB)
  assert.equal(initial.total, 30 * GB)
  assert.equal(initial.file, 24 * GB)
  assert.equal(capacity(disk(40), [], [], 'a').total, 10 * GB)
  assert.equal(capacity(disk(9), [], [], 'a').remaining, 0)
  assert.equal(capacity(disk(10), [], [], 'a').file, 0)
  assert.equal(diskSpace(disk(2, 8)).reserve, GB)
  assert.equal(diskSpace(disk(600, 1000)).reserve, 20 * GB)
  assert.ok(capacity(disk(600, 1000), [], [], 'a').file > 64 * GB)
})

test('completed uploads keep their original total and release capacity when removed', () => {
  const file = { owner: 'a', size: 8 * GB, info: {}, refs: 0 }
  const result = capacity(disk(92), [file], [], 'a')
  assert.equal(result.used, 8 * GB)
  assert.equal(result.remaining, 22 * GB)
  assert.equal(result.total, 30 * GB)
  assert.equal(result.file, 22 * GB)
  assert.equal(capacity(disk(92), [file], [], 'b').total, 22 * GB)
  assert.equal(capacity(disk(100), [], [], 'a').remaining, 30 * GB)
})

test('simultaneous transfers and merges reserve only bytes still to be written', () => {
  const pending = { owner: 'b', size: 8 * GB, writer: { bytesWritten: 3 * GB } }
  const job = { state: { status: 'running' }, written: 4 * GB, budget: 12 * GB }
  const result = capacity(disk(93), [pending], [job], 'a')
  assert.equal(result.headroom, 70 * GB)
  assert.equal(result.remaining, 18 * GB)
  assert.equal(
    capacity(disk(80), [{ ...pending, info: {} }], [{ ...job, written: 12 * GB }], 'a').remaining,
    18 * GB,
  )
  assert.equal(outputBudget(1000, true), 1020)
  assert.equal(outputBudget(1000, false), 2000)
})

test('optional operator ceilings only lower the automatic limits', () => {
  const caps = { storage: 60 * GB, total: 16 * GB, file: 4 * GB }
  const job = { state: { status: 'done', result: { size: 30 * GB } } }
  assert.equal(capacity(disk(100), [], [], 'a', caps).file, 4 * GB)
  assert.equal(capacity(disk(100), [], [], 'a', caps).total, 16 * GB)
  assert.equal(capacity(disk(70), [], [job], 'a', caps).total, 10 * GB)
  assert.equal(capacity(disk(10), [], [], 'a', caps).total, 0)
})
