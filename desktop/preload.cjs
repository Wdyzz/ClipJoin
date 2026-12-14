const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('clipjoin', {
  status: () => ipcRenderer.invoke('desktop:status'),
  check: () => ipcRenderer.invoke('desktop:check'),
  install: () => ipcRenderer.invoke('desktop:install'),
  tools: () => ipcRenderer.invoke('desktop:tools'),
  cache: () => ipcRenderer.invoke('desktop:cache'),
  chooseCache: () => ipcRenderer.invoke('desktop:cache-choose'),
  resetCache: () => ipcRenderer.invoke('desktop:cache-reset'),
  undoCache: () => ipcRenderer.invoke('desktop:cache-undo'),
  restartCache: () => ipcRenderer.invoke('desktop:cache-restart'),
  subscribe: (fn) => {
    const listener = (_, state) => fn(state)
    ipcRenderer.on('desktop:update', listener)
    return () => ipcRenderer.removeListener('desktop:update', listener)
  },
})
