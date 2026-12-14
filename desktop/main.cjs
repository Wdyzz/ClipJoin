const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { randomBytes } = require('node:crypto')
const { updates } = require('./updates.cjs')
const { cacheLocation } = require('./cache-location.cjs')
let win,
  service,
  quitting = false,
  downloads = 0
const home = app.getPath('userData')
const settings = path.join(home, 'ai-tools.txt')
const executable = (folder) => path.join(folder, 'propainter-env', 'Scripts', 'python.exe')
function usable(folder) {
  return (
    path.isAbsolute(folder) &&
    fs.existsSync(executable(folder)) &&
    fs.existsSync(path.join(folder, 'ProPainter', 'weights', 'ProPainter.pth'))
  )
}
function configure(cache) {
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath()
  Object.assign(process.env, {
    HOST: '127.0.0.1',
    PORT: '32867',
    CLIPJOIN_NATIVE: '1',
    CACHE_DIR: cache,
    DATA_DIR: path.join(cache, '.runtime-desktop'),
    CLIPJOIN_WORKERS: path.join(root, app.isPackaged ? 'workers' : 'server'),
    FFMPEG_PATH: path.join(root, 'tools', 'ffmpeg.exe'),
    FFPROBE_PATH: path.join(root, 'tools', 'ffprobe.exe'),
  })
  const ai = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8').trim() : path.join(root, 'tools')
  if (usable(ai)) {
    process.env.CLIPJOIN_AI_HOME = ai
    process.env.PYTHON_PATH = executable(ai)
    return true
  }
  return false
}
async function pick(kind) {
  const files = kind === 'files'
  const result = await dialog.showOpenDialog(win, {
    title: files ? '选择本机视频' : kind === 'output' ? '选择保存位置' : '选择视频文件夹',
    properties: files ? ['openFile', 'multiSelections'] : ['openDirectory', 'createDirectory'],
    filters: files
      ? [
          {
            name: '视频',
            extensions: 'mp4 m4v mkv webm mov avi ts m2ts mts flv wmv mpg mpeg 3gp ogv'.split(' '),
          },
        ]
      : [],
  })
  return result.canceled ? [] : result.filePaths
}
function confirmClose(action) {
  if (downloads || service?.busy()) {
    dialog.showMessageBoxSync(win, {
      message: '仍有任务或下载正在进行',
      detail: '请先等待完成或取消任务。',
      buttons: ['返回'],
    })
    return false
  }
  if (!action && !service?.hasWork()) return true
  const restart = action === 'cache'
  return (
    dialog.showMessageBoxSync(win, {
      type: 'question',
      message: restart ? '重启并切换缓存目录？' : action ? '重启安装新版本？' : '退出 ClipJoin？',
      detail: '当前素材列表和编辑状态不会保留。请先保存需要的成品。',
      buttons: ['返回', restart ? '重启生效' : action ? '重启安装' : '退出'],
      defaultId: 0,
      cancelId: 0,
    }) === 1
  )
}
async function boot() {
  const cache = await cacheLocation(home, app.isPackaged ? path.dirname(process.execPath) : undefined)
  if (cache.warning) {
    const result = await dialog.showMessageBox({
      type: 'warning',
      message: cache.warning,
      detail: cache.current,
      buttons: ['本次使用默认目录', '退出'],
      cancelId: 1,
    })
    if (result.response !== 0) return app.quit()
  }
  const linked = configure(cache.current)
  const token = randomBytes(32).toString('hex')
  const { startService } = await import('../server/index.mjs')
  const { autoUpdater } = require('electron-updater')
  const update = updates(
    autoUpdater,
    (state) => {
      if (win && !win.isDestroyed()) win.webContents.send('desktop:update', state)
    },
    app.isPackaged,
  )
  Menu.setApplicationMenu(null)
  win = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 960,
    minHeight: 680,
    show: false,
    title: 'ClipJoin',
    backgroundColor: '#f5f7fb',
    icon: app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.on('close', (e) => {
    if (!quitting && !confirmClose(false)) e.preventDefault()
  })
  service = await startService({
    token,
    pick,
    prefsFile: path.join(home, 'analysis-prefs.json'),
    legacyPrefs: path.join(home, 'cache', '.analysis', 'prefs.json'),
  })
  const local = new URL(service.url)
  const wc = win.webContents
  const ses = wc.session
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  ses.webRequest.onBeforeSendHeaders({ urls: [local.origin + '/*'] }, (details, done) => {
    if (new URL(details.url).origin === local.origin) details.requestHeaders['X-ClipJoin-Window'] = token
    done({ requestHeaders: details.requestHeaders })
  })
  ses.on('will-download', (e, item) => {
    if (new URL(item.getURL()).origin !== local.origin) return e.preventDefault()
    downloads++
    item.once('done', () => downloads--)
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== local.origin) e.preventDefault()
  })
  const handle = (name, fn) =>
    ipcMain.handle('desktop:' + name, (event) => {
      if (
        event.sender !== wc ||
        event.senderFrame !== wc.mainFrame ||
        new URL(event.senderFrame.url).origin !== local.origin
      )
        throw Error('无效窗口')
      return fn()
    })
  handle('status', () => ({ state: update.get(), linked }))
  handle('cache', cache.info)
  const changeCache = async (action) => {
    try {
      return await action()
    } catch (err) {
      return { error: err.code ? '无法写入缓存目录或保存设置，请检查磁盘空间和文件夹权限。' : err.message }
    }
  }
  handle('cache-choose', () =>
    changeCache(async () => {
      const result = await dialog.showOpenDialog(win, {
        title: '选择缓存位置（使用 ClipJoinCache 子目录）',
        properties: ['openDirectory', 'createDirectory'],
      })
      return result.canceled ? null : cache.choose(result.filePaths[0])
    }),
  )
  handle('cache-reset', () => changeCache(cache.reset))
  handle('cache-undo', () => changeCache(cache.undo))
  handle('cache-restart', async () => {
    const state = await cache.info()
    if (state.current !== state.next && !state.warning && confirmClose('cache')) {
      quitting = true
      app.relaunch()
      app.quit()
    }
  })
  handle('check', () => update.check())
  handle('install', () => {
    if (update.get().phase === 'ready' && confirmClose(true)) {
      quitting = true
      update.install()
    }
  })
  handle('tools', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: '选择已安装 ProPainter 的 tools 文件夹',
      properties: ['openDirectory'],
    })
    if (result.canceled) return ''
    const folder = result.filePaths[0]
    if (!usable(folder)) return '未找到 propainter-env 和 ProPainter 权重，请选择正确的 tools 文件夹。'
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      message: '信任并关联此 AI 环境？',
      detail: folder + '\n启动后会在本机执行其中的 Python 程序和模型代码，仅选择你信任的安装目录。',
      buttons: ['取消', '关联'],
      defaultId: 0,
      cancelId: 0,
    })
    if (response !== 1) return ''
    fs.writeFileSync(settings, folder)
    return '已关联，重启桌面应用后生效。'
  })
  await win.loadURL(service.url)
  win.show()
  if (app.isPackaged) {
    setTimeout(() => {
      if (update.get().phase === 'idle') update.check()
    }, 5000).unref()
    setInterval(update.check, 6 * 60 * 60 * 1000).unref()
  }
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.setAppUserModelId('com.wdyzz.clipjoin')
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  app.on('window-all-closed', () => app.quit())
  app
    .whenReady()
    .then(boot)
    .catch((err) => {
      dialog.showErrorBox(
        'ClipJoin 启动失败',
        err.code === 'EADDRINUSE' ? '本地端口 32867 被占用。请关闭占用此端口的程序后重试。' : err.message,
      )
      app.exit(1)
    })
}
