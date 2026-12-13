import { chromium } from 'playwright-core'
import { strict as assert } from 'node:assert'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { run, ffmpeg } from '../server/media.mjs'
const dir = path.resolve('.test-browser')
await mkdir(path.join(dir, 'folder', 'nested'), { recursive: true })
for (const [name, color] of [
  ['10', 'red'],
  ['1', 'blue'],
  ['nested/2', 'green'],
]) {
  await run(ffmpeg, [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=' + color + ':s=640x360:d=1',
    '-c:v',
    'libx264',
    path.join(dir, 'folder', name + '.mp4'),
  ])
}
const browser = await chromium.launch({ channel: process.env.BROWSER || 'chrome', headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } })
  page.setDefaultTimeout(12000)
  page.on('pageerror', console.error)
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(msg.text())
  })
  await page.goto(process.env.BASE_URL || 'http://127.0.0.1:3000', { waitUntil: 'networkidle' })
  const shot = (name) => page.screenshot({ path: path.join(dir, name + '.png'), fullPage: true })
  await page.locator('.capacity').filter({ hasText: '磁盘可用' }).waitFor()
  await shot('empty')
  const uploadMode = page.getByText('切换到浏览器上传', { exact: true })
  if (await uploadMode.count()) await uploadMode.click()
  // Hold the first file back so later requests can finish out of order.
  let active = 0,
    peak = 0
  const uploads = /\/api\/files\?name=/
  await page.route(uploads, async (route) => {
    peak = Math.max(peak, ++active)
    if (route.request().url().endsWith('name=1.mp4')) await page.waitForTimeout(300)
    await route.continue()
  })
  page.on('requestfinished', request => {
    if (uploads.test(request.url())) active--
  })
  await page.locator('input[webkitdirectory]').setInputFiles(path.join(dir, 'folder'))
  await page
    .locator('.clip')
    .nth(2)
    .waitFor({ timeout: 5000 })
    .catch(async (err) => {
      console.log(await page.locator('body').innerText())
      throw err
    })
  await page.waitForSelector('.start:enabled')
  assert.equal(peak, 3)
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.clip-name img')].filter((img) => img.naturalWidth > 0).length === 3,
  )
  await page.locator('.space-info').filter({ hasText: '还可上传' }).waitFor()
  const names = () => page.locator('.clip-name span').allTextContents()
  assert.deepEqual(await names(), ['1.mp4', '2.mp4', '10.mp4'])
  await shot('queue')
  const grips = page.locator('.grip')
  const from = await grips.nth(2).boundingBox(),
    to = await grips.first().boundingBox()
  await page.mouse.move(from.x + 8, from.y + 8)
  await page.mouse.down()
  await page.mouse.move(to.x + 8, to.y + 4, { steps: 30 })
  await page.waitForTimeout(300)
  await page.mouse.up()
  await page.waitForTimeout(350)
  assert.deepEqual(await names(), ['10.mp4', '1.mp4', '2.mp4'])
  assert.equal(await page.locator('.el-message--warning').count(), 0)
  await page.reload({ waitUntil: 'networkidle' })
  assert.deepEqual(await names(), ['10.mp4', '1.mp4', '2.mp4'])
  await page.getByText('恢复默认排序').click()
  assert.deepEqual(await names(), ['1.mp4', '2.mp4', '10.mp4'])
  await page.locator('.start').click()
  await page.locator('.result a').waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('.result a').click()])
  assert.match(download.suggestedFilename(), /^merged_\d+\.mp4$/)
  await shot('done')
  await page.getByText('WebM', { exact: true }).click()
  await page.getByText('为兼容输出格式将进行高质量转码').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  const deleteButton = page.locator('.remove-result')
  assert.ok((await deleteButton.boundingBox()).x < (await page.locator('.result a').boundingBox()).x)
  await deleteButton.click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  assert.ok(await page.locator('.result a').isVisible())
  await deleteButton.click()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await page.locator('.job').waitFor({ state: 'detached' })
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await page.locator('.job').count(), 0)
  assert.deepEqual(await names(), ['1.mp4', '2.mp4', '10.mp4'])
  await page.locator('.segments button').filter({ hasText: 'WebM' }).click()
  await page.locator('.clip .danger').first().click()
  await page.locator('.clip').nth(2).waitFor({ state: 'detached' })
  await page.getByText('清空列表').click()
  await page.locator('.el-message-box .el-button--primary').click()
  await page.locator('.clip').first().waitFor({ state: 'detached' })
  await shot('mobile-empty')
  const contents = await readFile(path.join(dir, 'folder', '1.mp4'))
  const dataTransfer = await page.evaluateHandle(
    (data) => {
      const transfer = new DataTransfer()
      for (const n of [10, 2])
        transfer.items.add(new File([new Uint8Array(data)], n + '.mp4', { type: 'video/mp4' }))
      return transfer
    },
    [...contents],
  )
  await page.locator('.drop').dispatchEvent('drop', { dataTransfer })
  await page.locator('.clip').nth(1).waitFor()
  assert.deepEqual(await names(), ['2.mp4', '10.mp4'])
  await page.locator('.grip').nth(1).press('ArrowUp')
  await page.locator('input[webkitdirectory]').setInputFiles(path.join(dir, 'folder'))
  await page.locator('.clip').nth(4).waitFor()
  await page.waitForSelector('.start:enabled')
  assert.deepEqual(await names(), ['10.mp4', '2.mp4', '1.mp4', '2.mp4', '10.mp4'])
  await page.unroute(uploads)
  if (
    await page
      .locator('.chip')
      .innerText()
      .then((s) => s.includes('NVENC'))
  ) {
    await page.locator('.segments button').filter({ hasText: 'MP4' }).click()
    await page.locator('.el-select').nth(1).click()
    await page.getByText('统一编码（高质量转码）', { exact: true }).click()
    await page.getByText('速度优先 P4', { exact: true }).click()
    await page.getByText(/P4 保持 CQ/).waitFor()
    await page.locator('.start').click()
    await page.locator('.job h2').filter({ hasText: '合并完成' }).waitFor()
    await page.getByText('查看日志').click()
    assert.match(await page.locator('pre').innerText(), /"-preset" "p4"/)
  }
  console.log('browser checks passed')
} finally {
  await browser.close()
}
