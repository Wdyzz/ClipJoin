import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { run, ffmpeg } from '../server/media.mjs'
const dir = path.resolve('.test-v14/screens')
await mkdir(dir, { recursive: true })
const sample = path.join(dir, '旅行01.mp4')
await run(ffmpeg, [
  '-v',
  'error',
  '-y',
  '-f',
  'lavfi',
  '-i',
  'color=c=0x243450:s=640x360:r=25:d=2',
  '-f',
  'lavfi',
  '-i',
  'color=white:s=80x40:r=25:d=2,drawbox=10:8:20:24:black:fill,drawbox=44:4:30:18:black:fill',
  '-filter_complex',
  '[0:v][1:v]overlay=x=50+120*t:y=100,drawbox=505:20:115:36:orange:fill,drawbox=252:168:136:32:white@0.22:4[v]',
  '-map',
  '[v]',
  '-c:v',
  'libx264',
  '-crf',
  '12',
  sample,
])
const browser = await chromium.launch({ channel: process.env.BROWSER || 'chrome', headless: true })
const page = await browser.newPage({ viewport: { width: 1420, height: 950 } })
const ai = process.env.TEST_AI === '1'
page.setDefaultTimeout(ai ? 120000 : 12000)
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const shot = (name) => page.screenshot({ path: path.join(dir, name + '.png') })
try {
  await page.goto(process.env.BASE_URL || 'http://127.0.0.1:3000', { waitUntil: 'networkidle' })
  const add = () => page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(sample)
  await add()
  await page.locator('.watermark-launch').click()
  const editor = page.locator('.watermark-editor')
  const button = (name) => editor.getByRole('button', { name, exact: true })
  const board = editor.locator('.mark-board')
  await page.waitForFunction(() => document.querySelector('.viewer video')?.readyState >= 2)
  const draw = async (x, y, w, h) => {
    const b = await board.boundingBox()
    await page.mouse.move(b.x + (x * b.width) / 640, b.y + (y * b.height) / 360)
    await page.mouse.down()
    await page.mouse.move(b.x + ((x + w) * b.width) / 640, b.y + ((y + h) * b.height) / 360, { steps: 14 })
    await page.mouse.up()
  }
  await draw(500, 15, 125, 46)
  if (ai) {
    await editor.getByLabel('修复方式').selectOption('ai')
    await editor.locator('.ai-device').waitFor()
    await editor.getByLabel('台标斜角').fill('3')
    await editor.getByLabel('台标斜角').dispatchEvent('change')
    await board.locator('.ai-shape').waitFor()
    await shot('ai')
  }
  await draw(46, 96, 88, 48)
  await button('自动跟踪').click()
  await page.waitForTimeout(230)
  assert.equal(await board.locator('.rectangle').count(), 2)
  await shot('editor')
  if (ai) {
    await draw(244, 160, 152, 48)
    await button('固定').click()
    await editor.getByLabel('修复方式').selectOption('ai')
    await editor.getByLabel('水印类型').selectOption('light')
    await editor.getByLabel('笔画阈值').fill('10')
    await editor.getByLabel('笔画阈值').dispatchEvent('change')
    await shot('ai-text')
  }
  await button('预览 10 秒').click()
  if (ai) await editor.locator('.hits').getByText('区域 3 · 50 / 50 帧命中').waitFor()
  await editor.locator('.hits').getByText('区域 2 · 50 / 50 帧命中').waitFor()
  await page.waitForFunction(() => document.querySelector('.compare-film video')?.readyState >= 2)
  await page.waitForFunction(() => Number(document.querySelector('.comparison input[type=range]')?.max) > 0)
  await button('暂停对比').click()
  await button('修复后').click()
  await button('左右对比').click()
  await page.waitForTimeout(230)
  await shot('compare')
  await button('返回调整').click()
  if (ai) await button('删除区域').click()
  await button('模板库').click()
  await editor.locator('.templates input').fill('我的示例')
  await button('保存当前区域').click()
  await button('删除区域').click()
  assert.equal(await board.locator('.rectangle').count(), 1)
  await editor.locator('.library button').first().click()
  assert.equal(await board.locator('.rectangle').count(), 2)
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')
  assert.ok(await editor.evaluate((e) => e.scrollWidth <= e.clientWidth))
  await button('应用去水印').click()
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await page.locator('.mark-count').innerText(), '2')
  await page.getByRole('button', { name: '导出去水印视频' }).click()
  await page.locator('.result a').waitFor()
  await page.getByText(/区域命中 100/).waitFor()
  await add()
  await page.locator('.clip').nth(1).waitFor()
  await page.locator('.watermark-launch').click()
  await button('套用到全部 2 个视频').click()
  await button('应用去水印').click()
  assert.equal(await page.locator('.mark-count').count(), 2)
  await page.getByText('智能分组', { exact: true }).click()
  await page.locator('.decision').filter({ hasText: '去水印' }).waitFor()
  await page.locator('.start-batch').click()
  await page.locator('.task-item[data-status=done]').nth(1).waitFor()
  assert.deepEqual(errors, [])
  console.log('watermark editor, compare, mobile, single export and batch passed')
} catch (e) {
  await shot('failed')
  console.log((await page.locator('body').innerText()).slice(-390), errors)
  throw e
} finally {
  await browser.close()
}
