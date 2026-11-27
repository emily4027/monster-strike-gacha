// 本機儲存的命名與舊版資料搬移。
(function (root) {
    const prefix = 'ms.gacha.';
    const migrationKey = prefix + 'migrated';
    const syncBasePrefix = 'sync_base.';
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
            set(key, value) {
                try {
                    getStorage().setItem(storageKey(key), value);
                    return true;
                } catch (e) {
                    onWriteError(key, e);
                    return false;
                }
            },
            remove,
            clearLocalRecords(uid) {
                remove('gachaRecords');
                remove(syncBasePrefix + uid);
                remove('unsynced');
                remove('last_uid');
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

    const api = { createStore, syncBasePrefix };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaStorage = api;
})(this);
