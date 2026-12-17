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
  backfillOrders: call('orders:backfill'),
  markShipped: call('orders:markShipped'),
  markShippedMany: call('orders:markShippedMany'),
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

  acctStatus: call('acct:status'),
  acctSaveConfig: call('acct:saveConfig'),
  acctSignIn: call('acct:signIn'),
  acctSignOut: call('acct:signOut'),
  acctReconnect: call('acct:reconnect'),
  acctBackupNow: call('acct:backupNow'),
  acctBackupHint: call('acct:backupHint'),
  acctChooseBackupDir: call('acct:chooseBackupDir'),
  acctOpenBackupDir: call('acct:openBackupDir'),
  acctPickRestore: call('acct:pickRestore'),
  acctRunRestore: call('acct:runRestore'),
  acctRetryFailed: call('acct:retryFailed'),
  acctDismissFailed: call('acct:dismissFailed'),
  books: call('books:call'),
  booksPostNow: call('books:postNow'),
  booksSaveWallets: call('books:saveWallets'),
  booksImportMeta: call('books:importMeta'),
  booksExpense: call('books:expense'),
  booksOpenAttachment: call('books:openAttachment'),
  booksExportReport: call('books:exportReport'),
  onBooksChanged: on('books:changed'),
  onAcctStatus: on('acct:status'),
  onAcctRestoreProgress: on('acct:restoreProgress'),

  onOrdersUpdated: on('orders:updated'),
  onNewOrders: on('orders:new'),
  onOpenOrder: on('orders:open'),
  onSyncStatus: on('sync:status'),
});
