import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream } from 'node:fs'
import { link, open, opendir, realpath, rm, stat, statfs } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { check } from './plan.mjs'
import { diskSpace } from './capacity.mjs'

const execute = promisify(execFile)
export const videoExtension = /\.(mp4|m4v|mkv|webm|mov|avi|ts|m2ts|mts|flv|wmv|mpg|mpeg|3gp|ogv)$/i

// Only fixed dialog definitions go to PowerShell. Selected paths flow out as JSON.
const scripts = {
  files: String.raw`
    $dialog = New-Object System.Windows.Forms.OpenFileDialog
    $dialog.Title = 'ClipJoin · 选择本机视频'
    $dialog.Multiselect = $true
    $dialog.Filter = '视频文件|*.mp4;*.m4v;*.mkv;*.webm;*.mov;*.avi;*.ts;*.m2ts;*.mts;*.flv;*.wmv;*.mpg;*.mpeg;*.3gp;*.ogv'
  `,
  folder:
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = '选择视频文件夹（包括子目录）'; $dialog.ShowNewFolderButton = $false",
  output:
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = '选择成品保存文件夹'",
}
let picking = false
export async function pick(kind, signal) {
  check(Object.hasOwn(scripts, kind), '选择方式无效')
  check(!picking, '请先完成已打开的文件选择窗口', 409)
  picking = true
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $owner = New-Object System.Windows.Forms.Form
    $owner.ShowInTaskbar = $false
    $owner.TopMost = $true
    $owner.Opacity = 0
    $owner.Show()
    ${scripts[kind]}
    try {
      if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        $items = @(${kind === 'files' ? '$dialog.FileNames' : '$dialog.SelectedPath'})
        [Console]::Write((ConvertTo-Json -InputObject $items -Compress))
      }
    } finally { $dialog.Dispose(); $owner.Dispose() }
  `
  try {
    const { stdout } = await execute(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { windowsHide: true, timeout: 600000, signal },
    )
    return stdout.trim() ? JSON.parse(stdout.trim()) : []
  } catch {
    check(false, '无法完成系统选择，请重试或切换到浏览器上传', 503)
  } finally {
    picking = false
  }
}

function inside(folder, target) {
  const rel = path.relative(folder, target)
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
}

export async function selectedPath(selected, excluded) {
  check(typeof selected === 'string' && path.isAbsolute(selected) && !/[\r\n]/.test(selected), '路径无效')
  const file = await realpath(selected)
  check(process.platform !== 'win32' || /^[a-z]:\\/i.test(file), '请使用本地磁盘上的文件夹')
  check(!excluded.some((root) => inside(root, file)), '请选择 ClipJoin 缓存目录之外的位置')
  return file
}

export async function localInputs(paths, kind, excluded, slots, signal) {
  const selected = new Set()
  const add = (file) => {
    if (!videoExtension.test(file)) return
    selected.add(file)
    check(selected.size <= slots, '超出素材数量上限，还能添加 ' + slots + ' 个视频', 413)
  }
  async function visit(folder) {
    for await (const entry of await opendir(folder)) {
      signal.throwIfAborted()
      const file = path.join(folder, entry.name)
      if (entry.isSymbolicLink() || excluded.some((root) => inside(root, file))) continue
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile()) add(file)
    }
  }
  for (const source of paths) {
    const file = await selectedPath(source, excluded)
    if (kind === 'folder') await visit(file)
    else add(file)
  }
  check(selected.size, '没有找到支持的视频文件')
  return Promise.all(
    [...selected].map(async (file) => {
      const source = await selectedPath(file, excluded)
      const s = await stat(source)
      check(s.isFile() && s.size > 0 && videoExtension.test(source), '请选择有效的视频文件')
      return { path: source, size: s.size, local: true, stamp: stamp(s) }
    }),
  )
}

const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeMs].join(':')
export async function validateSource(file) {
  if (!file.local) return
  const s = await stat(file.path).catch(() => null)
  check(
    s?.isFile() && stamp(s) === file.stamp && (await realpath(file.path)) === file.path,
    '原视频已移动或修改，请重新导入「' + path.basename(file.path) + '」',
    409,
  )
}

// Publish without overwriting existing files. Only the cache name is ever passed to cleanup.
export async function saveResult(source, directory, name, signal) {
  const { base, ext } = path.parse(name)
  const stem = base.slice(0, -ext.length)
  const original = await stat(source)
  const output = await stat(directory)
  check(output.isDirectory() && (await realpath(directory)) === directory, '保存目录已变化')
  let sameDevice = original.dev === output.dev
  for (let i = 0; i < 1000; i++) {
    signal.throwIfAborted()
    const target = path.join(directory, i ? stem + ' (' + i + ')' + ext : name)
    if (sameDevice) {
      try {
        await link(source, target)
        return { savedPath: target, linked: true }
      } catch (error) {
        if (error.code === 'EEXIST') continue
        sameDevice = false
      }
    }
    const { free, reserve } = diskSpace(await statfs(directory))
    check(free - reserve >= original.size, '保存目录空间不足')
    let handle
    try {
      handle = await open(target, 'wx')
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    const created = await handle.stat()
    try {
      await pipeline(createReadStream(source), handle.createWriteStream(), { signal })
      return { savedPath: target, linked: false }
    } catch (error) {
      await handle.close().catch(() => {})
      const s = await stat(target).catch(() => null)
      if (s && s.dev === created.dev && s.ino === created.ino) await rm(target, { force: true })
      throw error
    }
  }
  throw new Error('同名文件太多')
}
