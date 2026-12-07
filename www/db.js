/*
 * db.js — VocalLab
 * Lưu bản thu lâu dài trong IndexedDB (không mất khi đóng app).
 */
(function () {
  'use strict';
  var DB_NAME = 'vocallab';
  var STORE = 'recordings';
  var opening = null;

  function open() {
    if (opening) return opening;
    opening = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('Thiết bị không hỗ trợ IndexedDB')); return; }
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    opening.catch(function () { opening = null; });
    return opening;
  }

  function run(mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode);
        var req = fn(tx.objectStore(STORE));
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  window.VLdb = {
    add: function (rec) { return run('readwrite', function (s) { return s.add(rec); }); },
    put: function (rec) { return run('readwrite', function (s) { return s.put(rec); }); },
    list: function () {
      return run('readonly', function (s) { return s.getAll(); }).then(function (rows) {
        return (rows || []).sort(function (a, b) { return b.date - a.date; });
      });
    },
    remove: function (id) { return run('readwrite', function (s) { return s.delete(id); }); }
  };

  // Xin trình duyệt giữ dữ liệu lâu dài (không tự xoá khi thiếu dung lượng)
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(function () {});
  }
})();
