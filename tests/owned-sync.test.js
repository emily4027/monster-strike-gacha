const test = require('node:test');
const assert = require('node:assert/strict');
const O = require('../../monster-strike-toolbox/shared/owned.js');
const { createOwnedSync, pendingRecords, saveThenSync } = require('../owned-sync.js');
const { createStore } = require('../storage.js');

const record = (notes, fields = {}) => ({ id: 42, account: '主帳', tag: 'none', notes, ...fields });
const units = (data) => Object.values(data.units).flat();

function fixture(options = {}) {
    let sequence = 0;
    const stored = new Map();
    const storage = {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => {
            if (options.fail && key === O.LOCAL_KEY) throw new Error('容量不足');
            stored.set(key, value);
        }
    };
    const store = O.createLocalStore({ storage });
    const sync = createOwnedSync({
        owned: O, chooseAccount: () => ({ create: true }), confirmTrash: () => true,
        lookupCid: (name) => name === '亞森' ? 'c0012' : null,
        newId: (prefix) => O.makeId(prefix, (options.token || '') + ++sequence), now: () => 10, ...options
    });
    return { store, sync, records: createStore(() => storage) };
}

test('新增先儲存紀錄，再加入同名第 1、2 隻及查不到名冊的角色', async () => {
    const f = fixture();
    const entry = record('亞森、亞森、未知、無、11顆');
    await saveThenSync(() => {
        assert.equal(units(f.store.read()).length, 0);
        f.records.set('gachaRecords', JSON.stringify([entry]));
        return [entry];
    }, (after) => f.sync.apply(f.store, { after }));
    assert.deepEqual(JSON.parse(f.records.get('gachaRecords')), [entry]);
    assert.deepEqual(units(f.store.read()).map(({ name, cid, from }) => [name, cid, from]), [
        ['亞森', 'c0012', { rid: '42', name: '亞森', k: 1 }],
        ['亞森', 'c0012', { rid: '42', name: '亞森', k: 2 }],
        ['未知', null, { rid: '42', name: '未知', k: 1 }]
    ]);
});

test('重跑與兩分頁同時加入相同來源只建一次，寶珠略過', async () => {
    const f = fixture();
    const other = fixture({ token: 'other' });
    const after = [record('亞森*2'), record('寶珠*10', { id: 43, tag: 'orb' })];
    await Promise.all([f.sync.apply(f.store, { after }), other.sync.apply(f.store, { after })]);
    await f.sync.apply(f.store, { after });
    assert.equal(f.store.read().accounts.length, 1);
    assert.equal(units(f.store.read()).length, 2);
});

for (const confirmed of [true, false]) {
    test('刪除紀錄後依確認結果處理角色：' + confirmed, async () => {
        const counts = [];
        const f = fixture({ confirmTrash: (n) => { counts.push(n); return confirmed; } });
        const before = [record('亞森*2')];
        await f.sync.apply(f.store, { after: before });
        await f.sync.apply(f.store, { before, after: [] });
        assert.deepEqual(counts, [2]);
        assert.deepEqual(units(f.store.read()).map(({ state }) => state), Array(2).fill(confirmed ? 'trashed' : 'owned'));
    });
}

test('編輯紀錄時保留原來的角色，只詢問減少的角色並加入新增角色', async () => {
    const f = fixture();
    const before = [record('亞森*2')];
    await f.sync.apply(f.store, { after: before });
    await f.sync.apply(f.store, { before, after: [record('亞森、尼奧')] });
    assert.deepEqual(units(f.store.read()).map(({ from, state }) => [from.name, from.k, state]), [
        ['亞森', 1, 'owned'], ['亞森', 2, 'trashed'], ['尼奧', 1, 'owned']
    ]);
    await f.sync.apply(f.store, { after: before });
    assert.equal(units(f.store.read()).length, 3);
});

test('第一次選既有帳號，改名後更新對應且維持持有帳號名稱', async () => {
    const choices = [];
    const f = fixture({ chooseAccount: (name, accounts) => {
        choices.push(name);
        return { accountId: accounts[0].id };
    } });
    await f.store.update((data) => O.addAccount(data, { id: 'a_existing', name: '第一個帳號', now: 1 }));
    const before = [record('亞森')];
    await f.sync.apply(f.store, { after: before });
    await f.sync.apply(f.store, {
        before, after: [record('亞森、尼奧', { account: '主帳改名' })],
        rename: { oldName: '主帳', newName: '主帳改名', keepOld: false }
    });
    assert.deepEqual(choices, ['主帳']);
    assert.deepEqual(f.store.read().accounts[0], {
        id: 'a_existing', name: '第一個帳號', gachaNames: ['主帳改名'], order: 0, state: 'owned', updatedAt: 10
    });
    assert.equal(f.store.read().units.a_existing.length, 2);
});

test('持有清單寫入失敗，抽卡紀錄仍保存且可補加入', async () => {
    const f = fixture({ fail: true });
    const entry = record('亞森');
    await assert.rejects(saveThenSync(() => {
        f.records.set('gachaRecords', JSON.stringify([entry]));
        return [entry];
    }, (after) => f.sync.apply(f.store, { after })), /容量不足/);
    assert.deepEqual(JSON.parse(f.records.get('gachaRecords')), [entry]);
    assert.deepEqual(pendingRecords([entry], f.store.read()), [entry]);
});

test('舊紀錄一次加入可重跑，取消某帳號時只保留該帳號的待加入', async () => {
    const f = fixture({ chooseAccount: (name) => name === '先略過' ? null : { create: true } });
    const old = [record('亞森*2'), record('尼奧', { id: 43 }), record('亞森', { id: 44, account: '先略過' })];
    await f.sync.apply(f.store, { after: old });
    await f.sync.apply(f.store, { after: old });
    assert.deepEqual(pendingRecords(old, f.store.read()), [old[2]]);
    assert.deepEqual(f.store.read().accounts[0].gachaNames, ['主帳']);
    assert.equal(units(f.store.read()).length, 3);
});

test('在單筆編輯中另取帳號名時，其他仍用舊名的紀錄保留帳號對應', async () => {
    const f = fixture();
    const before = [record('亞森')];
    await f.sync.apply(f.store, { after: before });
    await f.sync.apply(f.store, {
        before, after: [record('亞森', { account: '主帳改名' })],
        rename: { oldName: '主帳', newName: '主帳改名', keepOld: true }
    });
    assert.deepEqual(f.store.read().accounts[0].gachaNames, ['主帳', '主帳改名']);
});

test('異常的大量角色先保留待加入，持有清單不寫入半筆', async () => {
    const f = fixture();
    const entry = record('亞森*99999999');
    await assert.rejects(f.sync.apply(f.store, { after: [entry] }), /角色數量過大/);
    assert.equal(f.store.read().accounts.length, 0);
    assert.deepEqual(pendingRecords([entry], f.store.read()), [entry]);
});

test('抽卡紀錄未存成功時略過持有清單更新', () => {
    let called = false;
    saveThenSync(() => null, () => { called = true; });
    assert.equal(called, false);
});
