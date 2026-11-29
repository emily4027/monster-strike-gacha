const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore, syncBasePrefix, readEventsCache, writeEventsCache } = require('../storage.js');

function fakeStorage(entries) {
    const values = new Map(Object.entries(entries));
    return {
        get length() { return values.size; },
        key(index) { return [...values.keys()][index] ?? null; },
        getItem(key) { return values.get(key) ?? null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); },
    };
}

test('首次搬移三個固定鍵，讀寫使用短名', () => {
    const storage = fakeStorage({
        gacha_last_uid_v1: 'uid-a',
        gacha_table_col_widths_v1: '[120]',
        gacha_unsynced_v1: '1',
    });
    const store = createStore(() => storage);
    store.migrate();
    assert.equal(store.get('last_uid'), 'uid-a');
    assert.equal(store.get('table_col_widths'), '[120]');
    assert.equal(store.get('unsynced'), '1');
    assert.equal(storage.getItem('ms.gacha.migrated'), '1');
    assert.equal(store.set('last_uid', 'uid-b'), true);
    assert.equal(storage.getItem('ms.gacha.last_uid'), 'uid-b');
});

test('搬移不覆蓋現有值，完成後重跑不再搬移', () => {
    const storage = fakeStorage({
        gacha_last_uid_v1: 'uid-a',
        'ms.gacha.last_uid': '',
    });
    const store = createStore(() => storage);
    store.migrate();
    assert.equal(store.get('last_uid'), '');
    storage.setItem('gacha_unsynced_v1', '1');
    store.migrate();
    assert.equal(store.get('unsynced'), null);
});

test('搬移保留來源鍵及無關工具的鍵', () => {
    const storage = fakeStorage({ gacha_last_uid_v1: 'uid-a', other_tool_v1: '價值' });
    createStore(() => storage).migrate();
    assert.equal(storage.getItem('gacha_last_uid_v1'), 'uid-a');
    assert.equal(storage.getItem('other_tool_v1'), '價值');
    assert.equal(storage.getItem('ms.gacha.other_tool_v1'), null);
});

test('共用紀錄維持原鍵名', () => {
    const storage = fakeStorage({ gachaRecords: '[]' });
    const store = createStore(() => storage);
    store.migrate();
    assert.equal(store.get('gachaRecords'), '[]');
    store.set('gachaRecords', '[1]');
    assert.equal(storage.getItem('gachaRecords'), '[1]');
    assert.equal(storage.getItem('ms.gacha.gachaRecords'), null);
});

test('掃描並搬移所有帳號的同步基準', () => {
    const storage = fakeStorage({
        gacha_sync_base_v1_uid_a: '[1]',
        gacha_sync_base_v1_uid_b: '[2]',
    });
    const store = createStore(() => storage);
    store.migrate();
    for (const [uid, value] of [['uid_a', '[1]'], ['uid_b', '[2]']]) {
        assert.equal(store.get(syncBasePrefix + uid), value);
        assert.equal(storage.getItem('ms.gacha.sync_base.' + uid), value);
        assert.equal(storage.getItem('gacha_sync_base_v1_' + uid), value);
    }
});

test('搬移部分失敗時警告且不設標記，重試保留已搬移的值', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const storage = fakeStorage({ gacha_last_uid_v1: 'uid-a', gacha_unsynced_v1: '1' });
    const setItem = storage.setItem;
    storage.setItem = (key, value) => {
        if (key === 'ms.gacha.unsynced') throw new Error('空間不足');
        setItem(key, value);
    };
    const store = createStore(() => storage);
    store.migrate();
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(storage.getItem('ms.gacha.migrated'), null);
    assert.equal(store.get('last_uid'), 'uid-a');
    storage.setItem = setItem;
    store.set('last_uid', 'uid-b');
    store.migrate();
    assert.equal(store.get('last_uid'), 'uid-b');
    assert.equal(store.get('unsynced'), '1');
    assert.equal(storage.getItem('ms.gacha.migrated'), '1');
});

test('登出清除新舊帳號資料，重新搬移也不會還原', () => {
    const storage = fakeStorage({
        gachaRecords: '[1]',
        gacha_last_uid_v1: 'uid-a',
        gacha_unsynced_v1: '1',
        'gacha_sync_base_v1_uid-a': '[1]',
        'gacha_sync_base_v1_uid-b': '[2]',
        gacha_table_col_widths_v1: '[120]',
    });
    const store = createStore(() => storage);
    store.migrate();
    storage.removeItem('ms.gacha.migrated');
    store.clearLocalRecords('uid-a');
    store.migrate();
    for (const key of ['gachaRecords', 'last_uid', 'unsynced', syncBasePrefix + 'uid-a']) {
        assert.equal(store.get(key), null);
    }
    for (const key of ['gacha_last_uid_v1', 'gacha_unsynced_v1', 'gacha_sync_base_v1_uid-a']) {
        assert.equal(storage.getItem(key), null);
    }
    assert.equal(store.get(syncBasePrefix + 'uid-b'), '[2]');
    assert.equal(store.get('table_col_widths'), '[120]');
});

test('clearLocalRecords：先移除 last_uid，再清紀錄、基準、版本戳記與未上傳標記', () => {
    const storage = fakeStorage({
        gachaRecords: '[]',
        'ms.gacha.last_uid': 'u',
        'ms.gacha.unsynced': '1',
        'ms.gacha.sync_base.u': '[]',
        'ms.gacha.sync_stamp.u': '{"version":1,"updatedAt":1}',
        'ms.gacha.sync_stamp.other': '{"version":1,"updatedAt":1}',
    });
    const removed = [];
    const origRemove = storage.removeItem;
    storage.removeItem = (key) => { removed.push(key); origRemove.call(storage, key); };
    const store = createStore(() => storage);
    store.clearLocalRecords('u');
    assert.ok(removed.indexOf('ms.gacha.last_uid') < removed.indexOf('gachaRecords'), '先移除 last_uid');
    assert.equal(storage.getItem('gachaRecords'), null);
    assert.equal(storage.getItem('ms.gacha.sync_base.u'), null);
    assert.equal(storage.getItem('ms.gacha.sync_stamp.u'), null);
    assert.equal(storage.getItem('ms.gacha.unsynced'), null);
    assert.equal(storage.getItem('ms.gacha.sync_stamp.other'), '{"version":1,"updatedAt":1}', '不動其他帳號');
});

test('syncStampPrefix 對應 sync_stamp. 鍵', () => {
    const { syncStampPrefix } = require('../storage.js');
    assert.equal(syncStampPrefix, 'sync_stamp.');
    const storage = fakeStorage({});
    const store = createStore(() => storage);
    store.set(syncStampPrefix + 'u', '{}');
    assert.equal(storage.getItem('ms.gacha.sync_stamp.u'), '{}');
});

const keepEvents = (data) => data.filter((e) => e && typeof e.event === 'string');

test('活動快取：寫入後可讀回，且寫入失敗不觸發錯誤提示', () => {
    const storage = fakeStorage({});
    let errors = 0;
    const store = createStore(() => storage, () => { errors++; });
    assert.equal(writeEventsCache(store, [{ event: 'A' }]), true);
    assert.deepEqual(readEventsCache(store, keepEvents), [{ event: 'A' }]);
    assert.equal(writeEventsCache(store, []), false);
    const full = createStore(() => ({ setItem() { throw new Error('full'); } }), () => { errors++; });
    assert.equal(writeEventsCache(full, [{ event: 'A' }]), false);
    assert.equal(errors, 0);
});

test('活動快取：沒有、壞掉、非陣列、清理後為空都回傳 null 並清掉壞資料', () => {
    const storage = fakeStorage({});
    const store = createStore(() => storage, () => {});
    assert.equal(readEventsCache(store, keepEvents), null);
    for (const bad of ['{壞掉', '{"a":1}', '[1,2]']) {
        storage.setItem('ms.gacha.eventsCache', bad);
        assert.equal(readEventsCache(store, keepEvents), null);
        assert.equal(storage.getItem('ms.gacha.eventsCache'), null);
    }
});

test('clearLocalRecords 清掉刪光記號；detachOwner 解除帳號對應但不動紀錄原內容', () => {
    const init = {
        gachaRecords: '{bad', 'ms.gacha.last_uid': 'u', 'ms.gacha.unsynced': '1', 'ms.gacha.emptied': 'u',
        'ms.gacha.sync_base.u': '[]', 'ms.gacha.sync_stamp.u': '{}', 'ms.gacha.sync_base.other': '[]',
    };
    const a = fakeStorage(init);
    createStore(() => a).clearLocalRecords('u');
    assert.equal(a.getItem('ms.gacha.emptied'), null);
    const b = fakeStorage(init);
    createStore(() => b).detachOwner('u');
    for (const key of ['last_uid', 'unsynced', 'emptied', 'sync_base.u', 'sync_stamp.u']) {
        assert.equal(b.getItem('ms.gacha.' + key), null, key);
    }
    assert.equal(b.getItem('gachaRecords'), '{bad');
    assert.equal(b.getItem('ms.gacha.sync_base.other'), '[]');
});
