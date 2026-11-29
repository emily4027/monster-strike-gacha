// 本機儲存的命名與舊版資料搬移。
(function (root) {
    const prefix = 'ms.gacha.';
    const migrationKey = prefix + 'migrated';
    const syncBasePrefix = 'sync_base.';
    const syncStampPrefix = 'sync_stamp.';
    const legacySyncBasePrefix = 'gacha_sync_base_v1_';
    const legacyKeys = new Map([
        ['last_uid', 'gacha_last_uid_v1'],
        ['table_col_widths', 'gacha_table_col_widths_v1'],
        ['unsynced', 'gacha_unsynced_v1'],
    ]);

    function storageKey(key) {
        if (key === 'gachaRecords' || key === 'gachaRecords_corrupt_backup') return key;
        return prefix + key;
    }

    function legacyKey(key) {
        if (key.startsWith(syncBasePrefix)) {
            return legacySyncBasePrefix + key.slice(syncBasePrefix.length);
        }
        return legacyKeys.get(key);
    }

    function createStore(getStorage, onWriteError) {
        function remove(key) {
            const oldKey = legacyKey(key);
            // 先清舊值，避免搬移重試時還原已清除的資料。
            for (const name of [oldKey, storageKey(key)]) {
                if (!name) continue;
                try { getStorage().removeItem(name); } catch (e) { /* 容許儲存空間無法使用 */ }
            }
        }

        return {
            get(key) {
                try { return getStorage().getItem(storageKey(key)); } catch (e) { return null; }
            },
            // options.silent：寫入失敗時不呼叫 onWriteError (給純快取用，失敗不需要打擾使用者)
            set(key, value, options) {
                try {
                    getStorage().setItem(storageKey(key), value);
                    return true;
                } catch (e) {
                    if (!(options && options.silent)) onWriteError(key, e);
                    return false;
                }
            },
            remove,
            clearLocalRecords(uid) {
                // 先移除 last_uid：其他分頁看到擁有者消失就不再把紀錄寫回
                remove('last_uid');
                remove('gachaRecords');
                remove(syncBasePrefix + uid);
                remove(syncStampPrefix + uid);
                remove('unsynced');
                remove('emptied');
            },
            // 本機紀錄讀不到或壞掉：解除和帳號的對應 (不動 gachaRecords 原內容)，
            // 之後的內容不會被拿來和同步基準比較，不會把「讀不到」當成「全部刪光」
            detachOwner(uid) {
                remove('last_uid');
                remove(syncBasePrefix + uid);
                remove(syncStampPrefix + uid);
                remove('unsynced');
                remove('emptied');
            },
            migrate() {
                try {
                    const storage = getStorage();
                    if (storage.getItem(migrationKey) !== null) return;

                    // 先收集舊鍵，再寫入新鍵，避免掃描期間改變列舉順序。
                    const keys = new Map(legacyKeys);
                    for (let index = 0; index < storage.length; index++) {
                        const key = storage.key(index);
                        if (key && key.startsWith(legacySyncBasePrefix)) {
                            keys.set(syncBasePrefix + key.slice(legacySyncBasePrefix.length), key);
                        }
                    }
                    for (const [key, oldKey] of keys) {
                        const newKey = storageKey(key);
                        if (storage.getItem(newKey) !== null) continue;
                        const value = storage.getItem(oldKey);
                        if (value !== null) storage.setItem(newKey, value);
                    }
                    storage.setItem(migrationKey, '1');
                } catch (e) {
                    console.warn('本機儲存搬移失敗，下次開啟會再試', e);
                }
            },
        };
    }

    // 活動清單的本機快取 (只供開頁時快速顯示；不代表雲端最新資料，也不能用來當寫入依據)
    const eventsCacheKey = 'eventsCache';

    // 讀快取：JSON 可解析、是陣列、經 sanitize 後非空才回傳清單；否則清掉壞快取並回傳 null
    function readEventsCache(store, sanitize) {
        const raw = store.get(eventsCacheKey);
        if (raw === null || raw === undefined) return null;
        try {
            const data = JSON.parse(raw);
            if (!Array.isArray(data)) throw new Error('快取不是陣列');
            const list = sanitize(data);
            if (!Array.isArray(list) || list.length === 0) throw new Error('快取內容為空或無效');
            return list;
        } catch (e) {
            store.remove(eventsCacheKey);
            return null;
        }
    }

    // 寫快取：只收非空陣列；任何失敗都靜默略過
    function writeEventsCache(store, list) {
        if (!Array.isArray(list) || list.length === 0) return false;
        try {
            return store.set(eventsCacheKey, JSON.stringify(list), { silent: true });
        } catch (e) {
            return false;
        }
    }

    const api = { createStore, storagePrefix: prefix, syncBasePrefix, syncStampPrefix, eventsCacheKey, readEventsCache, writeEventsCache };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaStorage = api;
})(this);
