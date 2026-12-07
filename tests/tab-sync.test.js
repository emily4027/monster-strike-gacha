// 執行：node --test tests/
// 同一瀏覽器多分頁共用 localStorage 時的同步狀態 (sync.js 的 createTabState)
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../storage.js');
const { createTabState, resolveCloudLoad, resolveCloudWrite, cloudStampOf, sameRecordSet, mergeRecords, newDuplicateSlots, duplicateSlotsText } = require('../sync.js');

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
                const cloudClean = clone(cloudRecords);
                tab.loaded = resolveCloudLoad({
                    local: clone(tab.records), base: oldBase, cloud: cloudClean,
                    hasEdits: state.hasLocalEdits(tab.records), pendingEmpty: state.isPendingEmpty(tab.records)
                });
                const records = clone(tab.loaded.records);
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
        clearAll() { tab.records = []; tab.records = state.write(tab.records, { unsynced: true }); },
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

test('雲端取消改名可還原已上傳的編輯，也保留其他紀錄的修改', () => {
    const before = rec(1, { notes: '舊名' });
    const edited = { ...before, notes: '新名' };
    const other = rec(2, { pulls: 20 });
    const options = {
        knownStamp: { version: 2, updatedAt: 500 },
        base: [before, rec(2)], snapshot: [before, rec(2)], sanitize: clone,
        rollbacks: [{ before, edited, cloudBefore: before }]
    };
    for (const latest of [before, edited]) {
        const result = resolveCloudWrite({ ...options, data: { records: [latest, other], version: 3, lastUpdated: ts(600) } });
        assert.ok(sameRecordSet(result.written, [before, other]));
        assert.deepEqual(result.rollbackConflicts, []);
        assert.equal(result.version, 4);
    }
});

test('雲端取消改名遇到較新的抽數或刪除時，保留雲端版本並回報衝突', () => {
    const cloudBefore = rec(1, { notes: '最初名稱' });
    const before = { ...cloudBefore, notes: '舊名' };
    const edited = { ...before, notes: '新名' };
    const options = {
        knownStamp: { version: 2, updatedAt: 500 },
        base: [edited], snapshot: [before], sanitize: clone,
        rollbacks: [{ before, edited, cloudBefore }]
    };
    for (const latest of [[{ ...edited, pulls: 25 }], []]) {
        const result = resolveCloudWrite({ ...options, data: { records: latest, version: 3, lastUpdated: ts(600) } });
        assert.deepEqual(result.written, latest);
        assert.deepEqual(result.rollbackConflicts, [before.id]);
    }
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

// ---------- H03：離線刪到零筆 ----------
const emptiedKey = 'ms.gacha.emptied';
const markOf = (w, uid = 'u') => uid + '|' + (w.ls('ms.gacha.sync_stamp.' + uid) || '');
const ownedBy = (uid, o) => ({ 'ms.gacha.last_uid': uid, ...o });

test('H03：離線刪光、關頁、重新登入：刪除同步到雲端，不回來', () => {
    for (const how of ['clearAll', 'remove']) {
        const w = makeWorld([rec(1), rec(2)]);
        const A = loggedIn(w);
        if (how === 'clearAll') A.clearAll(); else { A.remove(1); A.remove(2); }
        assert.equal(w.ls(emptiedKey), markOf(w));
        const R = newTab(w);
        assert.equal(R.state.isPendingEmpty(R.records), true);
        R.login();
        assert.deepEqual(R.records, [], how);
        assert.equal(R.loaded.emptied, true);
        assert.equal(R.loaded.changes, 2);
        assert.equal(w.ls(emptiedKey), markOf(w), '還沒上傳，記號留著');
        const again = newTab(w).login();
        assert.deepEqual(again.records, [], '上傳前再重整一次也一樣');
        again.save();
        assert.deepEqual(w.cloud.records, []);
        assert.equal(w.ls(emptiedKey), null, '上傳後清掉記號');
        assert.equal(w.ls('ms.gacha.unsynced'), null);
    }
});

test('H03：刪光期間別台新增或修改的紀錄保留', () => {
    const w = makeWorld([rec(1), rec(2)]);
    loggedIn(w).clearAll();
    w.cloud = { records: [rec(1), rec(2, { pulls: 99 }), rec(30)], version: 2, lastUpdated: ts(2000) };
    const R = newTab(w).login();
    assert.deepEqual(idsOf(R.records), [2, 30]);
    assert.equal(w.ls(emptiedKey), null, '還有紀錄，不是刪光');
    R.save();
    assert.deepEqual(idsOf(w.cloud.records), [2, 30]);
});

test('H03：刪光後同一分頁重新載入雲端 (沒重整) 也會同步', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    A.remove(1);
    A.login();
    assert.deepEqual(A.records, []);
    A.save();
    assert.deepEqual(w.cloud.records, []);
});

test('H03：刪光已同步後別台新增：載入雲端，不當成刪除', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    A.clearAll();
    A.save();
    w.cloud = { records: [rec(5)], version: 3, lastUpdated: ts(5000) };
    A.login();
    assert.deepEqual(idsOf(A.records), [5]);
    assert.deepEqual(idsOf(newTab(w).login().records), [5]);
});

test('H03 不可誤判：全新裝置', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = newTab(w);
    assert.equal(A.state.isPendingEmpty(A.records), false);
    A.login();
    assert.deepEqual(idsOf(A.records), [1, 2]);
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 2]);
});

test('H03 不可誤判：未登入時新增又刪光 (沒有基準)', () => {
    const w = makeWorld([rec(1)]);
    const A = newTab(w);
    A.add(rec(9));
    A.remove(9);
    assert.equal(w.ls(emptiedKey), null);
    assert.deepEqual(idsOf(newTab(w).login().records), [1]);
    A.load().login();
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1]);
});

test('H03 不可誤判：有記號但沒有基準、基準壞掉或基準是空的', () => {
    for (const base of [null, '{bad', '{}', '[]']) {
        const init = ownedBy('u', { gachaRecords: '[]', 'ms.gacha.unsynced': '1', [emptiedKey]: 'u|' });
        if (base !== null) init['ms.gacha.sync_base.u'] = base;
        const w = makeWorld([rec(1)], init);
        const A = newTab(w).login();
        assert.deepEqual(idsOf(A.records), [1], String(base));
        A.save();
        assert.deepEqual(idsOf(w.cloud.records), [1]);
    }
});

test('H03 不可誤判：空清單加未上傳，但沒有刪光記號 (舊版留下)', () => {
    const w = makeWorld([rec(1), rec(2)], ownedBy('u', {
        gachaRecords: '[]', 'ms.gacha.unsynced': '1',
        'ms.gacha.sync_base.u': JSON.stringify([rec(1), rec(2)]),
        'ms.gacha.sync_stamp.u': JSON.stringify({ version: 1, updatedAt: 1000 }),
    }));
    const A = newTab(w).login();
    assert.deepEqual(idsOf(A.records), [1, 2]);
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 2]);
});

test('H03 不可誤判：記號是別的帳號的；刪光沒上傳就改登入別的帳號', () => {
    const w = makeWorld([rec(1)], ownedBy('u', {
        gachaRecords: '[]', 'ms.gacha.unsynced': '1', [emptiedKey]: 'other|',
        'ms.gacha.sync_base.u': JSON.stringify([rec(1)]),
    }));
    assert.deepEqual(idsOf(newTab(w).login().records), [1]);

    const w2 = makeWorld([rec(1)]);
    loggedIn(w2).clearAll();
    w2.cloud = { records: [rec(7)], version: 4, lastUpdated: ts(4000) };
    const V = newTab(w2).login('v');
    assert.deepEqual(idsOf(V.records), [7]);
    assert.equal(w2.ls(emptiedKey), null);
    V.save({ uid: 'v' });
    assert.deepEqual(idsOf(w2.cloud.records), [7]);
});

test('H03 不可誤判：本機紀錄不見或壞掉；登入前又新增也不會讓雲端被刪', () => {
    for (const raw of [null, '{bad', '{"a":1}', '']) {
        for (const addFirst of [false, true]) {
            const init = ownedBy('u', {
                'ms.gacha.unsynced': '1', [emptiedKey]: 'u|' + JSON.stringify({ version: 1, updatedAt: 1000 }),
                'ms.gacha.sync_base.u': JSON.stringify([rec(1), rec(2)]),
                'ms.gacha.sync_stamp.u': JSON.stringify({ version: 1, updatedAt: 1000 }),
            });
            if (raw !== null) init.gachaRecords = raw;
            const w = makeWorld([rec(1), rec(2)], init);
            const A = newTab(w);
            assert.equal(A.state.getOwner(), null);
            assert.equal(w.ls('gachaRecords'), raw, '不動原內容');
            if (addFirst) A.add(rec(9));
            A.login();
            assert.deepEqual(idsOf(A.records), [1, 2]);
            if (addFirst) assert.deepEqual(idsOf(A.loaded.unsyncedLocal), [9], '交給呼叫端備份');
            A.save();
            assert.deepEqual(idsOf(w.cloud.records), [1, 2], String(raw));
        }
    }
});

test('H03 不可誤判：本機紀錄不見時開新分頁，原本正常的分頁不會被刪光', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w);
    w.storage.values.delete('gachaRecords');
    newTab(w);
    assert.equal(A.pull().changed, false);
    A.add(rec(3));
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1, 2, 3]);
});

test('H03 不可誤判：登出 / 登入失效清掉本機後重新登入 (含刪光還沒上傳)', () => {
    for (const pendingEmpty of [false, true]) {
        const w = makeWorld([rec(1), rec(2)]);
        const A = loggedIn(w), B = loggedIn(w);
        if (pendingEmpty) { A.clearAll(); assert.equal(A.state.isPendingEmpty(A.records), true, '登出前要備份'); }
        A.records = A.state.clear('u');
        assert.equal(w.ls(emptiedKey), null);
        B.records = B.state.clear('u');
        A.login();
        assert.deepEqual(idsOf(A.records), [1, 2]);
        B.login();
        assert.deepEqual(idsOf(B.records), [1, 2]);
        A.save(); B.save();
        assert.deepEqual(idsOf(w.cloud.records), [1, 2]);
    }
});

test('H03 不可誤判：未登入 (登入失效) 時初始化只清本機，登入後載入雲端', () => {
    const w = makeWorld([rec(1)]);
    loggedIn(w);
    const A = newTab(w);
    A.records = A.state.clear(A.state.getOwner());   // script.js 的初始化按鈕 (未登入、本機有擁有者)
    A.login();
    assert.deepEqual(idsOf(A.records), [1]);
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [1]);
});

test('H03 不可誤判：deleteAll: false (載入內容全部無效的檔案) 不留記號', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    A.records = A.state.write([], { unsynced: true, deleteAll: false });
    assert.equal(w.ls(emptiedKey), null);
    assert.deepEqual(idsOf(newTab(w).login().records), [1]);
});

test('H03：刪光後又新增就取消記號，刪除照樣同步', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w);
    A.clearAll();
    A.add(rec(9));
    assert.equal(w.ls(emptiedKey), null);
    assert.deepEqual(idsOf(newTab(w).login().records), [9]);
});

test('H03：兩分頁一邊刪光、另一邊新增：保留新增、記號取消', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w), B = loggedIn(w);
    A.clearAll();
    B.pull();
    assert.deepEqual(B.records, []);
    assert.equal(B.state.isPendingEmpty(B.records), true, '別的分頁也看得到');
    B.add(rec(9));
    assert.equal(w.ls(emptiedKey), null);
    A.pull();
    assert.deepEqual(idsOf(A.records), [9]);
    assert.equal(A.state.isPendingEmpty(A.records), false);
    A.save();
    assert.deepEqual(idsOf(w.cloud.records), [9]);
});

test('H03：上傳途中刪光，重整後仍會同步', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w);
    A.edit(1, { pulls: 50 });
    A.save({ during: () => A.clearAll() });
    assert.deepEqual(A.records, []);
    assert.equal(w.ls(emptiedKey), markOf(w));
    const R = newTab(w).login();
    assert.deepEqual(R.records, []);
    R.save();
    assert.deepEqual(w.cloud.records, []);
});

test('H03：脫鉤的分頁刪光看得出要備份，重新接回後以雲端為準', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w), B = loggedIn(w);
    B.records = B.state.clear('u');
    A.clearAll();
    assert.equal(A.state.isPendingEmpty(A.records), true);
    assert.equal(w.ls(emptiedKey), null, '不寫本機');
    A.load();
    assert.equal(A.state.isPendingEmpty(A.records), false);
    A.login();
    assert.deepEqual(idsOf(A.records), [1]);
});

test('H03：記號寫不進去時，重整後以雲端為準，不會出錯', () => {
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    w.storage.failSet = (k) => k === emptiedKey;
    A.clearAll();
    assert.equal(A.state.isPendingEmpty(A.records), true, '這個分頁記得');
    assert.deepEqual(idsOf(newTab(w).login().records), [1]);
});

test('H03 不可誤判：殘留的舊記號 (雲端版本對不上) 不算數', () => {
    const init = (mark) => ownedBy('u', {
        gachaRecords: '[]', 'ms.gacha.unsynced': '1', [emptiedKey]: mark,
        'ms.gacha.sync_base.u': JSON.stringify([rec(1)]),
        'ms.gacha.sync_stamp.u': JSON.stringify({ version: 1, updatedAt: 1000 }),
    });
    const stale = makeWorld([rec(1)], init('u|' + JSON.stringify({ version: 0, updatedAt: 500 })));
    assert.deepEqual(idsOf(newTab(stale).login().records), [1]);
    const fresh = makeWorld([rec(1)], init('u|' + JSON.stringify({ version: 1, updatedAt: 1000 })));
    assert.deepEqual(newTab(fresh).login().records, [], '版本相符才算');
});

test('H03：一個分頁上傳途中，另一個分頁刪光：記號跟著新版本，重整後仍會同步', () => {
    const w = makeWorld([rec(1), rec(2)]);
    const A = loggedIn(w), B = loggedIn(w);
    A.edit(1, { pulls: 50 });
    B.pull();
    A.save({ during: () => B.clearAll() });
    assert.deepEqual(A.records, []);
    assert.equal(w.ls(emptiedKey), markOf(w));
    const R = newTab(w).login();
    assert.deepEqual(R.records, []);
    R.save();
    assert.deepEqual(w.cloud.records, []);
});

// ---------- H05：兩裝置同日、同活動、同帳號 ----------
test('H05：兩裝置各記同一場：兩筆都留、id 不變，合併時只提示一次', () => {
    const slot = { date: '2026-11-30', event: 'E 活動', account: 'A 帳號' };
    const w = makeWorld([rec(1)]);
    const A = loggedIn(w);
    A.add(rec(10, { ...slot, pulls: 10 }));
    w.cloud = { records: [rec(1), rec(20, { ...slot, pulls: 20 })], version: 2, lastUpdated: ts(2000) };
    const before = clone(A.records);
    A.save();
    assert.deepEqual(idsOf(A.records), [1, 10, 20]);
    const dup = newDuplicateSlots(before, A.records);
    assert.deepEqual(dup, [{ ...slot, count: 2 }]);
    assert.match(duplicateSlotsText(dup), /2026-11-30「E 活動」A 帳號 有 2 筆/);

    const before2 = clone(A.records);
    w.cloud = { records: [...clone(w.cloud.records), rec(40)], version: 4, lastUpdated: ts(9000) };
    A.edit(1, { pulls: 5 });
    A.save();
    assert.deepEqual(idsOf(A.records), [1, 10, 20, 40]);
    assert.deepEqual(newDuplicateSlots(before2, A.records), [], '同一組之後再合併也不提示');
});

test('H05：另一台之後載入時提示一次；沒有重複就沒有文字', () => {
    const slot = { date: '2026-11-30', event: 'E', account: 'A' };
    const mine = [rec(20, slot)], both = [rec(20, slot), rec(10, slot)];
    assert.equal(newDuplicateSlots(mine, both).length, 1);
    assert.equal(newDuplicateSlots(both, both).length, 0);
    assert.equal(newDuplicateSlots(both, [...both, rec(30, slot)])[0].count, 3, '再多一筆才又提示');
    assert.equal(newDuplicateSlots(both, mine).length, 0);
    assert.equal(newDuplicateSlots([], [rec(1), rec(2)]).length, 0);
    assert.equal(duplicateSlotsText([]), '');
    const many = [1, 2, 3, 4, 5].map((n) => ({ date: 'd', event: 'E' + n, account: 'A', count: 2 }));
    assert.match(duplicateSlotsText(many), /另有 2 場/);
});
