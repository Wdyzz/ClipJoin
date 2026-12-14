import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { cacheLocation } from '../desktop/cache-location.cjs'
import { root } from '../server/media.mjs'

async function fixture(t) {
  const base = await mkdtemp(path.join(root, '.test-cache-location-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const home = path.join(base, 'user')
  const folder = path.join(base, '视频 缓存')
  await mkdir(home)
  await mkdir(folder)
  return { home, folder, custom: path.join(folder, 'ClipJoinCache'), fallback: path.join(home, 'cache') }
}
test('desktop cache changes only after restart, is reversible and preserves old files', async (t) => {
  const { home, folder, custom, fallback } = await fixture(t)
  const first = await cacheLocation(home)
  assert.equal(first.current, fallback)
  const next = await first.choose(folder)
  assert.equal(next.current, fallback)
  assert.equal(next.next, custom)
  assert.ok(next.nextFree > 0)
  assert.deepEqual(await readdir(custom), ['.clipjoin-cache'])
  assert.equal((await first.undo()).next, fallback)
  await first.choose(custom)
  const active = await cacheLocation(home)
  assert.equal(active.current, custom)
  await writeFile(path.join(custom, 'old.media'), 'previous')
  await assert.rejects(active.choose(path.join(custom, 'old.media')))
  await active.reset()
  assert.equal((await cacheLocation(home)).current, fallback)
  assert.equal(await readFile(path.join(custom, 'old.media'), 'utf8'), 'previous')
})
test('foreign directories are never adopted and failed changes preserve settings', async (t) => {
  const { home, folder, custom, fallback } = await fixture(t)
  const cache = await cacheLocation(home)
  await mkdir(custom)
  await writeFile(path.join(custom, 'source.mp4'), 'safe')
  await assert.rejects(cache.choose(folder), /已有其他文件/)
  await assert.rejects(cache.choose('relative'))
  await assert.rejects((await cacheLocation(home, folder)).choose(folder), /安装目录/)
  assert.equal((await cacheLocation(home)).current, fallback)
  assert.deepEqual(await readdir(custom), ['source.mp4'])
})
test('unavailable volume is reported and the preference survives recovery', async (t) => {
  const { home, folder, custom, fallback } = await fixture(t)
  await (await cacheLocation(home)).choose(folder)
  const pref = path.join(home, 'cache-location.json')
  const saved = await readFile(pref, 'utf8')
  await writeFile(pref, JSON.stringify({ root: path.join(folder, 'offline', 'ClipJoinCache') }))
  const missing = await cacheLocation(home)
  assert.equal(missing.current, fallback)
  assert.match(missing.warning, /无法使用/)
  assert.match(await readFile(pref, 'utf8'), /offline/)
  await writeFile(pref, saved)
  assert.equal((await cacheLocation(home)).current, custom)
})
