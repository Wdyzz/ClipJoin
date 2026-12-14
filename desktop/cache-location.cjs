const path = require('node:path')
const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')

const folderName = 'ClipJoinCache'
const marker = '.clipjoin-cache'
const signature = 'com.wdyzz.clipjoin/cache-v1'

function inside(root, target) {
  const rel = path.relative(root, target)
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
}

async function writable(dir) {
  const probe = path.join(dir, '.write-' + randomUUID())
  await fs.writeFile(probe, 'ClipJoin', { flag: 'wx' })
  await fs.unlink(probe)
}

async function free(dir) {
  try {
    const { bavail, bsize } = await fs.statfs(dir)
    return bavail * bsize
  } catch {
    return null
  }
}

function local(dir) {
  return (
    typeof dir === 'string' &&
    path.isAbsolute(dir) &&
    (process.platform !== 'win32' || /^[a-z]:\\/i.test(dir))
  )
}

async function cacheLocation(home, installDir) {
  const fallback = path.join(home, 'cache')
  const file = path.join(home, 'cache-location.json')
  let current = fallback,
    next = fallback,
    warning = ''
  const validate = async (root, create) => {
    if (!local(root)) throw Error('请指定本地磁盘上的文件夹。')
    if (path.relative(fallback, root) === '') {
      await fs.mkdir(fallback, { recursive: true })
      await writable(fallback)
      return
    }
    if (
      path.basename(root).toLowerCase() !== folderName.toLowerCase() ||
      inside(fallback, root) ||
      (installDir && inside(installDir, root)) ||
      (current !== fallback && path.relative(current, root) && inside(current, root))
    ) {
      throw Error('请选择安装目录和已有缓存之外的文件夹。')
    }
    // Never adopt a non-empty user folder or follow a junction into another folder.
    if (create) {
      try {
        await fs.mkdir(root)
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
    }
    const stat = await fs.lstat(root)
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(root, await fs.realpath(root))) {
      throw Error('缓存目录必须是实际文件夹，不能使用链接。')
    }
    const owner = path.join(root, marker)
    const entries = await fs.readdir(root, { withFileTypes: true })
    if (entries.length === 0) await fs.writeFile(owner, signature, { flag: 'wx' })
    else if (
      !entries.some((e) => e.name === marker && e.isFile()) ||
      (await fs.readFile(owner, 'utf8')) !== signature
    ) {
      throw Error('ClipJoinCache 已有其他文件，请另选一个文件夹。')
    }
    if (
      entries.some(
        (e) =>
          e.isSymbolicLink() &&
          (/^\d{4}-\d\d-\d\d$/.test(e.name) || ['.runtime-desktop', '.analysis'].includes(e.name)),
      )
    ) {
      throw Error('缓存子目录含有链接，请另选一个文件夹。')
    }
    await writable(root)
  }
  try {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    if (saved.root !== null) {
      if (!local(saved.root)) throw Error('缓存路径无效')
      next = path.resolve(saved.root)
      await validate(next, false)
      current = next
    }
  } catch (err) {
    if (err.code !== 'ENOENT' || next !== fallback) {
      warning = '上次设置的缓存目录无法使用，本次将使用默认目录。请检查磁盘或在「缓存管理」重新选择。'
    }
  }
  async function info() {
    return {
      current,
      next,
      fallback,
      warning,
      free: await free(current),
      nextFree: next === current ? null : await free(next),
    }
  }
  async function save(root) {
    await validate(root, true)
    const temp = file + '.' + randomUUID()
    try {
      await fs.writeFile(temp, JSON.stringify({ root: root === fallback ? null : root }), { flag: 'wx' })
      await fs.rename(temp, file)
    } finally {
      await fs.unlink(temp).catch(() => {})
    }
    next = root
    warning = ''
    return info()
  }
  async function choose(parent) {
    if (!local(parent)) throw Error('请选择本地磁盘上的文件夹。')
    const selected = await fs.realpath(parent)
    if (!local(selected) || !(await fs.stat(selected)).isDirectory())
      throw Error('请选择有效的本地文件夹。')
    if (path.relative(fallback, selected) === '') return save(fallback)
    return save(
      path.basename(selected).toLowerCase() === folderName.toLowerCase()
        ? selected
        : path.join(selected, folderName),
    )
  }
  return { current, warning, info, choose, reset: () => save(fallback), undo: () => save(current) }
}
module.exports = { cacheLocation }
