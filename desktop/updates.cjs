const states = new Set(['checking', 'downloading', 'ready'])
function updates(updater, notify, enabled) {
  let state = { phase: enabled ? 'idle' : 'dev' }
  const set = (phase, fields = {}) => {
    state = { phase, ...fields }
    notify(state)
  }
  const error = (e) => {
    const missing =
      [
        'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
        'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
        'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      ].includes(e?.code) || e?.message === 'No published versions on GitHub'
    set('error', {
      message: missing ? '发布页暂未提供可用的正式版更新。' : '更新检查或下载失败，请检查网络后重试。',
    })
  }
  updater.autoDownload = false
  updater.disableWebInstaller = true
  updater.autoInstallOnAppQuit = false
  updater.allowDowngrade = false
  updater.allowPrerelease = false
  updater.on('error', error)
  updater.on('update-not-available', () => set('current'))
  updater.on('update-available', (info) => {
    if (
      info.files?.length !== 1 ||
      info.files[0].url !== 'ClipJoin-Setup-' + info.version + '-x64.exe' ||
      !info.files[0].sha512
    ) {
      set('error', { message: '发布包信息不完整，已停止下载。' })
      return
    }
    set('downloading', { version: info.version, percent: 0 })
    updater.downloadUpdate().catch(error)
  })
  updater.on('download-progress', ({ percent }) => {
    if (state.phase === 'downloading')
      set('downloading', { version: state.version, percent: Math.round(percent) })
  })
  updater.on('update-downloaded', ({ version }) => set('ready', { version }))
  return {
    get: () => state,
    check() {
      if (!enabled || states.has(state.phase)) return
      set('checking')
      updater.checkForUpdates().catch(error)
    },
    install() {
      if (state.phase === 'ready') updater.quitAndInstall(false, true)
    },
  }
}
module.exports = { updates }
