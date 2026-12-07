// 執行：node --test tests/
// 角色名稱顯示 (display.js)：只換畫面文字，不可改到紀錄
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createNameDisplay } = require('../display.js');
const { getCleanNotes, rankCharacters, formatCharacterString, recordedCharactersOf,
    characterCounts, adjustCharacterCount } = require('../notes.js');
const pools = require('../../monster-strike-gacha-data/pools.js');

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const strip = (html) => html.replace(/<[^>]*>/g, '');
const ROSTER = {
    characters: [
        { id: 1, name: '莫比烏斯', forms: [{ form: '獸神化', name: '夢世界的「掌握者」 莫比烏斯' }, { form: '真獸神化', tr: '夢之王 莫比烏斯' }] },
        { id: 2, name: '惡意', forms: [{ form: '獸神化', name: '<img src=x onerror="a()">' }] },
        { id: 3, name: '亞森', forms: [] }
    ]
};
function make(mode = 'final', lib = pools, roster = ROSTER) {
    const d = createNameDisplay(lib, esc);
    if (roster) d.setRoster(JSON.parse(JSON.stringify(roster)));
    d.setMode(mode);
    return d;
}

test('各模式換名：保留分隔符號、數量、同名編號與註記', () => {
    const d = make('獸神化');
    assert.equal(strip(d.notesHtml('莫比烏斯*2、亞森、莫比烏斯-2(擊種)', 'honke')),
        '夢世界的「掌握者」 莫比烏斯*2、亞森、夢世界的「掌握者」 莫比烏斯-2(擊種)');
    assert.match(d.notesHtml('莫比烏斯*2', 'honke'), /title="原名：莫比烏斯"/);
    assert.doesNotMatch(d.notesHtml('莫比烏斯', 'honke'), /譯/);
});

test('譯名標「譯」，官方名稱不標', () => {
    const html = make('final').nameHtml('莫比烏斯');
    assert.match(html, /夢之王 莫比烏斯<span class="name-tr-badge"[^>]*>譯<\/span>/);
});

test('base、不認得的模式、寶珠、查不到、沒有該形態：和原本完全一樣', () => {
    const notes = '莫比烏斯*2、<b>亞森</b>, 無名氏 x3、11顆';
    for (const mode of ['base', '不存在的模式', null]) assert.equal(make(mode).notesHtml(notes, 'honke'), esc(notes));
    assert.equal(make('final').notesHtml('莫比烏斯、11顆', 'orb'), '莫比烏斯、11顆');
    assert.equal(make('final').notesHtml('無名氏*3、亞森', 'honke'), '無名氏*3、亞森');
    assert.equal(make('神化').notesHtml('莫比烏斯', 'honke'), '莫比烏斯');
    assert.equal(make('final').notesHtml('', 'honke'), '');
    assert.equal(make('final').notesHtml(undefined, 'honke'), '');
});

test('pools.js 沒載入、舊版沒有函式、名冊沒讀到：和原本完全一樣且不丟錯', () => {
    const old = { splitCharacterName: pools.splitCharacterName, buildCharacterIndex: pools.buildCharacterIndex };
    for (const d of [make('final', null), make('final', old), make('final', pools, null), make('final', pools, {})]) {
        assert.equal(d.notesHtml('莫比烏斯*2、亞森', 'honke'), '莫比烏斯*2、亞森');
        assert.equal(d.nameHtml('莫比烏斯'), '莫比烏斯');
        assert.equal(d.shownName('莫比烏斯'), null);
    }
    assert.deepEqual(make('final', old).modes, []);
    assert.equal(make('final', null).readMode(() => 'final'), false);
});

const FORM = '夢世界的「掌握者」莫比烏斯';

test('排行：本名、形態與帶註記的同名編號合計，使用名冊本名，常駐分開', () => {
    const d = make();
    const records = [{ notes: `${FORM}*2、莫比烏斯-2(同族)、一休` }, { notes: '莫比烏斯、聖德太子' }];
    assert.deepEqual(rankCharacters(records, d.characterKey, d.characterBaseName), [
        { name: '莫比烏斯', count: 4 }, { name: '一休', count: 1 }, { name: '聖德太子', count: 1 }
    ]);
});

test('排行渲染：依模式換名，顯示譯標與名冊本名提示', () => {
    const src = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
    const render = src.match(/^    const CHAR_RANK_LIMIT = .*;\r?\n    function renderCharRankStats\([\s\S]*?^    }/m)[0];
    const nameDisplay = make('base');
    const container = {};
    const renderRank = vm.runInNewContext(render + '\nrenderCharRankStats', {
        rankCharacters, nameDisplay, characterKey: nameDisplay.characterKey, nameHtml: nameDisplay.nameHtml,
        escapeHtml: esc, $: () => container
    });
    const records = [{ notes: `${FORM}*2、莫比烏斯` }];
    renderRank(records);
    assert.match(container.innerHTML, /title="莫比烏斯">莫比烏斯<\/span>/);
    nameDisplay.setMode('final');
    renderRank(records);
    assert.match(container.innerHTML, /title="夢之王 莫比烏斯（原名：莫比烏斯）"><span class="shown-name">夢之王 莫比烏斯<span class="name-tr-badge"[^>]*>譯<\/span>/);
    assert.match(container.innerHTML, /class="trend-value">3 隻<\/span>/);
});

test('角色按鈕：曾記過的角色去重，徽章加總，點加減保留原有形態名稱', () => {
    const d = make();
    const notes = `${FORM}-2(擊種)*2、莫比烏斯、一休、聖德太子`;
    const records = [{ event: '同一期', notes }, { event: '另一期', notes: '亞森' }];
    assert.deepEqual(recordedCharactersOf(records, '同一期', pools.baseCharacterName, d.characterKey), [FORM, '一休', '聖德太子']);
    assert.deepEqual([...characterCounts(notes, 'collab', d.characterKey)], [['cid:1', 3], ['一休', 1], ['聖德太子', 1]]);
    assert.equal(adjustCharacterCount(`${FORM}-2(擊種)、一休`, '莫比烏斯', 1, 'collab', d.characterKey), `${FORM}-2(擊種)*2、一休`);
    assert.equal(adjustCharacterCount(`${FORM}-2(擊種)、一休`, '莫比烏斯', -1, 'collab', d.characterKey), '一休');
    assert.equal(adjustCharacterCount('一休', '聖德太子', -1, 'collab', d.characterKey), '一休');
});

test('pools.js 有角色查詢但尚無角色比對鍵，統計與按鈕保留名稱比對', () => {
    const d = make('base', { ...pools, characterKey: undefined });
    assert.equal(d.characterId(FORM), 1);
    assert.equal(d.characterKey(FORM), FORM);
    assert.equal(d.characterBaseName(FORM), FORM);
    assert.equal(characterCounts(FORM, 'collab', d.characterKey).has(d.characterKey('莫比烏斯')), false);
});

test('名冊裡的名稱與紀錄文字都跳脫', () => {
    const html = make('final').notesHtml('惡意、<script>', 'honke');
    assert.doesNotMatch(html, /<img|<script/);
    assert.match(html, /&lt;img src=x onerror=&quot;a\(\)&quot;&gt;/);
});

test('名稱修正套用到查詢，畫面保留原名在 title', () => {
    const d = make('獸神化');
    assert.equal(d.nameHtml('莫比'), '莫比');
    d.setFixes(pools.readNameFixes({ renames: [{ from: '莫比', to: '莫比烏斯' }] }));
    assert.match(d.nameHtml('莫比'), /title="原名：莫比">夢世界的「掌握者」 莫比烏斯/);
});

test('讀設定：readMode 回傳有沒有變，讀取丟例外用 base', () => {
    const d = make('base');
    const get = (v) => (k) => (k === pools.NAME_MODE_KEY ? v : null);
    assert.equal(d.readMode(get('final')), true);
    assert.equal(d.readMode(get('final')), false);
    assert.equal(d.getMode(), 'final');
    assert.equal(d.readMode(() => { throw new Error('blocked'); }), true);
    assert.equal(d.getMode(), 'base');
    assert.equal(d.modeKey, 'ms.shared.nameMode');
});

test('不寫回紀錄：每個模式畫過後，紀錄、匯出內容、統計、格式化結果逐字相同', () => {
    const records = [
        { id: 1, date: '2026-11-01', event: 'E', account: 'A', pulls: 10, notes: '莫比烏斯*2、亞森-2(擊種)', tag: 'honke' },
        { id: 2, date: '2026-11-02', event: 'E', account: 'B', pulls: 0, notes: '11顆', tag: 'orb' }
    ];
    records.forEach(Object.freeze);
    const exported = JSON.stringify(records, null, 2);
    const ranked = JSON.stringify(rankCharacters(records));
    const formatted = records.map((r) => formatCharacterString(r.notes, r.tag));
    const d = make('base');
    for (const m of pools.NAME_MODES) {
        d.setMode(m.value);
        records.forEach((r) => d.notesHtml(getCleanNotes(r.notes), r.tag));
        rankCharacters(records).forEach(({ name }) => d.nameHtml(name));
        assert.equal(JSON.stringify(records, null, 2), exported, m.value);
        assert.equal(JSON.stringify(rankCharacters(records)), ranked, m.value);
        assert.deepEqual(records.map((r) => formatCharacterString(r.notes, r.tag)), formatted, m.value);
    }
});

test('script.js：換名函式只用在畫面，角色按鈕的 data-name 是原名', () => {
    const src = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
    assert.equal((src.match(/dataset\.name = name;/g) || []).length, 2);
    assert.match(src, /btn\.innerHTML = nameHtml\(name, false\);/);
    // 用到換名函式的程式行不可以寫輸入框、紀錄、data 屬性、存檔、匯出
    for (const line of src.split('\n')) {
        if (!/nameHtml\(|notesHtml\(|shownName\(/.test(line)) continue;
        const code = line.replace(/\/\/.*$/, '');
        assert.doesNotMatch(code, /\.value\s*=|\.notes\s*=|dataset|setAttribute|store\.|downloadJson|saveData/, line);
    }
});
