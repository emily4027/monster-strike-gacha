// =====================================================
// 雲端同步：版本比對與三方合併 (純函式，不碰 DOM / Firebase)
// 瀏覽器：window.GachaSync；Node (測試)：require('./sync.js')
// =====================================================
(function (root) {
    'use strict';

    // 雲端文件的版本：version 每次寫入加 1；lastUpdated 一併比對，
    // 這樣還開著舊版網頁 (不會更新 version) 的分頁存檔時也偵測得到
    const cloudStampOf = (data) => ({
        version: data && Number.isInteger(data.version) ? data.version : 0,
        updatedAt: (data && data.lastUpdated && typeof data.lastUpdated.toMillis === 'function') ? data.lastUpdated.toMillis() : null
    });
    const sameStamp = (a, b) => !!a && !!b && a.version === b.version && a.updatedAt === b.updatedAt;

    // 比對紀錄內容時看 id 以外的所有欄位 (之後新增欄位也會一起比對)；
    // 物件的欄位順序不影響結果
    const stableStringify = (v) => {
        if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
        if (v && typeof v === 'object') {
            return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort()
                .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
        }
        return JSON.stringify(v === undefined ? null : v);
    };
    const recordKey = (r) => { const { id, ...rest } = r; return stableStringify(rest); };
    const sameRecord = (a, b) => (a === undefined || b === undefined) ? a === b : recordKey(a) === recordKey(b);

    const sameSlot = (a, b) => a.date === b.date && a.event === b.event && a.account === b.account;

    // 兩份紀錄清單內容是否完全相同 (不看順序)
    function sameRecordSet(a, b) {
        if (a.length !== b.length) return false;
        const byId = new Map(a.map((r) => [r.id, r]));
        return b.every((r) => byId.has(r.id) && sameRecord(byId.get(r.id), r));
    }

    // 本機相對於同步基準，改了幾筆 (新增 / 修改 / 刪除)
    function countChanges(base, local) {
        const baseById = new Map(base.map((r) => [r.id, r]));
        const localIds = new Set(local.map((r) => r.id));
        return local.filter((r) => !sameRecord(baseById.get(r.id), r)).length
            + base.filter((r) => !localIds.has(r.id)).length;
    }

    // 以紀錄 id 逐筆比較：
    //   只有一邊改了 (含刪除)      → 採用改了的那邊
    //   兩邊都改了同一筆           → 以本機 (正在存檔的這台) 為準
    //   一邊刪除、另一邊修改       → 保留修改後的紀錄
    //   兩邊新增的紀錄 id 剛好相同 → 兩筆都保留 (雲端那筆換新 id；只有這種情況會改 id)；
    //     但日期、活動、帳號都相同就是同一筆 (例如上傳成功但沒收到回應，之後又改過) → 以本機為準
    // 注意：果實分配用紀錄 id 記住匯入來源，其他地方不要更改既有紀錄的 id
    //   兩邊輸入了內容完全相同的紀錄 → 只留一筆
    function mergeRecords(base, local, remote) {
        const baseById = new Map(base.map((r) => [r.id, r]));
        const localById = new Map(local.map((r) => [r.id, r]));
        const remoteById = new Map(remote.map((r) => [r.id, r]));
        const ids = [...new Set([...remoteById.keys(), ...localById.keys(), ...baseById.keys()])];
        const usedIds = new Set(ids);
        let nextId = Date.now();
        const merged = [];
        let conflicts = 0;

        ids.forEach((id) => {
            const b = baseById.get(id), l = localById.get(id), r = remoteById.get(id);
            if (sameRecord(l, r)) { if (l) merged.push(l); }
            else if (sameRecord(l, b)) { if (r) merged.push(r); }
            else if (sameRecord(r, b)) { if (l) merged.push(l); }
            else if (!l || !r) { merged.push(l || r); }
            else if (!b && !sameSlot(l, r)) {
                merged.push(l);
                while (usedIds.has(nextId)) nextId++;
                usedIds.add(nextId);
                merged.push({ ...r, id: nextId++ });
            } else { merged.push(l); conflicts++; }
        });

        const seen = new Set();
        return {
            records: merged.filter((r) => { const k = recordKey(r); if (seen.has(k)) return false; seen.add(k); return true; }),
            conflicts
        };
    }

    // 載入雲端時決定要用的紀錄 (script.js 與測試共用)：
    //   本機沒有待同步的修改            → 雲端為準
    //   有待同步的修改、有同步基準      → 三方合併 (pendingEmpty：使用者把紀錄刪光、還沒上傳，也要合併)
    //   有待同步的紀錄、沒有同步基準    → 雲端為準，本機那份交給呼叫端備份 (unsyncedLocal)
    // 本機是空的、但沒有 pendingEmpty (全新裝置、剛清掉本機、登出後、資料壞掉)：一律以雲端為準
    function resolveCloudLoad({ local, base, cloud, hasEdits, pendingEmpty }) {
        const pending = hasEdits && (local.length > 0 || (pendingEmpty && !!base));
        const merged = pending && !!base;
        return {
            records: merged ? mergeRecords(base, local, cloud).records : cloud,
            changes: merged ? countChanges(base, local) : 0,
            emptied: merged && local.length === 0,
            unsyncedLocal: pending && !merged ? local : null
        };
    }

    // 合併後才多出來的「同日、同活動、同帳號」重複紀錄 (before 已經重複、筆數沒增加的不算，避免每次都提示)
    function newDuplicateSlots(before, after) {
        const keyOf = (r) => JSON.stringify([r.date, r.event, r.account]);
        const count = (list) => {
            const map = new Map();
            list.forEach((r) => {
                const key = keyOf(r);
                const slot = map.get(key) || { date: r.date, event: r.event, account: r.account, count: 0 };
                slot.count++;
                map.set(key, slot);
            });
            return map;
        };
        const old = count(before);
        return [...count(after)].filter(([key, slot]) => slot.count > 1 && slot.count > (old.has(key) ? old.get(key).count : 0))
            .map(([, slot]) => slot);
    }

    function duplicateSlotsText(slots) {
        if (slots.length === 0) return '';
        const shown = slots.slice(0, 3).map((s) => `${s.date}「${s.event}」${s.account} 有 ${s.count} 筆`).join('、');
        const more = slots.length > 3 ? `，另有 ${slots.length - 3} 場` : '';
        return `${shown}${more}，是同一場的重複紀錄，統計會重複計算，請自己刪掉多的。`;
    }

    // 存檔交易內決定「要寫進雲端的紀錄」(script.js 與測試共用)：
    // 雲端版本和上次看到的一樣就直接寫快照；不一樣就三方合併 (base 為同步基準)
    function resolveCloudWrite({ data, knownStamp, base, snapshot, sanitize, rollbacks = [] }) {
        const current = cloudStampOf(data);
        let written = snapshot;
        let merge = null;
        const changed = !sameStamp(current, knownStamp);
        const remote = changed || rollbacks.length ? sanitize(data && Array.isArray(data.records) ? data.records : []) : [];
        const restored = new Map();
        const rollbackConflicts = [];
        for (const { before, edited, cloudBefore } of rollbacks) {
            const match = ({ id }) => id === before.id;
            if (!sameRecord(snapshot.find(match), before)) continue;
            const latest = remote.find(match);
            const stillAtCloudBase = sameRecord(latest, cloudBefore) && sameRecord(base.find(match), cloudBefore);
            // 只在雲端仍是原同步基準，或已寫入這次編輯時，才覆寫成還原內容。
            const safe = sameRecord(latest, before) || sameRecord(latest, edited) || stillAtCloudBase;
            restored.set(before.id, safe ? before : latest);
            if (!safe) rollbackConflicts.push(before.id);
        }
        const otherRecord = ({ id }) => !restored.has(id);
        if (changed) {
            merge = mergeRecords(base.filter(otherRecord), snapshot.filter(otherRecord), remote.filter(otherRecord));
            written = merge.records;
        } else if (restored.size) {
            written = snapshot.filter(otherRecord);
        }
        if (restored.size) written = written.concat([...restored.values()].filter(Boolean));
        return { written, merge, version: current.version + 1, rollbackConflicts };
    }

    // =====================================================
    // 分頁同步狀態 (不碰 DOM；store 為 storage.js 的 createStore)
    // 同一瀏覽器的 localStorage (擁有者 last_uid、gachaRecords、sync_base、sync_stamp、unsynced、emptied)
    // 是這台電腦共用的一組狀態，每個分頁記憶體也有一份。
    // 不變式：records = base + 這台電腦還沒上傳的修改；base 與 stamp 對應同一個雲端版本。
    // 所有寫入 localStorage 都是「讀 → 三方合併 → 寫」，不直接覆蓋別的分頁的修改。
    // =====================================================
    function createTabState({ store, sanitize, keys }) {
        const k = Object.assign({
            records: 'gachaRecords', lastUid: 'last_uid', unsynced: 'unsynced', emptied: 'emptied',
            syncBase: 'sync_base.', syncStamp: 'sync_stamp.'
        }, keys);
        const clone = (v) => JSON.parse(JSON.stringify(v));
        const parseArray = (raw) => {
            if (typeof raw !== 'string') return null;
            try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null; } catch (e) { return null; }
        };
        const parseStamp = (raw) => {
            if (typeof raw !== 'string') return null;
            try {
                const v = JSON.parse(raw);
                if (v && typeof v === 'object' && Number.isInteger(v.version)
                    && (v.updatedAt === null || Number.isFinite(v.updatedAt))) return { version: v.version, updatedAt: v.updatedAt };
            } catch (e) { /* 壞掉的當作沒有 */ }
            return null;
        };

        let owner = null;          // 這個分頁認定的擁有者 uid (未登入為 null)
        let base = null;           // 同步基準 (深拷貝)，沒有為 null
        let stamp = null;          // 和 base 對應的雲端版本
        let lastRaw = null;        // 上次讀到或寫入的 gachaRecords 原字串
        let lastSyncRaw = null;    // 上次看到的 base + stamp 原字串
        let detachedDirty = false; // 分頁和 localStorage 脫鉤期間有修改
        let edited = false;        // 這個分頁修改過 (沒有 base 時判斷未上傳用)
        let emptied = false;       // 這個分頁的使用者把這個帳號的紀錄刪光、還沒上傳
        let exportedRaw = null;

        const lsOwner = () => store.get(k.lastUid) || null;
        const syncRaw = (uid) => ({ base: store.get(k.syncBase + uid), stamp: store.get(k.syncStamp + uid) });
        const combine = (r) => (r.base === null ? '' : r.base) + '\n' + (r.stamp === null ? '' : r.stamp);
        const attached = () => lsOwner() === owner;

        function open() {
            owner = lsOwner();
            const raw = store.get(k.records);
            // 有同步基準、紀錄卻不見或壞掉：不再算是這個帳號的紀錄，否則之後會被當成「相對於基準全部刪光」
            if (owner && parseArray(raw) === null && store.get(k.syncBase + owner) !== null) {
                store.detachOwner(owner);
                owner = lsOwner();
            }
            lastRaw = raw;
            base = null; stamp = null; lastSyncRaw = null;
            if (owner) {
                const r = syncRaw(owner);
                base = parseArray(r.base);
                stamp = parseStamp(r.stamp);
                lastSyncRaw = combine(r);
            }
            detachedDirty = false;
            edited = false;
            emptied = false;
            return raw;
        }

        // 別的分頁存了新的 base / stamp 就採用 (讀不到或壞掉的不採用)
        function adoptSync() {
            if (!owner) return;
            const r = syncRaw(owner);
            const c = combine(r);
            if (c === lastSyncRaw) return;
            lastSyncRaw = c;
            const b = parseArray(r.base), s = parseStamp(r.stamp);
            if (b) base = b;
            if (s) stamp = s;
        }

        function pull(records) {
            if (!attached()) return { records, changed: false };
            let changed = false;
            const raw = store.get(k.records);
            if (raw !== null && raw !== lastRaw) {
                const parsed = parseArray(raw);
                if (parsed) {
                    const merged = mergeRecords(parseArray(lastRaw) || [], records, sanitize(parsed)).records;
                    if (!sameRecordSet(merged, records)) { records = merged; changed = true; }
                    lastRaw = raw;
                    if (records.length > 0) emptied = false;
                }
            }
            adoptSync();
            return { records, changed };
        }

        // base 先、stamp 後：失敗就停，「records 新 base 舊」「base 新 stamp 舊」無害，反過來會把紀錄當成被刪
        function persistSync() {
            if (!owner) return;
            let ok = true;
            if (base !== null) {
                const s = JSON.stringify(base);
                if (store.get(k.syncBase + owner) !== s) ok = store.set(k.syncBase + owner, s);
            }
            if (ok && stamp) {
                const s = JSON.stringify(stamp);
                if (store.get(k.syncStamp + owner) !== s) store.set(k.syncStamp + owner, s);
            }
            lastSyncRaw = combine(syncRaw(owner));
        }

        const setUnsynced = (flag) => (flag ? store.set(k.unsynced, '1') : store.remove(k.unsynced));
        // 「刪光待同步」記號：只由使用者的刪除寫入，內容為帳號 uid + 當時的雲端版本。
        // 不能用「紀錄是空的 + 未上傳」推斷，資料壞掉或舊版留下的空清單也長這樣；
        // 版本對不上就不算數 (例如舊版分頁之後又同步過、卻不會清掉這個記號)
        const emptiedMark = () => owner + '|' + (store.get(k.syncStamp + owner) || '');
        const setEmptied = (flag) => (flag ? store.set(k.emptied, emptiedMark()) : store.remove(k.emptied));

        // 使用者把紀錄刪光、還沒上傳到這個帳號的雲端
        function isPendingEmpty(records) {
            if (records.length > 0 || !owner || !base || base.length === 0) return false;
            return emptied || (attached() && store.get(k.emptied) === emptiedMark());
        }

        // 寫入順序：records → base → stamp → unsynced → emptied；records 寫失敗就不寫後面的
        function persist(records, unsynced) {
            const str = JSON.stringify(records);
            if (!store.set(k.records, str)) return false;
            lastRaw = str;
            persistSync();
            if (unsynced !== null) setUnsynced(unsynced);   // null：不動標記
            if (emptied) setEmptied(true);
            else if (records.length > 0 || unsynced === false) setEmptied(false);
            return true;
        }

        function write(records, options) {
            // deleteAll：這次修改讓紀錄變成空的時，是否就是使用者要刪光
            const o = Object.assign({ unsynced: true, edited: true, deleteAll: true }, options);
            if (o.edited) edited = true;
            const markEmptied = () => { emptied = o.edited && o.deleteAll && records.length === 0 && !!base && base.length > 0; };
            if (!attached()) { markEmptied(); detachedDirty = true; return records; }
            records = pull(records).records;
            markEmptied();
            persist(records, o.unsynced);
            return records;
        }

        // 載入雲端後整組換成這個帳號 (呼叫端已合併過，不先 pull)
        function replaceForCloud(uid, records, newBase, newStamp, unsynced) {
            const prevOwner = store.get(k.lastUid);
            owner = uid;
            base = clone(newBase);
            stamp = newStamp ? { version: newStamp.version, updatedAt: newStamp.updatedAt } : null;
            detachedDirty = false;
            edited = false;
            // 合併後是空的、雲端還有紀錄：刪光還沒上傳
            emptied = !!unsynced && records.length === 0 && base.length > 0;
            store.set(k.lastUid, uid);
            const str = JSON.stringify(records);
            if (!store.set(k.records, str)) {
                // 寫不進去：還原擁有者，避免 localStorage 裡「別人的紀錄掛這個帳號」
                if (prevOwner === null) store.remove(k.lastUid); else store.set(k.lastUid, prevOwner);
                detachedDirty = !!unsynced;
                return;
            }
            lastRaw = str;
            persistSync();
            setUnsynced(unsynced);
            setEmptied(emptied);
        }

        function commitCloudSave({ uid, snapshot, written, stamp: newStamp, records }) {
            const p = pull(records);
            records = p.records;
            const wasEmptied = isPendingEmpty(records);   // 要在換基準之前判斷
            if (stamp && newStamp && stamp.version > newStamp.version) {
                // 交易期間別的分頁已存更新的版本：不動 base / stamp
            } else {
                if (p.changed || !sameRecordSet(written, snapshot)) {
                    const snapshotIds = new Set(snapshot.map((r) => r.id));
                    const union = snapshot.concat((base || []).filter((r) => !snapshotIds.has(r.id)));
                    records = mergeRecords(union, records, written).records;
                }
                base = clone(written);
                stamp = { version: newStamp.version, updatedAt: newStamp.updatedAt };
            }
            const dirty = !sameRecordSet(records, base);
            edited = dirty;
            // 上傳期間才刪光的留著 (記號跟著換成新版本)；已同步或還有紀錄就取消
            emptied = dirty && records.length === 0 && wasEmptied;
            if (attached()) persist(records, dirty);
            else detachedDirty = dirty;
            return { records, dirty };
        }

        function isDirty(records) {
            if (base) return !sameRecordSet(records, base);
            return edited || detachedDirty || (attached() && store.get(k.unsynced) === '1');
        }

        // 載入雲端時，本機紀錄要不要合併：要有「未上傳」標記或這個分頁改過。
        // 不能只看內容和 base 不同：舊版兩分頁可能留下「已同步、但紀錄比 base 舊」的狀態，拿來合併會誤刪雲端
        function hasLocalEdits(records) {
            if (base && sameRecordSet(records, base)) return false;
            return edited || detachedDirty || (attached() && store.get(k.unsynced) === '1');
        }

        // 別的帳號或未登入時的本機紀錄不可拿這個帳號的基準來合併
        const baseFor = (uid) => (owner !== null && owner === uid ? base : null);

        // 登出清除：只有 localStorage 還屬於這個帳號才清；之後從 localStorage 重讀
        function clear(uid) {
            if (lsOwner() === uid) store.clearLocalRecords(uid);
            const raw = open();
            return parseArray(raw) || [];
        }

        return {
            open, attached, pull, write, replaceForCloud, commitCloudSave, isDirty, hasLocalEdits, isPendingEmpty, baseFor, clear,
            getStamp: () => stamp,
            getOwner: () => owner,
            markExported: (records) => { exportedRaw = JSON.stringify(records); },
            alreadyExported: (records) => exportedRaw !== null && exportedRaw === JSON.stringify(records),
        };
    }

    const api = { cloudStampOf, sameStamp, stableStringify, recordKey, sameRecord, sameRecordSet, countChanges, mergeRecords, resolveCloudLoad, newDuplicateSlots, duplicateSlotsText, resolveCloudWrite, createTabState };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaSync = api;
})(this);
