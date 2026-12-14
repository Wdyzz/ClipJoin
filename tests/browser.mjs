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
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:a',
    'aac',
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
  const uploads = /\/api\/files\?.*\bname=/
  await page.route(uploads, async (route) => {
    peak = Math.max(peak, ++active)
    if (route.request().url().endsWith('name=1.mp4')) await page.waitForTimeout(300)
    await route.continue()
  })
  page.on('requestfinished', (request) => {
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
  const forecast = page.locator('.forecast')
  await forecast.getByText('预计耗时').waitFor()
  const originalSize = await forecast.locator('strong').last().innerText()
  assert.match(originalSize, /约 .*B/)
  assert.equal(peak, 3)
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.clip-name img')].filter((img) => img.naturalWidth > 0).length === 3,
  )
  await page.locator('.space-info').filter({ hasText: '还可上传' }).waitFor()
  const names = () => page.locator('.clip-name span').allTextContents()
  assert.deepEqual(await names(), ['1.mp4', '2.mp4', '10.mp4'])
  await shot('queue')
  await page.getByText('智能分组',{exact:true}).click()
  await page.getByText('按文件夹',{exact:true}).click()
  await page.locator('.batch-dialog .filename input').nth(1).waitFor()
  assert.deepEqual(await page.locator('.batch-dialog .filename input').evaluateAll(els=>els.map(e=>e.value)),['folder','nested'])
  await page.keyboard.press('Escape')
  await page.locator('.batch-body').waitFor({state:'detached'})
  const editor = page.locator('.studio')
  const action = (name) => editor.getByRole('button', { name, exact: true })
  await page.getByText('预览与剪辑', { exact: true }).click()
  await editor.locator('.rail svg').waitFor()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await shot('timeline')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await editor.evaluate((e) => e.scrollWidth <= e.clientWidth))
  await shot('timeline-mobile')
  await page.setViewportSize({ width: 1440, height: 940 })
  await editor.locator('#edit-start').fill('0.2')
  await editor.locator('#edit-start').press('Enter')
  assert.equal(await editor.locator('#edit-start').inputValue(), '00:00:00.200')
  await action('还原').click()
  const handles = editor.locator('.block-grip')
  const last = await handles.nth(2).boundingBox()
  const first = await handles.first().boundingBox()
  await page.mouse.move(last.x + 8, last.y + 8)
  await page.mouse.down()
  await page.mouse.move(first.x + 8, first.y + 8, { steps: 30 })
  await page.waitForTimeout(250)
  await page.mouse.up()
  await page.waitForTimeout(300)
  assert.equal(await handles.first().getAttribute('title'), '10.mp4')
  await action('撤销').click()
  assert.equal(await handles.first().getAttribute('title'), '1.mp4')
  await action('重做').click()
  await action('应用剪辑').click()
  assert.deepEqual(await names(), ['10.mp4', '1.mp4', '2.mp4'])
  await page.getByText('恢复默认排序').click()
  await page.getByText('预览与剪辑', { exact: true }).click()
  await action('预览接缝').click()
  await editor.locator('h3').filter({ hasText: '2.mp4' }).waitFor()
  await action('暂停').click()
  await editor.locator('.pieces button').first().click()
  const rail = await editor.locator('.rail').boundingBox()
  const seek = (position) => page.mouse.click(rail.x + rail.width * position, rail.y + rail.height / 2)
  await seek(0.3)
  await action('分割').click()
  await seek(0.7)
  await action('分割').click()
  await editor.locator('.pieces button').nth(1).click()
  await action('删除片段').click()
  assert.equal(await editor.locator('.pieces button').count(), 4)
  await action('撤销').click()
  assert.equal(await editor.locator('.pieces button').count(), 5)
  await action('重做').click()
  await action('应用剪辑').click()
  await page.getByText(/已精确裁剪/).waitFor()
  assert.notEqual(await forecast.locator('strong').last().innerText(), originalSize)
  await page.reload({ waitUntil: 'networkidle' })
  await page.getByText(/已精确裁剪/).waitFor()
  await page.locator('.clip-name img').first().click()
  await action('还原').click()
  await action('应用剪辑').click()
  await page.waitForSelector('.start:enabled')
  assert.equal(await page.locator('.trimmed').count(), 0)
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
  await page.locator('.chapter-option input').check()
  await page.locator('.start').click()
  await page.locator('.result a').waitFor()
  await page.locator('.chapter-link').filter({hasText:'已写入 3 个章节'}).waitFor()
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
  const mkv = path.join(dir, 'movie.mkv')
  await run(ffmpeg, [
    '-v',
    'error',
    '-y',
    '-i',
    path.join(dir, 'folder', '1.mp4'),
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-map',
    '0:a',
    '-c',
    'copy',
    mkv,
  ])
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(mkv)
  await page.locator('.audio-select').selectOption('1')
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const row = page.locator('.clip').first()
    assert.ok(await row.evaluate((e) => e.scrollWidth <= e.clientWidth))
    const remove = await row.locator('.danger').boundingBox()
    const audio = await row.locator('.audio-select').boundingBox()
    assert.ok(audio.x + audio.width <= remove.x)
  }
  await page.getByText('预览与剪辑', { exact: true }).click()
  await editor.locator('.quality').filter({ hasText: '兼容预览' }).waitFor()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await editor.locator('#edit-start').fill('0.2')
  await editor.locator('#edit-start').press('Enter')
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video?.currentSrc.includes('track=1&start=0.2') && video.readyState >= 2
  })
  await action('应用剪辑').click()
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await page.locator('.audio-select').inputValue(), '1')
  await page.locator('.segments button').filter({ hasText: 'MP4' }).click()
  await page.getByRole('button', { name: '导出剪辑' }).click()
  await page.locator('.result a').waitFor()
  await deleteButton.click()
  await page.getByRole('button', { name: '确认删除', exact: true }).click()
  await page.locator('.job').waitFor({ state: 'detached' })
  await page.locator('.clip .danger').first().click()
  await page.locator('.clip').first().waitFor({ state: 'detached' })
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
  const multi=await browser.newPage({viewport:{width:1360,height:900}})
  multi.setDefaultTimeout(11000)
  multi.on('pageerror',console.error)
  await multi.goto(process.env.BASE_URL||'http://127.0.0.1:3000',{waitUntil:'networkidle'})
  await multi.locator('input[type=file]:not([webkitdirectory])').setInputFiles(
    ['旅行 第10集','旅行 第2集','日落 Part01','日落 Part02','特别篇'].map(n=>({name:n+'.mp4',mimeType:'video/mp4',buffer:contents})))
  await multi.locator('.clip').nth(4).waitFor()
  await multi.getByText('智能分组',{exact:true}).click()
  const batch=multi.locator('.batch-body')
  await batch.locator('.decision').nth(1).waitFor()
  await multi.getByText('整批预计耗时').waitFor()
  assert.equal(await batch.locator('.estimate-line').count(), 2)
  assert.equal(await batch.locator('.unmatched .entry').count(),1)
  await batch.locator('.unmatched select').selectOption('0')
  await batch.locator('.filename input').first().fill('本周合集')
  await batch.locator('.decision').nth(1).waitFor()
  await multi.screenshot({path:path.join(dir,'batch.png')})
  await multi.setViewportSize({width:390,height:844})
  assert.ok(await batch.evaluate(e=>e.scrollWidth<=e.clientWidth))
  await multi.screenshot({path:path.join(dir,'batch-mobile.png')})
  await multi.locator('.start-batch').click()
  const tasks=multi.locator('.task-center')
  await tasks.locator('.task-item[data-status=done]').nth(1).waitFor()
  await multi.screenshot({path:path.join(dir,'tasks.png')})
  await multi.reload({waitUntil:'networkidle'})
  await multi.locator('.task-launch').click()
  await tasks.locator('.task-item[data-status=done]').nth(1).waitFor()
  const item=tasks.locator('.task-item').filter({hasText:'本周合集.mp4'})
  const [txt]=await Promise.all([multi.waitForEvent('download'),item.getByText('导出章节 (3)').click()])
  assert.match(await readFile(await txt.path(),'utf8'),/00:00:02.000/)
  const [file]=await Promise.all([multi.waitForEvent('download'),item.locator('a').click()])
  assert.equal(file.suggestedFilename(),'本周合集.mp4')
  await file.path()
  await item.getByText('删除缓存').click()
  await multi.getByRole('button',{name:'确认删除'}).click()
  await item.waitFor({state:'detached'})
  assert.equal(await tasks.locator('.task-item').count(),1)
  console.log('browser checks passed')
} finally {
  await browser.close()
}
