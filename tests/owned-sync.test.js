const test = require('node:test');
const assert = require('node:assert/strict');
const O = require('../../monster-strike-toolbox/shared/owned.js');
const { createOwnedSync, detectRename, pendingRecords, saveThenSync } = require('../owned-sync.js');
const { createStore } = require('../storage.js');

const record = (notes, fields = {}) => ({ id: 42, account: '主帳', tag: 'none', notes, ...fields });
const units = (data) => Object.values(data.units).flat();

test('改名偵測先套名稱修正，只接受同筆紀錄一增一減且隻數相同', () => {
    const fix = (name) => name === '錯名' ? '舊名' : name;
    assert.deepEqual(detectRename(record('舊名、錯名、亞森'), record('亞森*3'), fix), {
        rid: '42', oldName: '舊名', newName: '亞森', count: 2, remaining: 0, oldText: '舊名', newText: '亞森'
    });
    assert.equal(detectRename(record('錯名'), record('舊名'), fix), null);
    assert.equal(detectRename(record('舊名*2'), record('亞森')), null);
    assert.equal(detectRename(record('舊名、尼奧'), record('亞森*2')), null);
    assert.equal(detectRename(record('舊名*2'), record('亞森、尼奧')), null);
    assert.equal(detectRename(record('舊名'), record('亞森', { id: 43 })), null);
    assert.equal(detectRename(record('舊名'), record('亞森', { tag: 'orb' })), null);
});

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
        assert.equal(counts.length, 1);
        assert.match(counts[0], /2 隻.*\n亞森、亞森\n持有帳號.*主帳/);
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

test('同意同步改名會接續新來源序號，保留其他帳號的角色、註記與垃圾桶狀態', async () => {
    const fix = (name) => name === '錯名' ? '舊名' : name;
    const f = fixture({
        confirmRename: () => true, renameName: fix,
        confirmTrash: () => assert.fail('改名不應詢問垃圾桶')
    });
    let base = O.addAccount(O.emptyRoster(), { id: 'a_main', name: '主帳', now: 1 });
    base = O.addAccount(base, { id: 'a_sub', name: '副帳', now: 1 });
    for (const [accountId, id, name, k] of [
        ['a_main', 'u_old1', '舊名', 1], ['a_sub', 'u_old2', '錯名', 1], ['a_main', 'u_target', '亞森', 8]
    ]) {
        base = O.addGachaUnits(base, accountId, [{ id, name, cid: null, from: { rid: '42', name, k } }], 2);
    }
    base = O.trashUnit(O.setUnitTags(base, 'a_sub', 'u_old2', ['同族'], 3), 'a_sub', 'u_old2', 4);
    await f.store.update(() => base);
    const change = { before: [record('舊名*2、亞森')], after: [record('亞森*3')], editedRecordId: 42 };
    await f.sync.apply(f.store, change);
    const result = f.store.read();
    await f.sync.apply(f.store, { ...change, before: change.after });
    assert.deepEqual(f.store.read(), result);
    assert.deepEqual(units(result).map(({ id, name, cid, state, tags, from }) => [id, name, cid, state, tags, from.k]), [
        ['u_old1', '亞森', 'c0012', 'owned', [], 9],
        ['u_target', '亞森', null, 'owned', [], 8],
        ['u_old2', '亞森', 'c0012', 'trashed', ['同族'], 10]
    ]);
    assert.deepEqual(pendingRecords(change.after, result), []);
});

test('部分改名只改減少的角色，選擇不同角色時沿用垃圾桶與新增流程', async () => {
    for (const accepted of [true, false]) {
        let trashPrompts = 0;
        const f = fixture({
            confirmRename: () => accepted, confirmTrash: () => { trashPrompts++; return true; }
        });
        const before = [record('舊名*2')];
        const after = [record('舊名、亞森')];
        await f.sync.apply(f.store, { after: before });
        const original = units(f.store.read());
        await f.sync.apply(f.store, { before, after, editedRecordId: 42 });
        const result = units(f.store.read());
        assert.deepEqual(result[0], original[0]);
        assert.equal(result[1].id, original[1].id);
        assert.equal(result[1].name, accepted ? '亞森' : '舊名');
        assert.equal(result[1].state, accepted ? 'owned' : 'trashed');
        assert.equal(result.length, accepted ? 2 : 3);
        assert.equal(trashPrompts, accepted ? 0 : 1);
        assert.deepEqual(pendingRecords(after, f.store.read()), []);
    }
});

test('舊名全數改名時，只改紀錄對應的兩隻，保留額外的垃圾桶角色', async () => {
    const f = fixture({ confirmRename: () => true });
    await f.sync.apply(f.store, { after: [record('舊名*3')] });
    const accountId = f.store.read().accounts[0].id;
    const first = units(f.store.read())[0];
    await f.store.update((data) => O.trashUnit(data, accountId, first.id, 3));
    const extra = units(f.store.read())[0];
    await f.sync.apply(f.store, { before: [record('舊名*2')], after: [record('新名*2')], editedRecordId: 42 });
    const result = units(f.store.read());
    assert.equal(result.length, 3);
    assert.deepEqual(result[0], extra);
    assert.deepEqual(result.slice(1).map(({ name, state, from }) => [name, state, from.name, from.k]), [
        ['新名', 'owned', '新名', 1], ['新名', 'owned', '新名', 2]
    ]);
});

test('持有清單沒有同一筆紀錄的舊名角色時，不詢問改名並照常新增', async () => {
    const f = fixture({ confirmRename: () => assert.fail('沒有對應角色不應詢問改名') });
    await f.sync.apply(f.store, { after: [record('舊名', { id: 43 }), record('別的角色')] });
    await f.sync.apply(f.store, { before: [record('舊名')], after: [record('新名')], editedRecordId: 42 });
    assert.deepEqual(units(f.store.read()).map(({ from }) => [from.rid, from.name]), [
        ['43', '舊名'], ['42', '別的角色'], ['42', '新名']
    ]);
});

test('已有同一修正名稱時接續來源序號，寫入這次增加的原名', async () => {
    const fix = (name) => name === '新別名' ? '亞森' : name;
    const f = fixture({ confirmRename: () => true, renameName: fix });
    const before = [record('舊名、亞森*2')];
    await f.sync.apply(f.store, { after: before });
    const after = [record('亞森*2、新別名')];
    await f.sync.apply(f.store, { before, after, editedRecordId: 42 });
    const result = units(f.store.read()).find(({ name }) => name === '新別名');
    assert.equal(result.cid, 'c0012');
    assert.deepEqual(result.from, { rid: '42', name: '新別名', k: 3 });
    assert.deepEqual(pendingRecords(after, f.store.read(), fix), []);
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
        accountChange: { id: 42, oldName: '主帳', newName: '主帳改名', oldNameStillUsed: false, targetExists: false }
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

test('在單筆編輯中另取帳號名，舊名仍有紀錄就詢問新帳號對應', async () => {
    const choices = [];
    const f = fixture({ chooseAccount: (name) => { choices.push(name); return { create: true }; } });
    const before = [record('亞森')];
    await f.sync.apply(f.store, { after: before });
    await f.sync.apply(f.store, {
        before, after: [record('亞森', { account: '主帳改名' })],
        accountChange: { id: 42, oldName: '主帳', newName: '主帳改名', oldNameStillUsed: true, targetExists: false }
    });
    assert.deepEqual(choices, ['主帳', '主帳改名']);
    assert.deepEqual(f.store.read().accounts.map(({ gachaNames }) => gachaNames), [['主帳'], ['主帳改名']]);
    assert.equal(units(f.store.read()).length, 1);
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

test('舊名合併後依角色數量比對，補建從最大序號接續', async () => {
    const renameName = (name) => ['舊甲', '舊乙'].includes(name) ? '新角' : name;
    const f = fixture({ renameName });
    let data = O.addAccount(O.emptyRoster(), { id: 'a_old', name: '原持有帳號', now: 1 });
    data = O.addGachaUnits(data, 'a_old', ['舊甲', '舊乙'].map((name, i) => ({
        id: 'u_old' + i, name, cid: null, from: { rid: '42', name, k: 5 }
    })), 2);
    await f.store.update(() => data);
    const before = [record('新角*2')];
    assert.deepEqual(pendingRecords(before, data, renameName), []);
    await f.sync.apply(f.store, { after: before });
    assert.deepEqual(f.store.read(), data);
    await f.sync.apply(f.store, { before, after: [record('新角*3')] });
    assert.deepEqual(units(f.store.read()).map(({ name, from }) => [name, from.name, from.k]), [
        ['舊甲', '舊甲', 5], ['舊乙', '舊乙', 5], ['新角', '新角', 6]
    ]);
});

test('改回原數量會逐隻還原同來源的角色，保留識別字與註記', async () => {
    const f = fixture();
    const full = [record('亞森*3')];
    const reduced = [record('亞森')];
    const partial = [record('亞森*2')];
    await f.sync.apply(f.store, { after: full });
    const accountId = f.store.read().accounts[0].id;
    const { id } = units(f.store.read())[1];
    await f.store.update((data) => O.setUnitTags(data, accountId, id, ['同族'], 10));
    const original = units(f.store.read());
    await f.sync.apply(f.store, { before: full, after: reduced });
    assert.deepEqual(units(f.store.read()).map(({ state }) => state), ['owned', 'trashed', 'trashed']);
    await f.sync.apply(f.store, { before: reduced, after: partial });
    assert.deepEqual(units(f.store.read()).map(({ state }) => state), ['owned', 'owned', 'trashed']);
    await f.sync.apply(f.store, { before: partial, after: full });
    assert.deepEqual(units(f.store.read()), original);
    const empty = [record('無')];
    await f.sync.apply(f.store, { before: full, after: empty });
    assert.ok(units(f.store.read()).every(({ state }) => state === 'trashed'));
    await f.sync.apply(f.store, { before: empty, after: full });
    assert.deepEqual(units(f.store.read()), original);
});

test('同名對應依持有數量、order、id 決定，排除垃圾桶帳號及角色', async () => {
    const f = fixture({ chooseAccount: () => assert.fail('已有對應') });
    let data = O.emptyRoster();
    for (const id of ['a_empty', 'a_z', 'a_b', 'a_a']) {
        data = O.addAccount(data, { id, name: id, now: 1 });
        data.accounts.at(-1).gachaNames = ['主帳'];
        data = O.addUnit(data, id, { id: 'u_' + id, name: '舊角色', now: 2 });
    }
    data.units.a_empty[0].state = 'trashed';
    data.accounts.at(-1).order = 2;
    await f.store.update(() => data);
    await f.sync.apply(f.store, { after: [record('亞森')] });
    assert.deepEqual(f.store.read().units.a_z.map(({ name }) => name), ['舊角色', '亞森']);
    await f.store.update((latest) => O.trashAccount(latest, 'a_z', 3));
    await f.sync.apply(f.store, { after: [record('尼奧', { id: 43 })] });
    assert.deepEqual(f.store.read().units.a_a.map(({ name }) => name), ['舊角色', '尼奧']);
});

test('排除抽卡描述及問號，保留帶數字或含相同字的角色名', async () => {
    const f = fixture();
    await f.sync.apply(f.store, {
        after: [record('10連、１０連、N連、保底、石、50石、？？…、?、??抽、無、2B、石田雨龍、寶石、尼奧')]
    });
    assert.deepEqual(units(f.store.read()).map(({ name }) => name), ['2B', '石田雨龍', '寶石', '尼奧']);
});

test('先略過後，同帳號自動加入不重問，按一次加入才再問', async () => {
    const choices = [];
    const f = fixture({ chooseAccount: (name) => {
        choices.push(name);
        return choices.length === 1 ? null : { create: true };
    } });
    const first = record('亞森');
    const second = record('尼奧', { id: 43 });
    await f.sync.apply(f.store, { after: [first] });
    await f.sync.apply(f.store, { after: [second] });
    assert.deepEqual(choices, ['主帳']);
    assert.deepEqual(pendingRecords([first, second], f.store.read()), [first, second]);
    await f.sync.apply(f.store, { after: [first, second], manual: true });
    assert.deepEqual(choices, ['主帳', '主帳']);
    assert.deepEqual(pendingRecords([first, second], f.store.read()), []);
});

test('刪光確認最多列五隻角色及總數，並列持有帳號名稱', async () => {
    const f = fixture({ confirmTrash: (message) => {
        assert.match(message, /亞森、貝塔、伽瑪、德爾塔、艾普西隆等 6 隻/);
        assert.doesNotMatch(message, /澤塔/);
        assert.match(message, /持有帳號.*主帳.*副帳/);
        return false;
    } });
    const before = [record('亞森、貝塔、伽瑪、德爾塔、艾普西隆'), record('澤塔', { id: 43, account: '副帳' })];
    await f.sync.apply(f.store, { after: before });
    await f.sync.apply(f.store, { before, add: false });
    assert.ok(units(f.store.read()).every(({ state }) => state === 'owned'));
});


function pageFixture(initial, held, { file, fixes, signedIn = false } = {}) {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const pools = require('../../monster-strike-gacha-data/pools.js');
    const writes = [];
    const prompts = [];
    const elements = new Map();
    const storage = new Map([[O.LOCAL_KEY, JSON.stringify(held)], ['gachaRecords', JSON.stringify(initial)]]);
    let cloudData = { records: initial, version: 1 };
    let dialogs = 0;
    let sequence = 0;
    const document = {
        addEventListener(event, listener) { listener(); },
        querySelector: () => ({}),
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, {
                style: {}, options: [], classList: { add() {}, remove() {} },
                closest: () => ({ style: {} }),
                replaceChildren(...options) { this.value = options[0].value; },
                addEventListener(event, listener) { this[event] = listener; },
                showModal() { dialogs++; }
            });
            return elements.get(id);
        }
    };
    const context = vm.createContext({
        document, MSOwned: O, CharacterPools: pools,
        GachaOwnedSync: require('../owned-sync.js'), GachaNotes: require('../notes.js'),
        GachaStorage: require('../storage.js'),
        GachaSync: require('../sync.js'),
        localStorage: {
            getItem: (key) => storage.get(key) ?? null,
            setItem(key, value) {
                storage.set(key, value);
                if (key === 'gachaRecords') writes.push(JSON.parse(value));
            },
            removeItem: (key) => storage.delete(key)
        },
        doc() { return {}; },
        async runTransaction(_db, work) {
            return work({
                async get() { return { exists: () => true, data: () => cloudData }; },
                set(_ref, value) { cloudData = JSON.parse(JSON.stringify(value)); }
            });
        },
        navigator: {}, crypto: { randomUUID: () => 'new' + ++sequence },
        addEventListener() {}, setTimeout() {}, clearTimeout() {},
        confirm(message) { prompts.push(message); return true; },
        Option: function (label, value, defaultSelected, selected) { Object.assign(this, { label, value, selected }); },
        FileReader: class {
            readAsText() { this.onload({ target: { result: JSON.stringify(file) } }); }
        },
        initial: JSON.stringify(initial), fixes, signedIn
    });
    if (signedIn) {
        const store = O.createLocalStore({ storage: context.localStorage });
        context.MSOwned = { ...O, createCloudStore: () => ({ ...store, importLocal: store.read }) };
    }
    context.window = context;
    vm.runInContext(fs.readFileSync(require.resolve('../owned-page.js'), 'utf8'), context);
    const script = fs.readFileSync(require.resolve('../script.js'), 'utf8');
    // 保留實際存檔、事件與持有同步，略過無關的登入啟動和畫面渲染。
    const boot = /    store\.migrate\(\);\s*checkAuthCache\(\);\s*bindEvents\(\);\s*init\(\);/;
    assert.match(script, boot);
    vm.runInContext(script.replace(boot, `
        records = JSON.parse(window.initial);
        tabState.open();
        characterNameFixes = window.fixes;
        renderAll = () => {};
        resetFormState = () => {};
        updateCloudStatus = () => {};
        if (window.signedIn) {
            currentUser = { uid: '測試' };
            isCloudMode = true;
            tabState.replaceForCloud(currentUser.uid, records, records, { version: 1, updatedAt: null }, false);
        }
        ownedPage.open(currentUser);
        bindDataEvents();
        window.controls = {
            flush: () => ownedPage.refresh(),
            pending: () => [...ownedPage.pendingIds(records)],
            upload: saveToCloud,
            edit(id, name, notes) {
                const record = records.find((row) => row.id === id);
                globalEditMode = editMode = isAddingNewAccount = true;
                editingRecordId = id;
                editingAccountOriginal = record.account;
                editEventName = record.event;
                accountInput.value = name;
                eventInput.value = record.event;
                dateInput.value = record.date;
                notesInput.value = notes ?? record.notes;
                tagSelect.value = record.tag;
                pullsInput.value = record.pulls;
                handleFormSubmit({ preventDefault() {} });
            }
        };
    `), context);
    return {
        ...context.controls, writes, prompts, elements, get dialogs() { return dialogs; },
        held: () => JSON.parse(storage.get(O.LOCAL_KEY)),
        cloud: () => cloudData,
        setCloudRecords(list) { cloudData = { records: list, version: cloudData.version + 1 }; },
        setOtherTabRecords(list) { storage.set('gachaRecords', JSON.stringify(list)); },
        importFile() { elements.get('import-file-input').change({ target: { files: [{ name: '備份.json' }] } }); },
        closeDialog(value, id = 'owned-account-dialog') {
            const dialog = elements.get(id);
            dialog.returnValue = value;
            dialog.close();
        }
    };
}

const savedRecord = (notes, fields) => ({ ...record(notes, {
    event: '活動', date: '2026-12-07', pulls: 10, ...fields
}) });

test('送出單筆編輯會開改名對話框，確認後隱藏一次加入按鈕', async () => {
    const f = fixture();
    const initial = [savedRecord('舊名*2')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held);
    await page.flush();
    page.edit(42, '主帳', '亞森*2');
    await new Promise(setImmediate);
    assert.equal(page.dialogs, 1);
    assert.match(page.elements.get('owned-rename-apply').textContent, /改名.*2 隻/);
    page.closeDialog('apply', 'owned-rename-dialog');
    await page.flush();
    assert.equal(page.prompts.length, 0);
    assert.equal(page.writes.at(-1)[0].notes, '亞森*2');
    assert.deepEqual(units(page.held()).map(({ id }) => id), units(held).map(({ id }) => id));
    assert.deepEqual(units(page.held()).map(({ from }) => from.name), ['亞森', '亞森']);
    assert.deepEqual(Array.from(page.pending()), []);
    assert.equal(page.elements.get('owned-add-pending').hidden, true);
});

test('快速連續編輯同一筆會依序移入垃圾桶、還原並新增，保留原角色識別字', async () => {
    const f = fixture();
    const initial = [savedRecord('亞森*2')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held);
    await page.flush();
    page.edit(42, '主帳', '亞森、尼奧*2');
    page.edit(42, '主帳', '亞森*2、尼奧*2');
    await page.flush();
    assert.equal(page.dialogs, 0);
    assert.equal(page.prompts.length, 1);
    const result = units(page.held());
    assert.deepEqual(result.slice(0, 2).map(({ updatedAt, ...unit }) => unit),
        units(held).map(({ updatedAt, ...unit }) => unit));
    assert.deepEqual(result.slice(2).map(({ name, state }) => [name, state]), [
        ['尼奧', 'owned'], ['尼奧', 'owned']
    ]);
    assert.deepEqual(Array.from(page.pending()), []);
});

test('改名對話框顯示紀錄原名，取消或關閉會還原整筆紀錄且不待補加入', async () => {
    const fs = require('node:fs');
    const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
    assert.match(html, /<button [^>]*value="cancel" autofocus>取消<\/button>/);
    const pools = require('../../monster-strike-gacha-data/pools.js');
    const fixes = pools.readNameFixes({ renames: [{ from: '舊別名', to: '舊名' }, { from: '新別名', to: '亞森' }] });
    const f = fixture();
    const initial = [savedRecord('舊別名')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    for (const choice of ['cancel', '']) {
        const page = pageFixture(initial, held, { fixes });
        await page.flush();
        page.edit(42, '新帳', '新別名');
        await new Promise(setImmediate);
        assert.equal(page.dialogs, 1);
        assert.deepEqual(page.writes.at(-1), [{ ...initial[0], account: '新帳', notes: '新別名' }]);
        assert.match(page.elements.get('owned-rename-message').textContent, /「舊別名」.*「新別名」/);
        page.closeDialog(choice, 'owned-rename-dialog');
        await page.flush();
        assert.equal(page.prompts.length, 0);
        assert.deepEqual(page.writes.at(-1), initial);
        assert.deepEqual(page.held(), held);
        assert.deepEqual(Array.from(page.pending()), []);
        assert.equal(page.elements.get('owned-add-pending').hidden, true);
        assert.equal(page.elements.get('owned-notice').textContent, '已取消，這筆紀錄維持原本內容');
    }
});

test('另一分頁只修改抽數時，取消也會保留較新的整筆紀錄並提示手動確認', async () => {
    const f = fixture();
    const initial = [savedRecord('舊名')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held);
    await page.flush();
    page.edit(42, '主帳', '亞森');
    await new Promise(setImmediate);
    const updated = [{ ...page.writes.at(-1)[0], pulls: 20 }];
    page.setOtherTabRecords(updated);
    page.closeDialog('cancel', 'owned-rename-dialog');
    await page.flush();
    assert.equal(page.writes.length, 1);
    assert.deepEqual(page.held(), held);
    assert.equal(page.prompts.length, 0);
    assert.match(page.elements.get('owned-notice').textContent, /已再次變更.*手動確認/);
});

test('已登入且新名已上傳時，取消會沿用雲端交易寫回原紀錄並提高版本', async () => {
    const f = fixture();
    const initial = [savedRecord('舊名')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held, { signedIn: true });
    await page.flush();
    page.edit(42, '主帳', '亞森');
    await new Promise(setImmediate);
    await page.upload();
    assert.equal(page.cloud().version, 2);
    assert.equal(page.cloud().records[0].notes, '亞森');

    page.closeDialog('', 'owned-rename-dialog');
    await page.flush();
    await page.upload();
    assert.equal(page.cloud().version, 3);
    assert.deepEqual(page.cloud().records, initial);
    assert.deepEqual(page.held(), held);
    assert.deepEqual(Array.from(page.pending()), []);
    assert.equal(page.prompts.length, 0);
});

test('取消寫回雲端前若另一裝置已修改同筆紀錄，保留新版並更新提示', async () => {
    const f = fixture();
    const initial = [savedRecord('舊名')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held, { signedIn: true });
    await page.flush();
    page.edit(42, '主帳', '亞森');
    await new Promise(setImmediate);
    page.closeDialog('cancel', 'owned-rename-dialog');
    await page.flush();
    const latest = [{ ...initial[0], pulls: 20 }];
    page.setCloudRecords(latest);
    await page.upload();
    assert.deepEqual(page.cloud().records, latest);
    assert.deepEqual(page.writes.at(-1), latest);
    assert.deepEqual(page.held(), held);
    assert.match(page.elements.get('owned-notice').textContent, /已再次變更.*手動確認/);
});

test('確認改名以前紀錄已再次編輯時，拒絕寫入過時的來源改名', async () => {
    const f = fixture();
    const initial = [savedRecord('舊名')];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held);
    await page.flush();
    page.edit(42, '主帳', '亞森');
    await new Promise(setImmediate);
    assert.equal(page.dialogs, 1);
    page.edit(42, '主帳', '亞森*2');
    page.closeDialog('apply', 'owned-rename-dialog');
    await page.flush();
    assert.match(page.elements.get('owned-notice').textContent, /抽卡紀錄已再次變更/);
    assert.deepEqual(units(page.held())[0], units(held)[0]);
    assert.equal(page.writes.at(-1)[0].notes, '亞森*2');
});

test('其他工具同步改名後，已開啟的雲端抽卡頁會重讀紀錄且沒有待加入角色', async () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const f = fixture();
    const initial = [savedRecord('舊名')];
    await f.sync.apply(f.store, { after: initial });
    let records = initial;
    let channel;
    const context = vm.createContext({
        document: { getElementById: () => ({ addEventListener() {} }) },
        addEventListener() {}, navigator: {},
        MSOwned: { ...O, createCloudStore: () => ({ ...f.store, importLocal: f.store.read }) },
        GachaOwnedSync: require('../owned-sync.js'),
        BroadcastChannel: class { constructor() { channel = this; } postMessage() {} }
    });
    vm.runInContext(fs.readFileSync(require.resolve('../owned-page.js'), 'utf8'), context);
    let refreshes = 0;
    const page = context.GachaOwnedPage.createOwnedPage({
        getRecords: () => records, canUse: () => true, render() {},
        refreshDraws() { refreshes++; records = [savedRecord('新名')]; }
    });
    page.open({ uid: '測試' });
    await page.refresh();
    await f.store.update((data) => {
        const accountId = data.accounts[0].id;
        return O.renameUnit(data, accountId, units(data)[0].id, {
            name: '新名', cid: null, fromName: '新名', now: 20
        });
    });
    channel.onmessage({ data: JSON.stringify(['default-app-id', '測試']) });
    await page.refresh();
    assert.equal(refreshes, 1);
    assert.equal(page.pendingIds(records).size, 0);
});

test('載入備份只存抽卡紀錄，保留已連結和失去來源的持有角色', async () => {
    const f = fixture();
    const initial = [savedRecord('砲姐-2(同族)'), savedRecord('尼奧', { id: 43 })];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held, {
        file: [savedRecord('砲姐-2(同族)'), savedRecord('亞森', { id: 44 })],
        fixes: require('../../monster-strike-gacha-data/pools.js').readNameFixes({
            renames: [{ from: '砲姐', to: '御坂美琴' }]
        })
    });
    page.importFile();
    await page.flush();
    assert.equal(page.writes.length, 1);
    assert.deepEqual(page.writes[0].map(({ notes }) => notes), ['御坂美琴-2(同族)', '亞森']);
    assert.deepEqual(page.held(), held);
    assert.deepEqual(Array.from(page.pending()), [44]);
    assert.equal(page.dialogs, 0);
    assert.equal(page.prompts.length, 1);
    assert.match(page.prompts[0], /會取代目前的 2 筆紀錄/);
});

test('編輯單筆時，舊名仍有紀錄就預選新建，移往既有帳號則提示角色留在原帳號', async () => {
    const f = fixture();
    const initial = [
        savedRecord('亞森'), savedRecord('尼奧', { id: 43, date: '2026-12-06' }),
        savedRecord('瑪娜', { id: 44, account: '副帳', date: '2026-12-05' })
    ];
    await f.sync.apply(f.store, { after: initial });
    const held = f.store.read();
    const page = pageFixture(initial, held);
    await page.flush();
    page.edit(42, '新帳');
    await new Promise(setImmediate);
    assert.equal(page.dialogs, 1);
    assert.equal(page.elements.get('owned-account-select').value, 'new');
    page.closeDialog('apply');
    await page.flush();
    assert.deepEqual(page.held().accounts.map(({ gachaNames }) => gachaNames), [['主帳'], ['副帳'], ['新帳']]);
    assert.deepEqual(page.held().units, held.units);

    page.edit(42, '副帳');
    await page.flush();
    assert.equal(page.dialogs, 1);
    assert.equal(page.writes.at(-1).find(({ id }) => id === 42).account, '副帳');
    assert.equal(page.elements.get('toast-message').textContent, '這筆紀錄的持有角色仍在原帳號');
    assert.deepEqual(page.held().units, held.units);
});
