const { contextBridge, ipcRenderer } = require('electron');

// 给「游戏内触控浮层」用的最小接口
contextBridge.exposeInMainWorld('overlay', {
  profile: () => ipcRenderer.invoke('overlay:profile'),
  fire: (payload) => ipcRenderer.invoke('overlay:fire', payload),
  move: (dx, dy) => ipcRenderer.invoke('overlay:move', { dx, dy }),
  clickable: (v) => ipcRenderer.send('overlay:clickable', !!v),
  close: () => ipcRenderer.send('overlay:close'),
  focusGame: () => ipcRenderer.send('overlay:focusGame')
});
