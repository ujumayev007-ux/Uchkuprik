'use strict';
// The web page learns only which application shell it runs in. The connection calls
// work only from the application's own local "connect" page (checked in main.cjs).
const { contextBridge, ipcRenderer } = require('electron');

// The page learns which of the three applications hosts it (answered by main.cjs; the
// sandboxed preload can not read files itself).
const kind = ipcRenderer.sendSync('shell:kind');
contextBridge.exposeInMainWorld('fastfoodShell', {
  kind: ['admin', 'cashier', 'waiter', 'kitchen', 'tv', 'universal'].includes(
    kind,
  )
    ? kind
    : 'admin',
  version: ipcRenderer.sendSync('shell:version'),
  // This application's own updates (signed release from the restaurant server).
  updates: {
    check: () => ipcRenderer.invoke('terminal-updates:check'),
    install: () => ipcRenderer.invoke('terminal-updates:install'),
    onProgress: (callback) => {
      const listener = (_event, percent) => callback(Number(percent) || 0);
      ipcRenderer.on('terminal-updates:progress', listener);
      return () =>
        ipcRenderer.removeListener('terminal-updates:progress', listener);
    },
  },
});
// The Kassa application's own receipt printer (this computer only); the FastFood
// application has it too, for whoever opens the Kassa on this computer.
if (kind === 'cashier' || kind === 'universal')
  contextBridge.exposeInMainWorld('fastfoodPrinter', {
    list: () => ipcRenderer.invoke('printer:list'),
    get: () => ipcRenderer.invoke('printer:get'),
    set: (value) => ipcRenderer.invoke('printer:set', value),
    print: (pagePath) => ipcRenderer.invoke('printer:print', pagePath),
    // The kitchen printer (also a Windows printer seen by this computer).
    kitchenGet: () => ipcRenderer.invoke('printer:kitchen-get'),
    kitchenSet: (value) => ipcRenderer.invoke('printer:kitchen-set', value),
    kitchenTest: () => ipcRenderer.invoke('printer:kitchen-test'),
    kitchenOrder: (orderId) =>
      ipcRenderer.invoke('printer:kitchen-order', orderId),
    extraGet: () => ipcRenderer.invoke('printer:extra-get'),
    extraSet: (value) => ipcRenderer.invoke('printer:extra-set', value),
    extraTest: () => ipcRenderer.invoke('printer:extra-test'),
    queue: () => ipcRenderer.invoke('printer:queue'),
    retry: (jobId) => ipcRenderer.invoke('printer:retry', jobId),
    status: () => ipcRenderer.invoke('printer:status'),
  });
contextBridge.exposeInMainWorld('adminConn', {
  state: () => ipcRenderer.invoke('admin:state'),
  retry: () => ipcRenderer.invoke('admin:retry'),
  save: (url) => ipcRenderer.invoke('admin:save', url),
  reset: () => ipcRenderer.invoke('admin:reset'),
  auto: () => ipcRenderer.invoke('admin:auto'),
  pick: (id) => ipcRenderer.invoke('admin:pick', id),
});
