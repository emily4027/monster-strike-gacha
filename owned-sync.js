// 抽卡紀錄以 rid 與修正後的角色名稱比對持有數量，序號保留在原始來源。瀏覽器：GachaOwnedSync。
(function (root) {
    'use strict';

    const { getCleanNotes, parseCharacterList, NOT_CHARACTER } = typeof module !== 'undefined' && module.exports
        ? require('./notes.js') : root.GachaNotes;
    const identity = (name) => name;

    function counts(record, renameName) {
        const result = new Map();
        if (record.tag === 'orb') return result;
        for (const { name, count } of parseCharacterList(getCleanNotes(record.notes), '')) {
            if (NOT_CHARACTER.test(name)) continue;
            const canonical = renameName(name);
            result.set(canonical, (result.get(canonical) || 0) + count);
        }
        return result;
    }

    function changedSpelling(from, to, canonical, renameName) {
        let spelling = canonical;
        let largest = 0;
        for (const [name, count] of to) {
            const delta = count - (from.get(name) || 0);
            if (delta > largest && renameName(name) === canonical) {
                spelling = name;
                largest = delta;
            }
        }
        return spelling;
    }

    function detectRename(before, after, renameName = identity) {
        if (!before || !after || String(before.id) !== String(after.id)) return null;
        const previous = counts(before, renameName);
        const current = counts(after, renameName);
        const removed = [...previous].filter(([name, count]) => count > (current.get(name) || 0));
        const added = [...current].filter(([name, count]) => count > (previous.get(name) || 0));
        if (removed.length !== 1 || added.length !== 1) return null;
        const [[oldName, beforeCount]] = removed;
        const [[newName, afterCount]] = added;
        const remaining = current.get(oldName) || 0;
        const count = beforeCount - remaining;
        if (!Number.isSafeInteger(count) || count !== afterCount - (previous.get(newName) || 0)) return null;
        const rawBefore = counts(before, identity);
        const rawAfter = counts(after, identity);
        return {
            rid: String(after.id), oldName, newName, count, remaining,
            oldText: changedSpelling(rawAfter, rawBefore, oldName, renameName),
            newText: changedSpelling(rawBefore, rawAfter, newName, renameName)
        };
    }

    function sourceIndex(data, renameName) {
        const index = new Map();
        for (const [accountId, units] of Object.entries(data.units)) {
            for (const unit of units) {
                const { from } = unit;
                if (!from || from.k < 1) continue;
                if (!index.has(from.rid)) index.set(from.rid, new Map());
                const names = index.get(from.rid);
                const name = renameName(from.name);
                if (!names.has(name)) names.set(name, []);
                names.get(name).push({ accountId, unit });
            }
        }
        return index;
    }

    function missingGroups(records, previous, index, renameName) {
        const groups = [];
        for (const record of records) {
            const rid = String(record.id);
            for (const [name, count] of counts(record, renameName)) {
                const seen = index.get(rid)?.get(name) || [];
                const missing = count - Math.max(previous.get(rid)?.get(name) || 0, seen.length);
                if (missing > 0) groups.push({ rid, name, count, missing, seen });
            }
        }
        return groups;
    }

    function pendingRecords(records, data, renameName = identity) {
        const index = sourceIndex(data, renameName);
        const previous = new Map();
        return records.filter((record) => missingGroups([record], previous, index, renameName).length > 0);
    }

    function mappedAccount(data, name) {
        return data.accounts.filter((account) => account.state === 'owned' && account.gachaNames.includes(name))
            .map((account) => ({ account, count: (data.units[account.id] || []).filter(({ state }) => state === 'owned').length }))
            .sort((a, b) => b.count - a.count || a.account.order - b.account.order
                || a.account.id.localeCompare(b.account.id))[0]?.account;
    }

    function renameMapping(data, { oldName, newName }, now) {
        const source = mappedAccount(data, oldName)
            || data.accounts.find((account) => account.gachaNames.includes(oldName));
        const target = mappedAccount(data, newName);
        if (!source || (target && target.id !== source.id)) return data;
        const gachaNames = [...new Set([...source.gachaNames.filter((name) => name !== oldName), newName])];
        return { ...data, accounts: data.accounts.map((account) =>
            account.id === source.id ? { ...account, gachaNames, updatedAt: now } : account) };
    }

    // 階段 3 接果實分配的 unit id 引用檢查，有引用的角色要保留並通知使用者。
    function canTrashUnit() {
        return true;
    }

    const orderSources = (rows) => [...rows].sort((a, b) => a.unit.state.localeCompare(b.unit.state)
        || a.unit.from.k - b.unit.from.k || a.unit.id.localeCompare(b.unit.id));

    function stateChanges(index, previous, current) {
        const trash = [];
        const restore = [];
        for (const [rid, names] of index) {
            const previousNames = previous.get(rid);
            if (!previousNames) continue;
            for (const [name, seen] of names) {
                const before = previousNames.get(name) || 0;
                const after = current.get(rid)?.get(name) || 0;
                if (before === after) continue;
                // 優先保留仍持有的角色，再按來源序號排列，避免改名後序號碰撞。
                const ordered = orderSources(seen);
                if (after < before) {
                    trash.push(...ordered.slice(after, before).filter(({ unit }) => unit.state === 'owned' && canTrashUnit(unit)));
                } else {
                    restore.push(...ordered.slice(before, after).filter(({ unit }) => unit.state === 'trashed'));
                }
            }
        }
        return { trash, restore };
    }

    function trashMessage(data, removed) {
        const accountIds = new Set(removed.map(({ accountId }) => accountId));
        const accounts = data.accounts.filter(({ id }) => accountIds.has(id)).map(({ name }) => '「' + name + '」');
        const names = removed.slice(0, 5).map(({ unit }) => unit.name).join('、');
        const count = removed.length;
        const summary = count > 5 ? names + '等 ' + count + ' 隻' : names;
        return '要不要把對應的 ' + count + ' 隻持有角色一併丟垃圾桶？\n' + summary
            + '\n持有帳號 ' + accounts.join('、');
    }

    function createOwnedSync({
        owned, chooseAccount, confirmTrash, confirmRename, lookupCid, newId, now = Date.now, renameName = identity
    }) {
        const skipped = new Set();
        const byRecord = (records) => new Map(records.map((record) => [String(record.id), counts(record, renameName)]));

        async function apply(store, {
            before = [], after = [], accountChange, add = true, manual = false, editedRecordId,
            checkActive = () => {}, checkRename = () => {}, onRenameCancelled = () => {},
            onSaved = () => {}, prepareLookup = () => {}, onAccountMove = () => {}
        }) {
            await prepareLookup();
            checkActive();
            let data = await store.read();
            checkActive();
            onSaved(data);

            const previous = byRecord(before);
            const current = byRecord(after);
            let index = sourceIndex(data, renameName);
            const candidate = confirmRename && editedRecordId !== undefined && detectRename(
                before.find(({ id }) => id === editedRecordId), after.find(({ id }) => id === editedRecordId), renameName);
            const renameChoice = candidate && index.get(candidate.rid)?.has(candidate.oldName)
                ? await confirmRename(candidate) : false;
            checkActive();
            if (renameChoice === null) {
                onRenameCancelled();
                return data;
            }
            if (renameChoice) {
                const { rid, oldName, newName, newText, count, remaining } = candidate;
                const cid = lookupCid(newName);
                data = await store.update((latest) => {
                    checkActive();
                    checkRename();
                    const names = sourceIndex(latest, renameName).get(rid);
                    const source = orderSources(names?.get(oldName) || []);
                    // 舊名仍有抽到時，保留對應前幾隻，只改這次減少的角色。
                    const moved = source.slice(remaining, remaining + count);
                    let k = (names?.get(newName) || []).reduce((max, { unit }) => Math.max(max, unit.from.k), 0);
                    if (!Number.isSafeInteger(k + moved.length)) throw new Error('抽卡來源序號超出範圍。');
                    const stamp = now();
                    for (const { accountId, unit } of moved) {
                        latest = owned.renameUnit(latest, accountId, unit.id, {
                            name: newText, cid, fromName: newText, fromK: ++k, now: stamp
                        });
                    }
                    return latest;
                });
                // 這兩個名稱已依改名處理，略過垃圾桶、還原及新增。
                previous.set(rid, new Map(current.get(rid)));
                checkActive();
                index = sourceIndex(data, renameName);
                onSaved(data, true);
            }
            const { trash, restore } = stateChanges(index, previous, current);
            let rename;
            let mapNewAccount = false;
            if (accountChange) {
                const { id, oldName, newName, oldNameStillUsed, targetExists } = accountChange;
                const source = mappedAccount(data, oldName);
                const target = mappedAccount(data, newName);
                const otherTarget = target && target.id !== source?.id;
                if (!oldNameStillUsed && !targetExists && !otherTarget) rename = accountChange;
                else if ((targetExists || otherTarget) && [...(index.get(String(id))?.values() || [])]
                    .some((list) => list.some(({ accountId }) => accountId !== target?.id))) onAccountMove();
                mapNewAccount = oldNameStillUsed && !targetExists && !target && current.get(String(id))?.size > 0;
            }

            const approved = trash.length && await confirmTrash(trashMessage(data, trash));
            checkActive();
            if (rename || approved || (add && restore.length)) {
                const unitKey = ({ accountId, unit }) => JSON.stringify([accountId, unit.id]);
                const approvedIds = new Set(approved ? trash.map(unitKey) : []);
                data = await store.update((latest) => {
                    checkActive();
                    const stamp = now();
                    const changes = stateChanges(sourceIndex(latest, renameName), previous, current);
                    const updates = new Map();
                    for (const row of changes.trash) {
                        const key = unitKey(row);
                        if (approvedIds.has(key)) updates.set(key, 'trashed');
                    }
                    if (add) {
                        for (const row of changes.restore) updates.set(unitKey(row), 'owned');
                    }
                    if (updates.size) {
                        const units = Object.fromEntries(Object.entries(latest.units).map(([accountId, list]) => [
                            accountId, list.map((unit) => {
                                const state = updates.get(unitKey({ accountId, unit }));
                                return state ? { ...unit, state, updatedAt: stamp } : unit;
                            })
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
                const linkOnly = mapNewAccount && accountChange.newName === name;
                if (!linkOnly && !missingGroups(entries, previous, sourceIndex(data, renameName), renameName).length) continue;
                const mapped = mappedAccount(data, name);
                if (!mapped && !manual && skipped.has(name)) continue;
                const choice = mapped ? { accountId: mapped.id } : await chooseAccount(name,
                    owned.ordered(data.accounts.filter((account) => account.state === 'owned')));
                checkActive();
                if (!choice) {
                    skipped.add(name);
                    continue;
                }
                skipped.delete(name);

                data = await store.update((latest) => {
                    checkActive();
                    const missing = missingGroups(entries, previous, sourceIndex(latest, renameName), renameName);
                    if (!linkOnly && !missing.length) return latest;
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
                    for (const { rid, name: character, count, missing: quantity, seen } of missing) {
                        const maxK = seen.reduce((max, { unit }) => Math.max(max, unit.from.k), 0);
                        // 防止異常數量卡住頁面，或讓來源序號超出安全整數。
                        if (quantity > 5000 || !Number.isSafeInteger(count) || !Number.isSafeInteger(maxK + quantity)) {
                            throw new Error('單筆紀錄的角色數量過大，請修正抽卡紀錄後再加入。');
                        }
                        const cid = lookupCid(character);
                        for (let i = 1; i <= quantity; i++) {
                            inputs.push({ id: newId('u'), name: character, cid, from: { rid, name: character, k: maxK + i } });
                        }
                    }
                    return inputs.length ? owned.addGachaUnits(latest, account.id, inputs, stamp) : latest;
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

    const api = { createOwnedSync, detectRename, pendingRecords, saveThenSync };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaOwnedSync = api;
})(this);
