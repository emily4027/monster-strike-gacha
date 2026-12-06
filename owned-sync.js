// 抽卡紀錄以 rid＋原名＋同名序號對應持有角色。瀏覽器：GachaOwnedSync。
(function (root) {
    'use strict';

    const { getCleanNotes, parseCharacterList } = typeof module !== 'undefined' && module.exports
        ? require('./notes.js') : root.GachaNotes;
    const NOT_CHARACTER = /^(?:\d+\s*[抽顆]?|[?？]+\s*抽|無|沒有|没有|-|－)$/;

    function counts(record) {
        if (!record || record.tag === 'orb') return new Map();
        return new Map(parseCharacterList(getCleanNotes(record.notes), '')
            .filter(({ name }) => !NOT_CHARACTER.test(name))
            .map(({ name, count }) => [name, count]));
    }

    function sourceIndex(data) {
        const index = new Map();
        for (const list of Object.values(data.units)) {
            for (const { from } of list) {
                if (!from || from.k < 1) continue;
                if (!index.has(from.rid)) index.set(from.rid, new Map());
                const names = index.get(from.rid);
                if (!names.has(from.name)) names.set(from.name, new Set());
                names.get(from.name).add(from.k);
            }
        }
        return index;
    }

    function missingGroups(records, previous, index) {
        const groups = [];
        for (const record of records) {
            const rid = String(record.id);
            const existing = index.get(rid);
            for (const [name, count] of counts(record)) {
                const lower = previous.get(rid)?.get(name) || 0;
                if (count <= lower) continue;
                const seen = existing?.get(name) || new Set();
                const covered = [...seen].filter((k) => k > lower && k <= count).length;
                if (covered < count - lower) groups.push({ rid, name, lower, count, seen });
            }
        }
        return groups;
    }

    function pendingRecords(records, data) {
        const index = sourceIndex(data);
        const previous = new Map();
        return records.filter((record) => missingGroups([record], previous, index).length > 0);
    }

    const byRecord = (records) => new Map(records.map((record) => [String(record.id), counts(record)]));
    const mappedAccount = (data, name) => data.accounts.find((account) =>
        account.state === 'owned' && account.gachaNames.includes(name));

    function renameMapping(data, { oldName, newName, keepOld }, now) {
        const source = mappedAccount(data, oldName)
            || data.accounts.find((account) => account.gachaNames.includes(oldName));
        if (!source || newName === oldName) return data;
        const target = mappedAccount(data, newName);
        const aliases = keepOld ? source.gachaNames : source.gachaNames.filter((name) => name !== oldName);
        const gachaNames = !target || target.id === source.id ? [...new Set([...aliases, newName])] : aliases;
        return { ...data, accounts: data.accounts.map((account) =>
            account.id === source.id ? { ...account, gachaNames, updatedAt: now } : account) };
    }

    // 階段 3 接果實分配的 unit id 引用檢查，有引用的角色要保留並通知使用者。
    function canTrashUnit() {
        return true;
    }

    function removedUnits(data, previous, current) {
        return Object.values(data.units).flat().filter((unit) => {
            if (!unit.from || unit.from.k < 1 || unit.state !== 'owned') return false;
            const { rid, name, k } = unit.from;
            return k <= (previous.get(rid)?.get(name) || 0) && k > (current.get(rid)?.get(name) || 0) && canTrashUnit(unit);
        });
    }

    function createOwnedSync({ owned, chooseAccount, confirmTrash, lookupCid, newId, now = Date.now }) {
        async function apply(store, {
            before = [], after = [], rename, add = true, checkActive = () => {}, onSaved = () => {}, prepareLookup = () => {}
        }) {
            const previous = byRecord(before);
            let data = await store.read();
            checkActive();
            onSaved(data);

            const current = byRecord(after);
            const removed = removedUnits(data, previous, current);
            const approved = removed.length && await confirmTrash(removed.length);
            checkActive();
            if (rename || approved) {
                const approvedIds = new Set(approved ? removed.map(({ id }) => id) : []);
                data = await store.update((latest) => {
                    checkActive();
                    const stamp = now();
                    const trashIds = new Set(removedUnits(latest, previous, current)
                        .filter(({ id }) => approvedIds.has(id)).map(({ id }) => id));
                    if (trashIds.size) {
                        const units = Object.fromEntries(Object.entries(latest.units).map(([id, list]) => [
                            id, list.map((unit) => trashIds.has(unit.id) ? { ...unit, state: 'trashed', updatedAt: stamp } : unit)
                        ]));
                        latest = { ...latest, units };
                    }
                    return rename ? renameMapping(latest, rename, stamp) : latest;
                });
                checkActive();
                onSaved(data, true);
            }

            if (!add) return data;
            const byAccount = new Map();
            for (const record of after) {
                if (!byAccount.has(record.account)) byAccount.set(record.account, []);
                byAccount.get(record.account).push(record);
            }

            for (const [name, entries] of byAccount) {
                if (!missingGroups(entries, previous, sourceIndex(data)).length) continue;
                await prepareLookup();
                checkActive();
                const mapped = mappedAccount(data, name);
                const choice = mapped ? { accountId: mapped.id } : await chooseAccount(name,
                    owned.ordered(data.accounts.filter((account) => account.state === 'owned')));
                checkActive();
                if (!choice) continue;

                data = await store.update((latest) => {
                    checkActive();
                    const missing = missingGroups(entries, previous, sourceIndex(latest));
                    if (!missing.length) return latest;
                    const stamp = now();
                    let account = mappedAccount(latest, name);
                    if (!account) {
                        if (choice.create) {
                            const id = newId('a');
                            latest = owned.addAccount(latest, { id, name, now: stamp });
                            account = latest.accounts.find((entry) => entry.id === id);
                        } else {
                            account = latest.accounts.find((entry) => entry.id === choice.accountId && entry.state === 'owned');
                        }
                        if (!account) throw new Error('對應的持有帳號已變更，請再試一次。');
                        latest = { ...latest, accounts: latest.accounts.map((entry) => entry.id === account.id
                            ? { ...entry, gachaNames: [...new Set([...entry.gachaNames, name])], updatedAt: stamp } : entry) };
                    }

                    const inputs = [];
                    for (const { rid, name: original, count, lower, seen } of missing) {
                        // 防止備份的異常數量讓頁面卡住，也避免為一筆紀錄組出超大的雲端文件。
                        if (count - lower > 5000 || !Number.isSafeInteger(count)) {
                            throw new Error('單筆紀錄的角色數量過大，請修正抽卡紀錄後再加入。');
                        }
                        const cid = lookupCid(original);
                        for (let k = lower + 1; k <= count; k++) {
                            if (!seen.has(k)) inputs.push({ id: newId('u'), name: original, cid, from: { rid, name: original, k } });
                        }
                    }
                    return owned.addGachaUnits(latest, account.id, inputs, stamp);
                });
                checkActive();
                onSaved(data, true);
            }
            return data;
        }

        return { apply };
    }

    // 先走抽卡原有的存檔流程。持有清單的讀寫、確認對話框與錯誤都在之後。
    function saveThenSync(saveRecords, syncRecords) {
        const saved = saveRecords();
        if (saved !== null) return syncRecords(saved);
    }

    const api = { createOwnedSync, pendingRecords, saveThenSync };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaOwnedSync = api;
})(this);
