import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, copyFile, writeFile } from 'node:fs/promises'
import { ffmpeg, run } from '../server/media.mjs'
const dir = path.resolve('.test-v2')
await mkdir(dir, { recursive: true })
const sample = path.join(dir, '片段1.mp4')
const duplicate = path.join(dir, '片段2.mp4')
await run(ffmpeg, [
  '-nostdin',
  '-y',
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=black:s=640x360:d=4:r=25',
  '-f',
  'lavfi',
  '-i',
  'anullsrc=r=48000:cl=stereo:d=4',
  '-c:v',
  'libx264',
  '-c:a',
  'aac',
  sample,
])
await copyFile(sample, duplicate)
const packed = process.argv.includes('--packed')
const profile = path.join(dir, process.env.TEST_AI === '1' ? 'profile-ai' : 'profile')
if (process.env.TEST_AI === '1') {
  await mkdir(profile, { recursive: true })
  await writeFile(path.join(profile, 'ai-tools.txt'), path.resolve('tools'))
}
const app = await _electron.launch({
  executablePath: path.resolve(
    packed ? 'release/win-unpacked/ClipJoin.exe' : 'node_modules/electron/dist/electron.exe',
  ),
  args: ['--user-data-dir=' + profile, ...(packed ? [] : ['.'])],
  timeout: 30000,
})
let page
try {
  app.process().stderr.on('data', (chunk) => console.log(String(chunk).slice(0, 320)))
  page = await app.firstWindow({ timeout: 22000 })
  page.setDefaultTimeout(18000)
  page.on('pageerror', (err) => console.error('page error', err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('renderer', msg.text().slice(0, 220))
  })
  await page.locator('.version').waitFor()
  console.log('version', await page.locator('.version').innerText())
  const url = page.url()
  assert.equal((await fetch(new URL('/api/config', url))).status, 403)
  const runtime = await page.evaluate(async () => ({
    node: typeof window.require,
    state: await window.clipjoin.status(),
  }))
  console.log('bridge', runtime)
  assert.equal(runtime.node, 'undefined')
  if (process.env.TEST_AI === '1') {
    assert.equal(runtime.state.linked, true)
    const ai = await page.evaluate(async () => (await fetch('/api/watermark-ai')).json())
    console.log('AI GPU', ai.gpu?.name)
    assert.ok(ai.gpu?.name)
  }
  await page.locator('.desktop-version').click()
  await page.getByText('本地 AI 修复', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  if (packed) {
    await app.evaluate(
      ({ dialog }, filePaths) => {
        dialog.showOpenDialog = async () => ({ filePaths, canceled: false })
      },
      [sample, duplicate],
    )
    await page.getByRole('button', { name: '极速导入', exact: true }).click()
  } else await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles([sample, duplicate])
  await page.locator('.clip').nth(1).waitFor()
  await page.locator('.forecast').getByText('预计成品大小').waitFor()
  await page.getByRole('button', { name: 'WebM', exact: true }).click()
  await page.locator('.inspect-trigger').click()
  await page.getByText('抽查完成，未修改原片').waitFor()
  await page.getByRole('button', { name: '应用建议' }).click()
  assert.equal(
    await page.getByRole('button', { name: 'MP4', exact: true }).getAttribute('aria-pressed'),
    'true',
  )
  await page.locator('.inspect-trigger').click()
  await page.getByText('抽查完成，未修改原片').waitFor()
  console.log(await page.locator('dialog.inspect').innerText())
  await page.screenshot({ path: path.join(dir, 'inspect.png') })
  assert.match(await page.locator('dialog.inspect').innerText(), /疑似重复/)
  assert.match(await page.locator('dialog.inspect').innerText(), /近黑画面 · 静音/)
  await page.locator('.moments button').nth(1).click()
  await page.locator('.counter-time').waitFor()
  console.log('timestamp', await page.locator('.counter-time').innerText())
  assert.match(await page.locator('.counter-time').innerText(), /01[.:]6/)
  await page.keyboard.press('Escape')
  await page.locator('.start').first().click()
  await page.locator('.result a').first().waitFor()
  console.log('merge complete')
  if (packed) {
    await page.evaluate(() => window.clipjoin.check())
    let state
    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(500)
      state = await page.evaluate(async () => (await window.clipjoin.status()).state)
      if (!['checking', 'idle'].includes(state.phase)) break
    }
    console.log('update check', state)
    assert.notEqual(state.phase, 'checking')
  }
} catch (e) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-500))
    await page.screenshot({ path: path.join(dir, 'error.png') })
  }
  throw e
} finally {
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
}
