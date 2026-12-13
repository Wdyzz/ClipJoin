import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { ffmpeg, root, run, probe } from '../server/media.mjs'
import { localInputs, saveResult, validateSource } from '../server/desktop.mjs'

async function setup(t) {
  const dir = await mkdtemp(path.join(root, '.test-native-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const input = path.join(dir, "测试' 视频")
  const output = path.join(dir, '成品')
  const cache = path.join(dir, 'cache')
  await mkdir(path.join(input, 'nested'), { recursive: true })
  await mkdir(output)
  await mkdir(cache)
  return { dir, input, output, cache }
}

test('local selections skip non-video files, reject changes and never overwrite saved files', async (t) => {
  const { input, output, cache } = await setup(t)
  const clip = path.join(input, 'nested', '1.mp4')
  await writeFile(clip, 'original')
  await writeFile(path.join(input, 'skip.txt'), 'skip')
  const signal = new AbortController().signal
  const local = await localInputs([input], 'folder', [cache], 2, signal)
  assert.equal(local.length, 1)
  await validateSource(local[0])
  await writeFile(clip, 'modified file')
  await assert.rejects(validateSource(local[0]), /已移动或修改/)
  await assert.rejects(localInputs([cache], 'folder', [cache], 2, signal), /缓存目录/)
  const source = path.join(cache, 'job.mp4')
  await writeFile(source, 'merged')
  const results = await Promise.all([
    saveResult(source, output, 'test.mp4', signal),
    saveResult(source, output, 'test.mp4', signal),
  ])
  assert.notEqual(results[0].savedPath, results[1].savedPath)
  await rm(source)
  for (const { savedPath } of results) assert.equal(await readFile(savedPath, 'utf8'), 'merged')
})

// Mock only the return value of the OS dialog. No HTTP route accepts a caller-supplied path.
test(
  'desktop API: read original files, merge, save and clear only owned cache',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const { dir, input, output, cache } = await setup(t)
    const originals = [path.join(input, '10.mp4'), path.join(input, 'nested', '2.mp4')]
    for (const [i, file] of originals.entries())
      await run(ffmpeg, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=' + ['red', 'blue'][i] + ':s=320x180:d=1',
        '-c:v',
        'libx264',
        file,
      ])
    const before = await Promise.all(originals.map((f) => readFile(f)))
    await writeFile(path.join(output, 'test.mp4'), 'keep')
    const mock = path.join(dir, 'picker.mjs')
    await writeFile(
      mock,
      `
    import cp from 'node:child_process'
    import {syncBuiltinESMExports} from 'node:module'
    const execute=cp.execFile
    cp.execFile=(bin,args,opts,done)=>{
      if(bin!=='powershell.exe') return execute(bin,args,opts,done)
      const script=Buffer.from(args.at(-1),'base64').toString('utf16le')
      const selected=script.includes('成品保存')?[process.env.TEST_OUTPUT]:
        script.includes('OpenFileDialog')?JSON.parse(process.env.TEST_FILES):[process.env.TEST_INPUT]
      done(null,{stdout:JSON.stringify(selected)})
    }
    syncBuiltinESMExports()
  `,
    )
    const port = String(43800 + Math.floor(Math.random() * 3000))
    const origin = 'http://127.0.0.1:' + port
    const server = spawn(
      process.execPath,
      ['--import', './' + path.relative(root, mock).replaceAll('\\', '/'), 'server/index.mjs'],
      {
        windowsHide: true,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: port,
          CLIPJOIN_NATIVE: '1',
          CACHE_DIR: cache,
          DATA_DIR: path.join(cache, 'runtime'),
          TEST_FILES: JSON.stringify(originals),
          TEST_INPUT: input,
          TEST_OUTPUT: output,
        },
      },
    )
    try {
      server.stderr.on('data', (d) => console.error(String(d)))
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('server timeout')), 20000)
        server.stdout.on('data', (d) => {
          if (String(d).includes('ClipJoin http')) {
            clearTimeout(timer)
            resolve()
          }
        })
        server.once('exit', () => {
          clearTimeout(timer)
          reject(Error('server exited'))
        })
      })
      let cookie = ''
      async function api(route, body, code = 200, session = cookie) {
        const upload = Buffer.isBuffer(body)
        const response = await fetch(origin + '/api/' + route, {
          method: body ? 'POST' : 'GET',
          headers: {
            cookie: session,
            origin,
            'X-ClipJoin': '1',
            'Content-Type': upload ? 'application/octet-stream' : 'application/json',
          },
          body: upload ? body : JSON.stringify(body),
        })
        cookie ||= response.headers.get('set-cookie')?.split(';')[0]
        if (response.status !== code)
          assert.fail(route + ' ' + response.status + ' ' + (await response.text()))
        return route.endsWith('/thumb') ? response.arrayBuffer() : response.json()
      }
      assert.equal((await api('config')).desktop, true)
      const { clips } = await api('local/import', { kind: 'folder' })
      assert.equal(clips.length, 2)
      assert.ok(clips.every((c) => c.local))
      assert.deepEqual(clips.map(c=>c.folder).sort(),[path.basename(input),path.basename(input)+'/nested'])
      const { limits } = await api('config')
      assert.equal(limits.used, 0)
      assert.equal(limits.slots, limits.count - 2)
      await api('files/' + clips[0].id + '/thumb')
      const names = await readdir(cache, { recursive: true })
      assert.ok(!names.some((n) => n.endsWith('.media')))
      const ids = clips.map((c) => c.id)
      const { token } = await api('local/output', {})
      await api('jobs', { ids, outputToken: 'expired' }, 409)
      const job = await api('jobs', { ids, name: 'test', outputToken: token }, 202)
      let status = job
      for (let i = 0; i < 100 && status.status === 'running'; i++) {
        await pause(100)
        status = await api('jobs/' + job.id)
      }
      assert.equal(status.status, 'done', JSON.stringify(await api('jobs/' + job.id + '/log')))
      assert.equal(status.savedPath, path.join(output, 'test (1).mp4'))
      assert.equal(await readFile(path.join(output, 'test.mp4'), 'utf8'), 'keep')
      await api('files?name=3.mp4', before[0], 201)
      const { items } = await api('cache')
      assert.deepEqual(items.map((i) => i.kind).sort(), ['previews', 'results', 'uploads'])
      assert.equal((await api('cache/clear', { items }, 200, '')).removed.length, 0)
      assert.equal((await api('cache/clear', { items })).removed.length, 3)
      assert.equal((await api('session')).clips.length, 2)
      assert.equal((await probe(status.savedPath)).info.duration, 2)
      assert.deepEqual(await Promise.all(originals.map((f) => readFile(f))), before)
      const again = await api('local/import', { kind: 'files' })
      assert.equal(again.clips.length, 2)
      for (const id of ids) {
        const res = await fetch(origin + '/api/files/' + id, {
          method: 'DELETE',
          headers: { cookie, origin, 'X-ClipJoin': '1' },
        })
        assert.equal(res.status, 204)
      }
      assert.deepEqual(await Promise.all(originals.map((f) => readFile(f))), before)
    } finally {
      if (server.exitCode === null)
        await new Promise((resolve) => {
          server.once('exit', resolve)
          server.kill()
        })
    }
  },
)
