// 持有清單的登入切換、對話框與表格提示。
(function (root) {
    'use strict';

    function createOwnedPage({ getRecords, refreshDraws, canUse, render, notify, downloadJson, lookupCid, prepareLookup, renameName }) {
        const O = root.MSOwned;
        const syncApi = root.GachaOwnedSync;
        const button = document.getElementById('owned-add-pending');
        const dialog = document.getElementById('owned-account-dialog');
        const renameDialog = document.getElementById('owned-rename-dialog');
        if (!button || !dialog) return null;
        const notice = document.getElementById('owned-notice');
        const select = document.getElementById('owned-account-select');
        const storage = {
            getItem: (key) => root.localStorage.getItem(key),
            setItem: (key, value) => root.localStorage.setItem(key, value),
            get length() { return root.localStorage.length; },
            key: (index) => root.localStorage.key(index)
        };
        const locks = root.navigator.locks;
        const localStore = O?.createLocalStore({ storage, locks });
        const channel = O && typeof root.BroadcastChannel === 'function' ? new root.BroadcastChannel(O.LOCAL_KEY) : null;
        let active;
        let data = null;
        const savingEdits = new Map();

        function showNotice(message = '') {
            notice.textContent = message;
            notice.hidden = !message;
        }

        function chooseAccount(name, accounts) {
            document.getElementById('owned-account-message').textContent = '選擇「' + name + '」對應的持有帳號。';
            // 預設新建同名帳號：直接按確定時不會把角色記到別的帳號
            select.replaceChildren(
                new Option('新建同名帳號「' + name + '」', 'new', true, true),
                ...accounts.map((account) => new Option(account.name, account.id))
            );
            return new Promise((resolve) => {
                dialog.returnValue = '';
                dialog.showModal();
                dialog.addEventListener('close', () => {
                    resolve(dialog.returnValue !== 'apply' ? null
                        : select.value === 'new' ? { create: true } : { accountId: select.value });
                }, { once: true });
            });
        }

        function confirmRename({ oldText, newText, count }) {
            document.getElementById('owned-rename-message').textContent =
                '這筆紀錄少了 ' + count + ' 隻「' + oldText + '」，多了 ' + count + ' 隻「' + newText + '」。';
            document.getElementById('owned-rename-apply').textContent = '改名：持有清單那 ' + count + ' 隻跟著改名';
            return new Promise((resolve) => {
                renameDialog.returnValue = '';
                renameDialog.showModal();
                renameDialog.addEventListener('close', () => {
                    const choice = renameDialog.returnValue;
                    resolve(choice === 'different' ? false : choice === 'apply' ? true : null);
                }, { once: true });
            });
        }

        const sync = syncApi?.createOwnedSync({
            owned: O, chooseAccount, lookupCid, renameName, confirmRename,
            confirmTrash: (message) => root.confirm(message),
            newId: (prefix) => O.makeId(prefix, root.crypto.randomUUID())
        });

        function cloudStore(context) {
            const { uid, key } = context;
            const appId = root.envAppId || 'default-app-id';
            const paths = root.MSShared?.PATHS;
            const ref = (name) => {
                const path = name === 'accounts' ? paths?.ownedAccounts?.(appId, uid) : paths?.ownedUnits?.(appId, uid, name);
                return root.doc(root.db, ...(path || ['artifacts', appId, 'users', uid, 'owned_data',
                    name === 'accounts' ? 'owned_accounts' : 'owned_units_' + name]));
            };
            const checkAuth = () => {
                if (active !== context || root.firebaseAuth.currentUser?.uid !== uid) throw new Error('登入狀態已變更。');
            };
            const transact = (work) => root.runTransaction(root.db, async (transaction) => {
                checkAuth();
                const result = await work({
                    async get(name) {
                        const snapshot = await transaction.get(ref(name));
                        checkAuth();
                        return snapshot.exists() ? snapshot.data() : null;
                    },
                    set(name, value) {
                        checkAuth();
                        transaction.set(ref(name), value);
                    }
                });
                checkAuth();
                return result;
            });
            return O.createCloudStore({
                localStore, storage, locks, key, uid, transact,
                async confirmImport() {
                    checkAuth();
                    return root.confirm('這台裝置的本機清單已併入另一個帳號，要也併入目前登入的帳號嗎？');
                },
                onInvalidLocal() {
                    checkAuth();
                    showNotice('本機持有清單格式錯誤，未併入雲端。');
                },
                backup(cloud) {
                    checkAuth();
                    downloadJson(cloud, 'owned_cloud_backup_' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
                }
            });
        }

        function enqueue(work, failure, isChange = false) {
            const context = active;
            if (!context?.store || !sync || typeof context.store.update !== 'function') {
                showNotice('無法載入持有角色清單，請重新整理頁面。');
                return Promise.resolve();
            }
            const checkActive = () => {
                if (active !== context || (isChange && !canUse())) throw new Error('抽卡資料的登入狀態已變更或尚未就緒。');
            };
            const setData = (loaded) => {
                checkActive();
                data = loaded;
                render();
            };
            context.queue = context.queue.then(async () => {
                if (active !== context) return;
                checkActive();
                if (!context.ready) {
                    showNotice();
                    const loaded = context.uid ? await context.store.importLocal() : await context.store.read();
                    setData(loaded);
                    context.ready = true;
                    if (context.uid) channel?.postMessage(context.key);
                }
                await work(context, setData, checkActive);
            }).catch((cause) => {
                if (active !== context) return;
                console.warn('[OWNED]', cause);
                const message = failure + (cause.message ? ' ' + cause.message : '');
                showNotice(message);
                if (isChange) notify(message);
                render();
            });
            return context.queue;
        }

        function refresh() {
            return enqueue(async (context, setData) => {
                if (context.ready) setData(await context.store.read());
            }, '無法讀取持有清單。');
        }

        function open(user) {
            const uid = user?.uid || null;
            if (active && active.uid === uid) return;
            const key = JSON.stringify([root.envAppId || 'default-app-id', uid]);
            if (dialog.open) dialog.close();
            if (renameDialog?.open) renameDialog.close();
            savingEdits.clear();
            data = null;
            active = { uid, key, queue: Promise.resolve(), ready: false };
            active.store = uid ? O && cloudStore(active) : localStore;
            showNotice();
            render();
            enqueue(() => {}, '無法讀取或併入持有清單。');
        }

        function apply(change) {
            showNotice();
            return enqueue(async (context, setData, checkActive) => {
                const changes = change();
                const edited = changes.after.find(({ id }) => id === changes.editedRecordId);
                const original = changes.before?.find(({ id }) => id === changes.editedRecordId);
                await sync.apply(context.store, {
                    ...changes, prepareLookup, checkActive,
                    checkRename() {
                        if (edited && !getRecords().some(({ id, notes, tag }) =>
                            id === edited.id && notes === edited.notes && tag === edited.tag)) {
                            throw new Error('這筆抽卡紀錄已再次變更，請重新確認紀錄與持有清單。');
                        }
                    },
                    onRenameCancelled() {
                        showNotice(changes.cancelEdit(original, edited, showNotice));
                    },
                    onSaved(loaded, changed) {
                        setData(loaded);
                        if (context.uid && changed) channel?.postMessage(context.key);
                    }
                });
            }, '持有清單更新失敗，請確認抽卡紀錄與持有角色。', true);
        }

        function commit(saveRecords, change) {
            if (!syncApi) {
                saveRecords();
                showNotice('無法載入持有角色清單，請重新整理頁面。');
                return;
            }
            return syncApi.saveThenSync(saveRecords, (saved) => {
                const changes = change(saved);
                const { editedRecordId } = changes;
                if (editedRecordId === undefined) return apply(() => changes);
                savingEdits.set(editedRecordId, changes);
                return apply(() => changes).finally(() => {
                    if (savingEdits.get(editedRecordId) !== changes) return;
                    savingEdits.delete(editedRecordId);
                    render();
                });
            });
        }

        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                await apply(() => ({ after: getRecords().map((record) => ({ ...record })), manual: true }));
            } finally {
                button.disabled = false;
            }
        });
        root.addEventListener('storage', (event) => {
            if (event.key === O?.LOCAL_KEY && !active?.uid) refresh();
        });
        root.addEventListener('focus', refresh);
        if (channel) channel.onmessage = (event) => {
            if (!active?.uid || event.data !== active.key) return;
            enqueue(async (context, setData, checkActive) => {
                const loaded = await context.store.read();
                checkActive();
                if (data && canUse()) {
                    const records = getRecords();
                    const alreadyPending = new Set(syncApi.pendingRecords(records, data, renameName));
                    // 果實分配可能剛在同一筆交易改了雲端抽卡紀錄和角色來源。
                    if (syncApi.pendingRecords(records, loaded, renameName).some((record) => !alreadyPending.has(record))) {
                        await refreshDraws();
                    }
                }
                setData(loaded);
            }, '無法讀取持有清單。');
        };

        return {
            open, commit, refresh,
            pendingIds(records) {
                const pending = canUse() && syncApi
                    ? syncApi.pendingRecords(records.filter(({ id }) => !savingEdits.has(id)), data || { units: {} }, renameName) : [];
                button.hidden = pending.length === 0;
                return new Set(data ? pending.map(({ id }) => id) : []);
            }
        };
    }

    root.GachaOwnedPage = { createOwnedPage };
})(this);
