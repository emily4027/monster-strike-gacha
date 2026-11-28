// 執行：node --test tests/
// 同一瀏覽器多分頁共用 localStorage 時的同步狀態 (sync.js 的 createTabState)
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../storage.js');
const { createTabState, resolveCloudWrite, cloudStampOf, sameRecordSet, mergeRecords } = require('../sync.js');

const ts = (ms) => ({ toMillis: () => ms });
const clone = (v) => JSON.parse(JSON.stringify(v));
const rec = (id, extra = {}) => ({ id, date: '2026-11-01', event: 'E', account: 'A' + id, pulls: 10, notes: '', tag: 'honke', ...extra });
const idsOf = (list) => list.map((r) => r.id).sort((a, b) => a - b);
const parse = (raw) => { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch (e) { return []; } };

function fakeStorage(init = {}) {
    const values = new Map(Object.entries(init));
    const s = {
        values, failSet: null, broken: false,
        get length() { return values.size; },
        key(i) { return [...values.keys()][i] ?? null; },
        getItem(k) { if (s.broken) throw new Error('storage broken'); return values.get(k) ?? null; },
        setItem(k, v) { if (s.broken || (s.failSet && s.failSet(k))) throw new Error('quota'); values.set(k, String(v)); },
        removeItem(k) { if (s.broken) throw new Error('storage broken'); values.delete(k); },
    };
    return s;
}

function makeWorld(cloudRecords, storageInit) {
    const storage = fakeStorage(storageInit);
    const store = createStore(() => storage, () => {});
    return {
        storage, store, clock: 1000,
        cloud: cloudRecords ? { records: clone(cloudRecords), version: 1, lastUpdated: ts(1000) } : null,
        ls: (key) => storage.values.get(key) ?? null,
        lsRecords: () => parse(storage.values.get('gachaRecords')),
        lsBase: (uid = 'u') => JSON.parse(storage.values.get('ms.gacha.sync_base.' + uid) || 'null'),
        lsStamp: (uid = 'u') => JSON.parse(storage.values.get('ms.gacha.sync_stamp.' + uid) || 'null'),
    };
}

// 一個分頁：模擬 script.js 的 loadRecords / loadFromCloud / saveData / saveToCloud 流程
function newTab(world) {
    const state = createTabState({ store: world.store, sanitize: clone });
    const tab = {
        state, world, records: [], last: null,
        load() { tab.records = parse(state.open()); return tab; },
        login(uid = 'u') {
            if (!state.attached()) tab.load(); else tab.records = state.pull(tab.records).records;
            const data = world.cloud;
            const stamp = cloudStampOf(data);
            const cloudRecords = data && Array.isArray(data.records) ? data.records : [];
            const oldBase = state.baseFor(uid);
            if (cloudRecords.length > 0 || (oldBase && data)) {
                const unsyncedLocal = state.isDirty(tab.records) && tab.records.length > 0 ? clone(tab.records) : null;
                const cloudClean = clone(cloudRecords);
                let records = clone(cloudClean);
                if (unsyncedLocal && oldBase) records = mergeRecords(oldBase, unsyncedLocal, cloudClean).records;
                const dirty = !sameRecordSet(records, cloudClean);
                state.replaceForCloud(uid, records, cloudClean, stamp, dirty);
                tab.records = records;
                if (dirty) tab.records = state.write(tab.records, { unsynced: true });
            } else if (tab.records.length > 0) {
                state.replaceForCloud(uid, tab.records, [], stamp, true);
                tab.records = state.write(tab.records, { unsynced: true });
            } else {
                state.replaceForCloud(uid, tab.records, [], stamp, false);
            }
            return tab;
        },
        // 使用者修改：和 script.js 一樣原地修改 records 再 saveData
        add(r) { tab.records.push(r); tab.records = state.write(tab.records, { unsynced: true }); },
        remove(id) { tab.records = tab.records.filter((r) => r.id !== id); tab.records = state.write(tab.records, { unsynced: true }); },
        edit(id, patch) { Object.assign(tab.records.find((r) => r.id === id), patch); tab.records = state.write(tab.records, { unsynced: true }); },
        pull() { const p = state.pull(tab.records); tab.records = p.records; return p; },
        save({ during, uid = 'u' } = {}) {
            tab.records = state.pull(tab.records).records;
            const snapshot = clone(tab.records);
            const base = state.baseFor(uid) || [];
            const res = resolveCloudWrite({ data: world.cloud, knownStamp: state.getStamp(), base, snapshot, sanitize: clone });
            const stampMs = ++world.clock;
            world.cloud = { records: clone(res.written), version: res.version, lastUpdated: ts(stampMs) };
            if (during) during();
            const commit = state.commitCloudSave({ uid, snapshot, written: res.written, stamp: { version: res.version, updatedAt: stampMs }, records: tab.records });
            tab.records = commit.records;
            tab.last = { ...res, ...commit };
            return tab.last;
        },
    };
    return tab.load();
}

const loggedIn = (world) => newTab(world).login();

test('1. 兩分頁各自新增：先後存檔與再存一次，雲端、本機與兩分頁都有 X、Y', () => {
    for (const order of [['A', 'B'], ['B', 'A']]) {
        const w = makeWorld([rec(1)]);
        const tabs = { A: loggedIn(w), B: loggedIn(w) };
        tabs.A.add(rec(10));
        tabs.B.add(rec(20));
        tabs[order[0]].save();
        tabs[order[1]].save();
        tabs.A.save();
        tabs.B.save();
        tabs.A.pull(); tabs.B.pull();
        const want = [1, 10, 20];
        assert.deepEqual(idsOf(w.cloud.records), want, order + ' 雲端');
        assert.deepEqual(idsOf(w.lsRecords()), want, order + ' 本機');
        assert.deepEqual(idsOf(tabs.A.records), want, order + ' A');
        assert.deepEqual(idsOf(tabs.B.records), want, order + ' B');
        assert.deepEqual(idsOf(w.lsBase()), want, order + ' base');
        assert.equal(w.ls('ms.gacha.unsynced'), null, '已全部上傳，未上傳標記清掉');
        assert.equal(tabs.A.state.isDirty(tabs.A.records), false);
        assert.equal(tabs.B.state.isDirty(tabs.B.records), false);
    }
});

test('2a. 一邊刪除、一邊新增：刪除有同步、不復活', () => {
    for (const order of [['A', 'B'], ['B', 'A']]) {
        const w = makeWorld([rec(1), rec(2)]);
        const tabs = { A: loggedIn(w), B: loggedIn(w) };
        tabs.A.remove(1);
        tabs.B.add(rec(20));
        tabs[order[0]].save();
        tabs[order[1]].save();
        tabs.A.pull(); tabs.B.pull();
        assert.deepEqual(idsOf(w.cloud.records), [2, 20], order.join());
        assert.deepEqual(idsOf(tabs.A.records), [2, 20]);
        assert.deepEqual(idsOf(tabs.B.records), [2, 20]);
        assert.deepEqual(idsOf(w.lsRecords()), [2, 20]);
    }
});

test('2b. A 新增 X 已上傳、B 併入後 A 編輯 X，B 先存檔：不出現兩份 X', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w), B = loggedIn(w);
    A.add(rec(10, { notes: 'v1' }));
    A.save();
    B.pull();
    assert.deepEqual(idsOf(B.records), [1, 10]);
    A.edit(10, { notes: 'v2' });
    B.save();
    A.save();
    B.pull(); A.pull();
    for (const list of [w.cloud.records, A.records, B.records, w.lsRecords()]) {
        assert.deepEqual(idsOf(list), [1, 10]);
        assert.equal(list.find((r) => r.id === 10).notes, 'v2');
    }
});

test('2c. A 刪 X、B 先存檔：X 不復活', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w), B = loggedIn(w);
    A.add(rec(10));
    A.save();
    B.pull();
    A.remove(10);
    B.save();
    A.save();
    B.pull(); A.pull();
    assert.deepEqual(idsOf(w.cloud.records), [1]);
    assert.deepEqual(idsOf(A.records), [1]);
    assert.deepEqual(idsOf(B.records), [1]);
    assert.deepEqual(idsOf(w.lsRecords()), [1]);
});

test('3. 離線修改後重整：合併雲端新紀錄；兩分頁都離線新增也不遺失', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w);
    A.add(rec(10));
    A.remove(2);
    // 這段期間另一台裝置新增 30
    w.cloud = { records: [rec(1), rec(2), rec(30)], version: 2, lastUpdated: ts(2000) };
    const reloaded = newTab(w).login();
    assert.deepEqual(idsOf(reloaded.records), [1, 10, 30], '合併離線修改與雲端新紀錄');
    reloaded.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 10, 30]);

    const w2 = makeWorld([rec(1)]);
    const A2 = loggedIn(w2), B2 = loggedIn(w2);
    A2.add(rec(10));
    B2.add(rec(20));
    const C = newTab(w2).login();
    assert.deepEqual(idsOf(C.records), [1, 10, 20]);
    C.save();
    assert.deepEqual(idsOf(w2.cloud.records), [1, 10, 20]);
});

test('4. 舊格式只有 sync_base 陣列：可合併、刪除有效；連 base 都沒有則不合併', () => {
    const w = makeWorld([rec(1), rec(2), rec(30)], {
        gachaRecords: JSON.stringify([rec(2)]),          // 本機刪了 1
        'ms.gacha.last_uid': 'u',
        'ms.gacha.sync_base.u': JSON.stringify([rec(1), rec(2)]),
        'ms.gacha.unsynced': '1',
    });
    const t = newTab(w);
    assert.equal(t.state.getStamp(), null, '沒有 stamp 當 null');
    assert.notEqual(t.state.baseFor('u'), null);
    t.login();
    assert.deepEqual(idsOf(t.records), [2, 30], '刪除有效並合併雲端新增');
    t.save();
    assert.deepEqual(idsOf(w.cloud.records), [2, 30]);
    assert.ok(w.lsStamp(), '存檔後補上 stamp');

    // 沒有 stamp 時存檔一定走合併
    const w2 = makeWorld([rec(1)], {
        gachaRecords: JSON.stringify([rec(1), rec(5)]),
        'ms.gacha.last_uid': 'u',
        'ms.gacha.sync_base.u': JSON.stringify([rec(1)]),
    });
    const t2 = newTab(w2);
    const r = t2.save();
    assert.notEqual(r.merge, null, '沒有 stamp 一定合併');

    const w3 = makeWorld([rec(1)], { gachaRecords: JSON.stringify([rec(5)]), 'ms.gacha.last_uid': 'u' });
    const t3 = newTab(w3);
    assert.equal(t3.state.baseFor('u'), null, '沒有 base 不合併');
});

test('5. 未登入兩分頁各新增：本機兩筆都在，刪除會生效', () => {
    const w = makeWorld(null);
    const A = newTab(w), B = newTab(w);
    A.add(rec(10));
    B.add(rec(20));
    assert.deepEqual(idsOf(w.lsRecords()), [10, 20]);
    A.remove(10);
    assert.deepEqual(idsOf(w.lsRecords()), [20]);
    assert.deepEqual(idsOf(A.records), [20]);
    B.pull();
    assert.deepEqual(idsOf(B.records), [20]);
    assert.equal(w.ls('ms.gacha.unsynced'), '1');
    assert.equal(A.state.isDirty(A.records), true);
});

test('6. 別的分頁登出後又未登入新增：這分頁不把它當刪除、不寫本機與雲端、clear 不清新紀錄', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w), B = loggedIn(w);
    // B 登出：清空本機，之後未登入新增 99
    B.records = B.state.clear('u');
    B.add(rec(99));
    const lsBefore = w.ls('gachaRecords');
    assert.deepEqual(idsOf(w.lsRecords()), [99]);

    assert.equal(A.state.attached(), false);
    assert.equal(A.pull().changed, false, 'LS 的紀錄不屬於這個帳號，不併入也不當刪除');
    assert.deepEqual(idsOf(A.records), [1]);
    A.add(rec(10));
    assert.equal(w.ls('gachaRecords'), lsBefore, '不寫本機');
    assert.equal(A.state.isDirty(A.records), true, '看得出未上傳');
    const r = A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 10], '雲端沒有刪除任何東西');
    assert.equal(r.dirty, false);
    assert.equal(w.ls('gachaRecords'), lsBefore, '存檔後仍不寫本機');
    assert.equal(w.ls('ms.gacha.unsynced'), '1', 'B 的未上傳標記不被清掉');

    const left = A.state.clear('u');
    assert.deepEqual(idsOf(left), [99], 'clear 不清掉未登入的新紀錄');
    assert.deepEqual(idsOf(w.lsRecords()), [99]);
    assert.equal(B.state.isDirty(B.records), true);
});

test('7. LS owner 是別的帳號：baseFor 回傳 null', () => {
    const w = makeWorld([rec(1)], {
        gachaRecords: JSON.stringify([rec(5)]),
        'ms.gacha.last_uid': 'other',
        'ms.gacha.sync_base.other': JSON.stringify([rec(5)]),
        'ms.gacha.sync_stamp.other': JSON.stringify({ version: 3, updatedAt: 5 }),
    });
    const t = newTab(w);
    assert.equal(t.state.baseFor('u'), null);
    assert.deepEqual(idsOf(t.state.baseFor('other')), [5]);
    assert.deepEqual(t.state.getStamp(), { version: 3, updatedAt: 5 });
});

test('8. 交易期間另一分頁已存更新版本：base 不倒退、無遺失', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w), B = loggedIn(w);
    A.add(rec(10));
    const r = A.save({ during: () => { B.add(rec(20)); B.save(); } });
    assert.equal(w.lsStamp().version, 3, 'LS stamp 不倒退');
    assert.deepEqual(idsOf(w.lsBase()), [1, 10, 20], 'LS base 不倒退');
    assert.equal(A.state.getStamp().version, 3);
    assert.deepEqual(idsOf(A.records), [1, 10, 20]);
    assert.deepEqual(idsOf(w.cloud.records), [1, 10, 20]);
    assert.equal(r.dirty, false);
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 10, 20]);
});

test('9. records 寫入失敗不寫 base；base 寫入失敗不寫 stamp；LS 完全不可用時記憶體照常', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    A.add(rec(10));
    const baseRaw = w.ls('ms.gacha.sync_base.u'), stampRaw = w.ls('ms.gacha.sync_stamp.u');
    A.save({ during: () => { w.storage.failSet = (k) => k === 'gachaRecords'; } });
    assert.equal(w.ls('ms.gacha.sync_base.u'), baseRaw, 'records 寫失敗就不寫 base');
    assert.equal(w.ls('ms.gacha.sync_stamp.u'), stampRaw);
    assert.deepEqual(idsOf(A.state.baseFor('u')), [1, 10], '記憶體的 base 照常更新');
    w.storage.failSet = null;

    const w2 = makeWorld([rec(1)]);
    const B = loggedIn(w2);
    B.add(rec(10));
    const stamp2 = w2.ls('ms.gacha.sync_stamp.u');
    B.save({ during: () => { w2.storage.failSet = (k) => k === 'ms.gacha.sync_base.u'; } });
    assert.equal(w2.ls('ms.gacha.sync_stamp.u'), stamp2, 'base 寫失敗就不寫 stamp');

    const w3 = makeWorld([rec(1)]);
    w3.storage.broken = true;
    const C = newTab(w3);
    assert.deepEqual(C.records, []);
    C.login();
    C.add(rec(10));
    const r = C.save();
    assert.deepEqual(idsOf(C.records), [1, 10]);
    assert.deepEqual(idsOf(w3.cloud.records), [1, 10]);
    assert.equal(typeof r.dirty, 'boolean');
    assert.doesNotThrow(() => { C.state.isDirty(C.records); C.state.clear('u'); C.pull(); });
});

test('10. B1 回歸：舊邏輯會把 A 新增的 X 當成刪除，新邏輯不會', () => {
    // 舊邏輯：各分頁記憶體各自記 base 與 stamp，存檔直接用 LS 的 base 三方合併
    const S = [rec(1)], X = rec(10), Y = rec(20);
    const oldBaseAtB = [...S, X];            // A 已把 LS 的 base 改成 S+X
    const oldLocalAtB = [...S, Y];           // B 記憶體 S+Y
    const oldRemote = [...S, X];             // 雲端 S+X
    const oldResult = mergeRecords(oldBaseAtB, oldLocalAtB, oldRemote).records;
    assert.equal(oldResult.some((r) => r.id === 10), false, '舊邏輯重現：X 被當成刪除');

    const w = makeWorld(S);
    const A = loggedIn(w), B = loggedIn(w);
    A.add(X);
    A.save();
    B.add(Y);
    B.save();
    A.pull();
    assert.deepEqual(idsOf(w.cloud.records), [1, 10, 20]);
    assert.deepEqual(idsOf(w.lsRecords()), [1, 10, 20]);
    assert.deepEqual(idsOf(B.records), [1, 10, 20]);
    assert.deepEqual(idsOf(A.records), [1, 10, 20]);
});

test('匯出備份比對與 isDirty 基本行為', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    assert.equal(A.state.isDirty(A.records), false);
    A.add(rec(10));
    assert.equal(A.state.isDirty(A.records), true);
    assert.equal(A.state.alreadyExported(A.records), false);
    A.state.markExported(A.records);
    assert.equal(A.state.alreadyExported(A.records), true);
    A.add(rec(11));
    assert.equal(A.state.alreadyExported(A.records), false);
});

test('resolveCloudWrite：stamp 相同直接寫入，不同則三方合併', () => {
    const data = { records: [rec(1), rec(2)], version: 2, lastUpdated: ts(500) };
    const same = resolveCloudWrite({ data, knownStamp: { version: 2, updatedAt: 500 }, base: [rec(1)], snapshot: [rec(1), rec(3)], sanitize: clone });
    assert.equal(same.merge, null);
    assert.equal(same.version, 3);
    assert.deepEqual(idsOf(same.written), [1, 3]);
    const diff = resolveCloudWrite({ data, knownStamp: null, base: [rec(1)], snapshot: [rec(1), rec(3)], sanitize: clone });
    assert.notEqual(diff.merge, null);
    assert.deepEqual(idsOf(diff.written), [1, 2, 3]);
});

test('升級：舊版兩分頁留下「已同步但紀錄比 base 舊」時，載入不可當成刪除', () => {
    const r = (id) => ({ id, date: '2026-11-01', event: 'E', account: 'A' + id, pulls: 1, notes: '', tag: '' });
    const values = new Map(Object.entries({
        'ms.gacha.last_uid': 'u1', gachaRecords: JSON.stringify([r(1), r(3)]), 'ms.gacha.sync_base.u1': JSON.stringify([r(1), r(2)])
    }));
    const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
    const { createStore } = require('../storage.js');
    const { createTabState } = require('../sync.js');
    const t = createTabState({ store: createStore(() => storage, () => {}), sanitize: (l) => l });
    const local = JSON.parse(t.open());
    assert.equal(t.hasLocalEdits(local), false, '沒有未上傳標記：以雲端為準');
    assert.equal(t.isDirty(local), true, '登出時仍會備份');
    values.set('ms.gacha.unsynced', '1');
    assert.equal(t.hasLocalEdits(local), true);
});
