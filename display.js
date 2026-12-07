// =====================================================
// 角色名稱顯示：把紀錄裡的名稱換成要顯示的形態名稱 (純函式，只產生畫面文字，不改任何傳入的資料)
// 換名規則與模式清單由角色圖鑑的 pools.js (displayCharacterName、NAME_MODES) 提供，這裡不放副本
// 瀏覽器：window.GachaDisplay；Node (測試)：require('./display.js')
// =====================================================
(function (root) {
    'use strict';

    const SEP_RE = /([,，、;；+\s]+)/;       // 角色的分隔符號 (同 notes.js)，要原樣留在畫面上
    const TOKEN_RE = /^(.+?)([*×]\d+)?$/;    // 存檔格式「角色*數量」

    // lib：window.CharacterPools (可能沒載入或是沒有這些函式的舊版，此時一律不換名)
    function createNameDisplay(lib, escapeHtml) {
        const ready = !!lib && typeof lib.buildCharacterIndex === 'function' && typeof lib.displayCharacterName === 'function'
            && typeof lib.readNameMode === 'function' && Array.isArray(lib.NAME_MODES) && !!lib.NAME_MODE_KEY;
        let roster = null;
        let fixes = null;
        let index = null;
        let mode = 'base';
        const rebuild = () => { index = ready && roster ? lib.buildCharacterIndex(roster, { fixes }) : null; };

        // 要換成的名稱 → { name, translated }；不用換 (base、沒有名冊、查不到、名稱一樣) 回傳 null
        function shownName(name) {
            if (!index || mode === 'base' || !name) return null;
            const shown = lib.displayCharacterName(index, name, mode);
            return shown && shown.name && shown.name !== name ? shown : null;
        }

        const trBadge = (shown) => (shown.translated ? '<span class="name-tr-badge" title="非官方譯名">譯</span>' : '');

        // 單一名稱的 HTML：不用換時就是跳脫後的原名
        //   withTitle 給 false：外層元素自己的 title 已經看得到原名，這裡不再加
        function nameHtml(name, withTitle = true) {
            const shown = shownName(name);
            if (!shown) return escapeHtml(name);
            const title = withTitle ? ` title="原名：${escapeHtml(name)}"` : '';
            return `<span class="shown-name"${title}>${escapeHtml(shown.name)}${trBadge(shown)}</span>`;
        }

        // 「獲得角色」整串的 HTML：只換名稱，分隔符號與數量照原樣；寶珠紀錄不換
        function notesHtml(notes, tag) {
            const text = String(notes == null ? '' : notes);
            if (!index || mode === 'base' || tag === 'orb') return escapeHtml(text);
            return text.split(SEP_RE).map((part, i) => {
                const m = i % 2 === 0 ? part.match(TOKEN_RE) : null;
                return m ? nameHtml(m[1]) + escapeHtml(m[2] || '') : escapeHtml(part);
            }).join('');
        }

        return {
            modes: ready ? lib.NAME_MODES : [],
            modeKey: ready ? lib.NAME_MODE_KEY : null,
            hasRoster: () => !!index,
            getMode: () => mode,
            characterId: (name) => index && lib.lookupCharacter?.(index, name)?.id || null,
            characterKey: (name) => lib?.characterKey?.(index, name, name) ?? name,
            characterBaseName: (name) => lib?.characterKey && lib.lookupCharacter?.(index, name)?.name || name,
            setRoster(data) { roster = data; rebuild(); },
            setFixes(value) { fixes = value; rebuild(); },
            // get：讀設定的函式 (key → 字串或 null)。回傳模式有沒有變
            readMode(get) {
                const next = ready ? lib.readNameMode(get) : 'base';
                const changed = next !== mode;
                mode = next;
                return changed;
            },
            // 選了新的模式 (不認得就當 base)
            setMode(value) { mode = ready && lib.NAME_MODES.some((m) => m.value === value) ? value : 'base'; },
            shownName, nameHtml, notesHtml
        };
    }

    const api = { createNameDisplay };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.GachaDisplay = api;
})(this);
