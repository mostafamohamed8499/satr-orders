'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const on = (channel) => (cb) => {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('satr', {
  getSettings: call('settings:get'),
  saveSettings: call('settings:save'),
  testConnection: call('settings:test'),

  listOrders: call('orders:list'),
  refreshOrders: call('orders:refresh'),
  markDeposit: call('orders:markDeposit'),
  markShipped: call('orders:markShipped'),
  setArea: call('orders:setArea'),
  listAreas: call('areas:list'),

  openWhatsApp: call('whatsapp:open'),
  printLabels: call('labels:print'),
  exportBlackHorse: call('bh:export'),

  reloadWindow: call('app:reload'),
  getLoginItem: call('app:getLoginItem'),
  setLoginItem: call('app:setLoginItem'),

  applyLifecycle: call('lifecycle:apply'),
  ordersByNumbers: call('orders:byNumbers'),
  restockOrders: call('lifecycle:restock'),
  openStatement: call('statement:open'),
  settleFromStatement: call('statement:settle'),
  exportReport: call('reports:export'),

  listProducts: call('products:list'),
  createMessageOrder: call('orders:createMessageOrder'),

  onOrdersUpdated: on('orders:updated'),
  onNewOrders: on('orders:new'),
  onOpenOrder: on('orders:open'),
  onSyncStatus: on('sync:status'),
});
