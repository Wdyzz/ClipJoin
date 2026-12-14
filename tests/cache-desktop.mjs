import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, mkdtemp, readdir, stat, copyFile } from 'node:fs/promises'
import { root, run, ffmpeg } from '../server/media.mjs'

const dir = await mkdtemp(path.join(root, '.test-v201-'))
const parent = path.join(dir, '视频磁盘')
const custom = path.join(parent, 'ClipJoinCache')
const profile = path.join(dir, 'profile')
const original = path.join(dir, 'source.mp4')
await mkdir(parent)
await run(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=red:s=320x180:r=25:d=2',
  '-c:v',
  'libx264',
  original,
])
const copy = path.join(dir, 'second.mp4')
await copyFile(original, copy)
const inputSize = (await stat(original)).size
const launch = async (test) => {
  const app = await _electron.launch({
    executablePath: path.join(root, 'release', 'win-unpacked', 'ClipJoin.exe'),
    args: ['--user-data-dir=' + profile],
    timeout: 25000,
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    await page.locator('.version').waitFor()
    const open = async () => {
      await page.getByRole('button', { name: '缓存管理' }).click()
      await page.locator('.cache-location').waitFor()
    }
    console.log('profile',dir,await inspect(page))
    await test(app, page, open)
  } catch(err) {
    console.error('failed:',err)
    throw err
  } finally {
    const closed = new Promise(resolve=>app.process().once('exit',resolve))
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
    await closed
  }
}
const inspect = (page) => page.evaluate(() => window.clipjoin.cache())
await launch(async (app, page, open) => {
  await open()
  const state = await inspect(page)
  assert.equal(state.current, path.join(profile, 'cache'))
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
  }, parent)
  await page.getByRole('button', { name: '更改目录' }).click()
  await page.getByText('下次启动使用').waitFor()
  assert.equal((await inspect(page)).next, custom)
  await page.getByRole('button', { name: '撤销更改' }).click()
  await page.locator('.cache-pending').waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '更改目录' }).click()
  await page.getByText('下次启动使用').waitFor()
  await page.waitForTimeout(350)
  await page.screenshot({ path: path.join(dir, 'locations.png') })
  console.log('saved', custom)
})
await launch(async (app, page, open) => {
  const state = await inspect(page)
  assert.equal(state.current, custom)
  const runtime = path.join(custom, '.runtime-desktop')
  const config = await page.evaluate(async () => (await fetch('/api/config')).json())
  assert.equal(config.outputDir, runtime)
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles([original, copy])
  await page.locator('.clip').nth(1).waitFor()
  await page.locator('.start').first().click()
  await page.locator('.result a').first().waitFor()
  assert.ok((await readdir(runtime)).some((x) => x.endsWith('.mp4')))
  const day = (await readdir(custom)).find((f) => /^\d{4}-\d\d-\d\d$/.test(f))
  assert.equal((await readdir(path.join(custom, day))).filter((f) => f.endsWith('.media')).length, 2)
  await open()
  await page.getByRole('button', { name: '恢复默认', exact: true }).click()
  await page.getByText('下次启动使用').waitFor()
  assert.equal((await inspect(page)).next, state.fallback)
  console.log('uploads and result under custom location; restored default')
})
await launch(async (app, page) => {
  assert.equal((await inspect(page)).current, path.join(profile, 'cache'))
  assert.equal((await stat(original)).size, inputSize)
  assert.ok((await readdir(path.join(custom, '.runtime-desktop'))).some((x) => x.endsWith('.mp4')))
  console.log('default restored; original and previous result preserved')
})
