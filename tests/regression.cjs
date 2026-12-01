'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const cut = (source, start, end) => {
    const i = source.indexOf(start), j = source.indexOf(end, i);
    assert.ok(i >= 0 && j >= 0, `missing source section: ${start}`);
    return source.slice(i, j);
};
const quiet = { log() {}, warn() {}, error() {} };
const js = read('index.js'), strings = read('utils/stringUtil.js');
const recordingSource = [read('utils/scheduleChecks.js'), read('utils/tableRecording.js')]
    .join('\n').replace(/^import .*$/gm, '').replace(/^export /gm, '');
function parserContext(extra = {}) {
    const parser = cut(js, 'function parseArgs(', '/**\n * 清除表格中的所有空行').replace('export function countTableEditActions', 'function countTableEditActions');
    const params = cut(js, 'function formatParams(', '/**\n * 执行回复中得编辑标签');
    const loose = cut(strings, 'export function parseLooseDict(', '\n/**').replace('export function', 'function');
    const tag = cut(js, 'export function getTableEditTag(', '/**\n * 消息编辑时触发').replace('export function', 'function');
    const ctx = { console: quiet, ...extra };
    vm.createContext(ctx);
    vm.runInContext(`'use strict';\n${recordingSource}\n${loose}\n${parser}\n${params}\n${tag}\nthis.parse = text => {const {matches} = getTableEditTag(text); return {matches, actions: handleTableEditTag(matches).map(a => ({...a, action: classifyParams(formatParams(a.param))}))}}; this.validate = validateTableEditActions; this.prepare = prepareRecordingActions; this.rebuild = applyRebuildRecordingRules;`, ctx);
    return ctx;
}
const plain = value => JSON.parse(JSON.stringify(value));

test('tableEdit accepts common variants without treating quoted text as actions', () => {
    const ctx = parserContext();
    const input = '<TABLEEDIT mode="changes"><!-- insertRow （0，{"0":"示例 deleteRow(1, 0)","1":"保持"}） --></TABLEEDIT>';
    const result = plain(ctx.parse(input));
    assert.equal(result.matches.length, 1);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].type, 'insert');
    assert.match(result.actions[0].action.data['0'], /deleteRow\(1,\s*0\)/);
    const json = plain(ctx.parse('<tableEdit>{"operation":"insertRow","tableIndex":0,"data":{"0":"hello"}}</tableEdit>'));
    assert.equal(json.actions[0].action.data['0'], 'hello');
    assert.equal(ctx.parse('<tableEdit>insertRow(0,{"0":"x"})').matches.length, 0);
});

test('bad and truncated edits are rejected before a batch can modify rows', () => {
    const ctx = parserContext();
    const sheet = { hashSheet: [['origin', 'first', 'second']], getRowCount: () => 2 };
    const parsed = ctx.parse('<tableEdit>insertRow(0,{"0":"valid"}) updateRow(0,999,{"0":"bad"})</tableEdit>');
    assert.equal(ctx.validate(parsed.actions, [sheet]), '行编号无效');
    const truncated = ctx.parse('<tableEdit>insertRow(0,{"0":"ok"}) deleteRow(0,</tableEdit>');
    assert.ok(ctx.validate(truncated.actions, [sheet]));
    const col = ctx.parse('<tableEdit>insertRow(0,{"9":"bad"})</tableEdit>');
    assert.equal(ctx.validate(col.actions, [sheet]), '列编号或单元格数据无效');
});

function baseContext() {
    let sequence = 0;
    class Cell {
        static CellType = { sheet_origin: 'sheet_origin', column_header: 'column_header', row_header: 'row_header', cell: 'cell' };
        constructor(parent) { this.parent = parent; this.uid = `c${++sequence}`; this.type = 'cell'; this.data = {}; }
    }
    const source = read('core/table/base.js').replace(/^import .*$/gm, '').replace('export class SheetBase', 'class SheetBase');
    const ctx = { Cell, filterSavingData() {}, console: quiet };
    vm.createContext(ctx);
    vm.runInContext(`'use strict';\n${source}\nthis.SheetBase = SheetBase;`, ctx);
    return ctx;
}

test('rebuild preserves origin, zero values, column order and CSV quoting', () => {
    const { SheetBase } = baseContext();
    const sheet = new SheetBase();
    sheet.init(3, 1);
    const origin = sheet.hashSheet[0][0];
    sheet.cells.get(origin).data.note = 'keep';
    sheet.rebuildHashSheetByValueSheet([['', 'name', 'detail'], ['', 'Alice', 'a,b'], ['', 'Zero', 0]]);
    assert.equal(sheet.hashSheet[0][0], origin);
    assert.equal(sheet.cells.get(origin).data.note, 'keep');
    assert.equal(sheet.cells.get(sheet.hashSheet[2][2]).data.value, 0);
    assert.equal(sheet.getSheetCSV(), '0,Alice,"a,b"\n1,Zero,0\n');
    assert.equal(sheet.getSheetCSV(true, 'value', row => sheet.cells.get(row[1]).data.value === 'Zero'), '1,Zero,0\n');
    const before = sheet.hashSheet.map(row => [...row]);
    sheet.rebuildHashSheetByValueSheet([['', 'name', 'detail'], ['', 'Alice', 'a,b'], ['', 'Zero', 0]]);
    assert.deepEqual(plain(sheet.hashSheet), plain(before));
});

test('send-to-context setting survives serialization', async () => {
    const source = read('core/table/utils.js');
    const mod = await import('data:text/javascript,' + encodeURIComponent(source));
    const saved = mod.filterSavingData({ uid: 's', hashSheet: [], cellHistory: [], config: {}, sendToContext: false });
    assert.equal(saved.sendToContext, false);
});

test('asynchronous writes reject changed chat, swipe, message, or table', async () => {
    const mod = await import('data:text/javascript,' + encodeURIComponent(read('utils/tableSafety.js')));
    const piece = { mes: 'hello', swipe_id: 0, hash_sheets: { x: [['a']] } };
    const chat = [piece], state = mod.captureTableContext(chat, piece);
    assert.equal(mod.sameTableContext(state, chat, piece), true);
    assert.equal(mod.sameTableContext(state, [piece], piece), false);
    piece.swipe_id = 1; assert.equal(mod.sameTableContext(state, chat, piece), false); piece.swipe_id = 0;
    piece.mes = 'changed'; assert.equal(mod.sameTableContext(state, chat, piece), false); piece.mes = 'hello';
    piece.hash_sheets.x[0][0] = 'changed'; assert.equal(mod.sameTableContext(state, chat, piece), false);
});

test('rebuild rejects missing, changed or malformed fields before writing', async () => {
    const { validateRebuiltTables } = await import('data:text/javascript,' + encodeURIComponent(read('utils/tableSafety.js')));
    const sheet = { uid: 'one', name: 'People', getHeader: () => ['Name', 'Detail'] };
    const good = { tableUid: 'one', tableIndex: 0, columns: ['Name', 'Detail'], content: [['A', 'B']] };
    assert.equal(validateRebuiltTables([good], [sheet]).length, 1);
    for (const bad of [{ ...good, columns: undefined }, { ...good, columns: ['Detail', 'Name'] }, { ...good, content: [['A']] }, { ...good, tableIndex: 1 }]) {
        assert.throws(() => validateRebuiltTables([bad], [sheet]));
    }
    assert.throws(() => validateRebuiltTables([good, good], [sheet]));
});

test('table data inserted into markup is escaped', async () => {
    const { escapeHtml } = await import('data:text/javascript,' + encodeURIComponent(read('utils/escapeHtml.js')));
    assert.equal(escapeHtml(`<img src=x onerror="bad()"> & 'x'`), '&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp; &#39;x&#39;');
});

test('safeParse handles apostrophes and escaped quotes in double-quoted JSON', () => {
    const source = strings.replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const ctx = { USER: {}, console: quiet }; vm.createContext(ctx);
    vm.runInContext(`'use strict';\n${source}\nthis.parseJSONArrays = safeParse;`, ctx);
    const input = JSON.stringify([{ text: `Alice's [note] and "quote"` }]);
    assert.deepEqual(plain(ctx.parseJSONArrays(input))[0], JSON.parse(input));
});

test('main API fallback and first silent call work without a popup', async () => {
    const source = read('scripts/settings/standaloneAPI.js');
    const part = cut(source, 'async function createLoadingToast(', '/**\n * 处理 API 测试请求').replace('export async function', 'async function');
    const ctx = { console: quiet, Date, PopupConfirm: class { async show() { return false; } close() {} }, EDITOR: { generateRaw: async () => 'fallback' } };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; let loadingToast = null; ${part}\nthis.run = handleMainAPIRequest;`, ctx);
    ctx.TavernHelper = { generateRaw: async () => 'helper' };
    assert.equal(await ctx.run([{ role: 'user', content: 'test' }], null, true), 'helper');
    delete ctx.TavernHelper;
    assert.equal(await ctx.run([{ role: 'user', content: 'test' }], null, false), 'fallback');
});

test('default prompts parse and preserve custom settings during migration', async () => {
    const source = read('data/pluginSetting.js');
    for (const key of ['step_by_step_user_prompt', 'rebuild_default_system_message_template']) {
        const m = source.match(new RegExp(key + ': `([\\s\\S]*?)`'));
        assert.ok(m);
        const value = vm.runInNewContext('`' + m[1] + '`');
        assert.ok(Array.isArray(JSON.parse(value)));
    }
    const settings = read('scripts/settings/userExtensionSetting.js');
    const body = cut(settings, 'async function migrateUnchangedDefaultPrompts()', 'export async function loadSettings()');
    const saved = { message_template: 'user custom prompt', step_by_step_user_prompt: 'my custom prompt', rebuild_default_system_message_template: 'my custom rebuild' };
    const ctx = { USER: { tableBaseSetting: saved, tableBaseDefaultSettings: { message_template: 'new default' } }, crypto: webcrypto, TextEncoder, Uint8Array };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; ${body}\nthis.migrate = migrateUnchangedDefaultPrompts`, ctx);
    await ctx.migrate();
    assert.equal(saved.message_template, 'user custom prompt');
    assert.equal(saved.step_by_step_user_prompt, 'my custom prompt');
    assert.equal(saved.rebuild_default_system_message_template, 'my custom rebuild');
});

test('reply pipeline validates a batch before writing and permits a corrected retry', () => {
    const warnings = [], row = ['old', 'detail'];
    const sheet = {
        enable: true, hashSheet: [['origin', 'a', 'b'], ['r', 'a1', 'b1']], saved: 0,
        getRowCount() { return this.hashSheet.length; },
        findCellByPosition(r, c) {
            if (r !== 1 || c < 1 || c > 2) return null;
            return { newAction: (_action, props) => { row[c - 1] = props.value; } };
        },
        filterSavingData() { return { row: [...row] }; },
        loadJson(data) { row.splice(0, row.length, ...data.row); },
        save() { this.saved++; return this; },
    };
    const piece = { mes: '<tableEdit>updateRow(0,0,{"0":"new"}) updateRow(0,99,{"0":"bad"})</tableEdit>' };
    const ctx = parserContext({
        BASE: { getLastSheetsPiece: () => ({ piece: { hash_sheets: {} } }), hashSheetsToSheets: () => [sheet] },
        USER: { getContext: () => ({ chat: [] }) },
        EDITOR: { warning: x => warnings.push(x), error: x => warnings.push(x) },
        Cell: { CellAction: { editCell: 'editCell' } },
        fixUnescapedSingleQuotes: x => x,
    });
    const parse = cut(js, 'export function parseTableEditTag(', '/**\n * 直接通过编辑指令字符串执行操作').replace('export function', 'function');
    const exec = cut(js, 'function executeAction(', '/**\n * 格式化参数');
    vm.runInContext(`'use strict'; ${parse}\n${exec}\nthis.runReply = parseTableEditTag;`, ctx);
    assert.equal(ctx.runReply(piece), false);
    assert.deepEqual(row, ['old', 'detail']);
    assert.equal(sheet.saved, 0);
    assert.equal(piece.tableEditMatches, undefined);
    piece.mes = '<tableEdit>updateRow (0,0,{"0":"new"})</tableEdit>';
    assert.equal(ctx.runReply(piece), true);
    assert.equal(row[0], 'new');
    assert.equal(sheet.saved, 1);
    assert.ok(warnings.length);
});

test('an unexpected failure during edits restores the original cells', () => {
    const row = ['original'], errors = [];
    const sheet = {
        enable: true, hashSheet: [['origin', 'value'], ['r', 'v']], getRowCount: () => 2,
        findCellByPosition: () => ({ newAction() { row[0] = 'changed'; throw new Error('simulated failure'); } }),
        filterSavingData: () => ({ row: [...row] }),
        loadJson: data => row.splice(0, row.length, ...data.row),
        save() { return this; },
    };
    const piece = { mes: '<tableEdit>updateRow(0,0,{"0":"new"})</tableEdit>', hash_sheets: { sheet: [['old']] } };
    const ctx = parserContext({ BASE: { getLastSheetsPiece: () => ({ piece }), hashSheetsToSheets: () => [sheet] },
        USER: { getContext: () => ({ chat: [] }) }, EDITOR: { warning() {}, error: (...x) => errors.push(x) },
        Cell: { CellAction: { editCell: 'editCell' } }, fixUnescapedSingleQuotes: x => x });
    const parse = cut(js, 'export function parseTableEditTag(', '/**\n * 直接通过编辑指令字符串执行操作').replace('export function', 'function');
    const exec = cut(js, 'function executeAction(', '/**\n * 格式化参数');
    vm.runInContext(`'use strict'; ${parse}\n${exec}\nthis.runReply = parseTableEditTag;`, ctx);
    assert.equal(ctx.runReply(piece), false);
    assert.deepEqual(row, ['original']);
    assert.deepEqual(plain(piece.hash_sheets), { sheet: [['old']] });
    assert.equal(errors.length, 1);
});

test('custom API forwards nondefault top_p and leaves the default to the provider', async () => {
    const source = read('services/llmApi.js');
    const cls = cut(source, 'export class LLMApiService', 'export default LLMApiService').replace('export class', 'class');
    const requests = [];
    const ctx = { console: quiet, USER: { IMPORTANT_USER_PRIVACY_DATA: {} }, EDITOR: {},
        fetch: async (_url, options) => { requests.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) }; } };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; let ChatCompletionService; ${cls}\nthis.Service = LLMApiService;`, ctx);
    const custom = new ctx.Service({ api_url: 'https://example.test/v1', api_key: 'test', model_name: 'test', top_p: 0.8 });
    assert.equal(await custom.callLLM('hello'), 'ok');
    assert.equal(requests[0].top_p, 0.8);
    const standard = new ctx.Service({ api_url: 'https://example.test/v1', api_key: 'test', model_name: 'test', top_p: 1 });
    await standard.callLLM('hello');
    assert.equal('top_p' in requests[1], false);
});

test('external adapter reports a failed asynchronous save', async () => {
    const source = read('external-data-adapter.js').replace(/^import .*$/gm, '').replace(/^export default .*$/gm, '').replace(/^export /gm, '');
    const ctx = { console: quiet, Date, BASE: { getChatSheets: () => [{ enable: true }] },
        USER: { saveChat: async () => { throw new Error('save failed'); } },
        executeTableEditActions: () => true, getTableEditTag: () => ({ matches: ['insertRow(0,{"0":"x"})'] }),
        countTableEditActions: () => 1, updateSheetsView: async () => {} };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; ${source}\nthis.run = adapter.processJsonData.bind(adapter);`, ctx);
    const result = await ctx.run({ type: 'insert', tableIndex: 0, data: { '0': 'x' } });
    assert.equal(result.success, false);
    assert.match(result.message, /保存失败/);
});

function promptInjectionContext(setting) {
    const source = read('index.js');
    const promptFns = cut(source, 'export function initTableData(', '/**\n * 拆分参数').replace(/^export /gm, '');
    const injectFn = cut(source, 'async function onChatCompletionPromptReady(', '/**\n  * 宏获取提示词');
    const safeguards = read('utils/tableSafety.js').replace(/^export /gm, '');
    const sheet = { enable: true, getTableText: (_i, parts) => ['SCHEMA', ...(parts.includes('rows') ? ['PRIVATE-ROW'] : []), ...(parts.includes('editRules') ? ['RULE'] : [])].join(' ') };
    const ctx = { USER: { tableBaseSetting: setting }, BASE: { getReferencePiece: () => ({ hash_sheets: {} }), hashSheetsToSheets: () => [sheet] },
        EDITOR: { error: (...x) => { throw new Error(x.join(' ')); } }, replaceUserTag: x => x, getMesRole: () => 'system', updateSheetsView() {}, console: quiet };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; ${safeguards}\n${recordingSource}\n${promptFns}\n${injectFn}\nthis.inject = onChatCompletionPromptReady; this.sendScoped = requestScopedTableFill;`, ctx);
    return ctx;
}

test('reply-mode read and write switches expose only the requested table information', async () => {
    const setting = { isExtensionAble: true, isAiReadTable: false, isAiWriteTable: true, step_by_step: false, injection_mode: 'deep_system', deep: 0, message_template: 'FILL {{tableData}}' };
    const ctx = promptInjectionContext(setting);
    let event = { chat: [] }; await ctx.inject(event);
    assert.match(event.chat[0].content, /SCHEMA.*RULE/);
    assert.doesNotMatch(event.chat[0].content, /PRIVATE-ROW/);
    setting.isAiReadTable = true; setting.isAiWriteTable = false;
    event = { chat: [] }; await ctx.inject(event);
    assert.match(event.chat[0].content, /PRIVATE-ROW/);
    assert.doesNotMatch(event.chat[0].content, /RULE|FILL/);
    setting.isAiReadTable = false;
    event = { chat: [] }; await ctx.inject(event);
    assert.equal(event.chat.length, 0);
});

test('a scoped fill bypasses prompt-ready table injection while ordinary chat keeps it', async () => {
    const ctx = promptInjectionContext({
        isExtensionAble: true, isAiReadTable: true, isAiWriteTable: true,
        step_by_step: true, injection_mode: 'deep_system', deep: 2,
    });
    const targetMessages = [{ role: 'system', content: 'TABLE RULES' }, { role: 'user', content: 'TARGET-FLOOR' }];
    const response = await ctx.sendScoped(targetMessages, async tagged => {
        // Tavern Helper builds a new message array before emitting the event.
        const request = { chat: plain(tagged), dryRun: false };
        await ctx.inject(request);
        assert.deepEqual(request.chat, targetMessages);

        const normalChat = { chat: [{ role: 'user', content: 'CONTINUE-STORY' }], dryRun: false };
        await ctx.inject(normalChat);
        assert.match(normalChat.chat[0].content, /PRIVATE-ROW/);
        assert.equal(normalChat.chat[1].content, 'CONTINUE-STORY');
        return 'model response';
    });
    assert.equal(response, 'model response');
});

test('ordinary requests strip completed inline edits from assistant history only', async () => {
    const setting = { isExtensionAble: true, isAiReadTable: true, step_by_step: true, injection_mode: 'deep_system', deep: 0 };
    const ctx = promptInjectionContext(setting);
    const edit = '<TableEdit><!-- insertRow(0,{"0":"PRIVATE-ROW"}) --></TableEdit>';
    const toolCalls = [{ id: 'tool-1' }];
    const image = { type: 'image_url', image_url: { url: 'https://example.test/image' } };
    const saved = [
        { role: 'system', content: `Instructions ${edit}` },
        { role: 'user', content: edit },
        { role: 'assistant', content: `Story\n${edit}` },
        { role: 'assistant', content: [{ type: 'text', text: edit }, image] },
        { role: 'assistant', content: edit },
        { role: 'assistant', content: edit, tool_calls: toolCalls },
        { role: 'assistant', content: 'Continuation <tableEdit>' },
    ];
    const original = plain(saved);
    const event = { chat: [...saved] };
    await ctx.inject(event);
    assert.deepEqual(plain(event.chat.slice(0, -1)), [
        ...original.slice(0, 2),
        { role: 'assistant', content: 'Story\n' },
        { role: 'assistant', content: [image] },
        { role: 'assistant', content: '', tool_calls: toolCalls },
        original.at(-1),
    ]);
    assert.match(event.chat.at(-1).content, /PRIVATE-ROW/);
    assert.deepEqual(saved, original);
    setting.isExtensionAble = false;
    const disabled = { chat: [...saved] };
    await ctx.inject(disabled);
    assert.deepEqual(disabled.chat, original);
});

test('standalone prompt keeps the rules and sends the table once with $0 and $3', async () => {
    const refresh = read('scripts/runtime/absoluteRefresh.js');
    const execute = refresh.slice(refresh.indexOf('export async function executeIncrementalUpdateFromSummary(')).replace(/^export /gm, '');
    const safeguards = read('utils/tableSafety.js').replace(/^export /gm, '');
    const requests = [];
    const baseSetting = {};
    const ctx = {
        USER: { tableBaseSetting: baseSetting },
        $: () => ({ val: () => 0 }), JSON5: JSON, console: quiet,
        estimateTokenCount: () => 0,
        initTableData: (_event, _writeOnly, table) => `RULES\n${table}`,
        EDITOR: { info() {}, error: message => assert.fail(message) },
        handleCustomAPIRequest: async messages => { requests.push(plain(messages)); return 'suspended'; },
    };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; ${safeguards}\n${recordingSource}\n${execute}\nthis.fill = executeIncrementalUpdateFromSummary;`, ctx);
    const params = {
        target: { mes: 'Target <tableEdit><!-- old instructions -->' }, visibleHistory: [],
        originTableText: 'ONE TABLE', useMainAPI: false, canApply: () => true,
    };
    for (const content of ['$0\n$2\n$3', '\\$0\n$2\n$3']) {
        baseSetting.step_by_step_user_prompt = JSON.stringify([{ role: 'user', content }]);
        assert.equal(await ctx.fill(params), 'suspended');
    }
    assert.equal(requests[0][0].content, 'ONE TABLE\nTarget\nRULES\n表格数据已在本次请求中提供。');
    assert.equal(requests[1][0].content, '\\$0\nTarget\nRULES\nONE TABLE');
    baseSetting.step_by_step_user_prompt = JSON.stringify([{ role: 'user', content: '$0\n$2' }]);
    assert.equal(await ctx.fill({ ...params, userText: 'Move the meeting to Sunday.' }), 'suspended');
    assert.match(requests[2][0].content, /无变化时/);
    assert.equal(requests[2][1].content, 'ONE TABLE\n本轮用户消息：\nMove the meeting to Sunday.\n\n本楼 AI 回复：\nTarget');
});

test('automatic fills queue the actual received floors and reuse the newly saved table', async () => {
    const scheduler = read('scripts/runtime/separateTableUpdate.js').replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const receiver = cut(js, 'async function onMessageReceived(', '/**\n * 解析字符串中');
    const safeguards = read('utils/tableSafety.js').replace(/^export /gm, '');
    const reply = mes => ({ is_user: false, mes, swipe_id: 0 });
    const chat = [reply('opening'), reply('previous'), { is_user: true, mes: 'first user turn' }, reply('first')];
    chat[1].hash_sheets = { inventory: [['old']] };
    const requests = [];
    let releaseFirst;
    const firstResponse = new Promise(resolve => { releaseFirst = resolve; });
    let firstRequested;
    const firstStarted = new Promise(resolve => { firstRequested = resolve; });
    let finished;
    const done = new Promise(resolve => { finished = resolve; });
    const ctx = {
        USER: { tableBaseSetting: { isExtensionAble: true, step_by_step: true, confirm_before_execution: false },
            getContext: () => ({ chat }), getChatPiece: () => ({ piece: chat.at(-1) }) },
        BASE: { sheetsData: { context: [{ uid: 'inventory' }] }, Sheet: class {
            constructor(uid) { this.uid = uid; }
            markPositionCacheDirty() {}
        }, getLastSheetsPiece: floor => ({ piece: chat[floor] }) },
        getTablePromptFromSheets: sheets => sheets[0].hashSheet.flat().join(', '),
        async executeIncrementalUpdateFromSummary({ floor, target, originTableText, userText, canApply }) {
            requests.push({ floor, body: target.mes, originTableText, userText });
            if (floor === 3) {
                firstRequested();
                await firstResponse;
            }
            assert.equal(canApply(), true);
            target.hash_sheets = { inventory: [[`${originTableText}, ${target.mes}`]] };
            return 'success';
        },
        EDITOR: { error: message => assert.fail(message) },
        reloadCurrentChat: finished, updateSheetsView() {},
    };
    vm.createContext(ctx);
    vm.runInContext(`'use strict'; ${safeguards}\n${scheduler}\n${receiver}\nthis.receive = onMessageReceived;`, ctx);
    await ctx.receive(3);
    await firstStarted;
    chat.push({ is_user: true, is_system: true, mes: 'hidden user turn' }, reply('second'));
    await ctx.receive(4);
    await ctx.receive(5);
    await ctx.receive(5);
    assert.equal(requests.length, 1);
    releaseFirst();
    await done;
    await ctx.receive(5);
    assert.deepEqual(requests, [
        { floor: 3, body: 'first', originTableText: 'old', userText: 'first user turn' },
        { floor: 5, body: 'second', originTableText: 'old, first', userText: undefined },
    ]);
    assert.deepEqual(chat[5].hash_sheets, { inventory: [['old, first, second']] });
});

const recordingSheet = (name, columns, rows) => ({ name, getHeader: () => columns, getContent: () => rows });
const edit = (tableIndex, rowIndex, data) => ({ type: 'update', action: { tableIndex, rowIndex, data } });
const add = (tableIndex, data) => ({ type: 'insert', action: { tableIndex, data } });

test('recording limits treat length as a soft cap, preserve other fields and accept shorter evidence', () => {
    const ctx = parserContext();
    const people = recordingSheet('角色表', ['角色名', '性格描述', '心理状态', '其他重要信息'], [['甲', '稳重', '紧张', '随身地图'], ['乙', '冷静', '休息', '随身钥匙']]);
    const schedule = recordingSheet('日程表', ['事项', '角色及参与者', '计划日期与时间段', '详细描述'], [['交接', '乙', '2026-12-01', '携带钥匙']]);
    const logs = recordingSheet('剧情日志', ['剧情编号', '事件描述', '事件类型'], [['1', '甲通过门岗', '日常推进']]);
    const sheets = [people, schedule, logs];
    for (const [table, column, limit] of [[0, 2, 60], [0, 3, 80], [1, 3, 80], [2, 1, 100]]) {
        assert.doesNotThrow(() => ctx.prepare([edit(table, 0, { [column]: '甲'.repeat(limit) })], sheets));
        const over = '甲'.repeat(limit + 1);
        const prepared = ctx.prepare([edit(table, 0, { [column]: over })], sheets);
        assert.equal(prepared.length, 1);
        assert.equal(prepared[0].action.data[column], over);
    }
    assert.deepEqual(plain(ctx.prepare([
        edit(0, 0, { 2: '甲'.repeat(70), 1: '稳重' }), edit(0, 0, { 2: '放松' }),
    ], sheets)), [edit(0, 0, { 2: '放松' })]);
    assert.deepEqual(people.getContent(), [['甲', '稳重', '紧张', '随身地图'], ['乙', '冷静', '休息', '随身钥匙']]);
    assert.throws(() => ctx.prepare([add(0, { 0: ' 甲 ' })], sheets), /重复记录/);
    const repeated = '只在看到屋内情况后才开口';
    assert.throws(() => ctx.prepare([edit(0, 0, { 1: repeated, 3: repeated })], sheets), /内容重复/);
});

test('automatic edits protect old logs and only accept a single valid new entry', () => {
    const ctx = parserContext();
    const columns = ['事件类型', '剧情编号', '事件描述', '关联事项'];
    const rows = [['日常推进', '1', '甲进门', '无'], ['日常推进', '2', '甲问候', '无']];
    const logs = recordingSheet('剧情日志', columns, rows);
    const valid = add(0, { 0: '日常推进', 1: '3', 2: '甲交付钥匙' });
    assert.deepEqual(plain(ctx.prepare([edit(0, 1, { 3: '交接' }), valid], [logs])), [edit(0, 1, { 3: '交接' }), valid]);
    assert.throws(() => ctx.prepare([edit(0, 0, { 2: '重写旧剧情' })], [logs]), /最新一条/);
    assert.throws(() => ctx.prepare([edit(0, 1, { 1: '甲' })], [logs]), /最新一条/);
    assert.throws(() => ctx.prepare([add(0, { 0: '日常推进', 1: '2', 2: '重复编号' })], [logs]), /应为 3/);
    assert.throws(() => ctx.prepare([valid, add(0, { 0: '日常推进', 1: '4', 2: '另一事件' })], [logs]), /最多新增一条/);
    assert.throws(() => ctx.prepare([add(0, { 0: '日常推进', 1: '3', 2: '甲问候' })], [logs]), /重复记录/);
    assert.throws(() => ctx.rebuild([{ sheet: logs, columns, content: rows.slice(1) }], [logs]), /保留已有剧情日志/);
    assert.doesNotThrow(() => ctx.rebuild([{ sheet: logs, columns, content: [...rows, ['日常推进', '3', '补录事件', '无']] }], [logs]));
});

test('schedule checks use the new story clock, compare all rows and preserve factual notes', () => {
    const ctx = parserContext();
    const clock = recordingSheet('时空表', ['日期', '时间', '地点（当前描写）'], [['2026-12-05 星期六', '13:00', '庭院']]);
    const columns = ['事项', '角色及参与者', '计划日期与时间段', '截止时间', '当前状态', '当前进展或待处理事项'];
    const rows = [
        ['还钥匙', '缺席角色', '2026-12-06 14:00-15:00', '无', '未开始', '带钥匙'],
        ['核库存', '另一缺席角色', '2026-12-06 14:30-15:30', '无', '待确认', '等回应'],
        ['通话', '丙', '2026-12-06 星期日（时段待定）', '无', '未开始', ''],
        ['已取消会面', '丁', '2026-12-06 14:00-15:00', '无', '已取消', '保持取消'],
    ];
    const schedule = recordingSheet('日程表', columns, rows);
    const advance = edit(0, 0, { 0: '2026-12-06 星期日', 1: '13:00' });
    const planned = plain(ctx.prepare([advance], [clock, schedule]));
    assert.equal(planned.length, 4);
    assert.match(planned[1].action.data[5], /^带钥匙\n【日程检查】.*时间与「核库存」冲突.*可能与「通话」冲突/);
    assert.equal(planned[1].action.data[4], '今日待履行');
    assert.equal(planned[2].action.data[4], undefined);
    assert.match(planned[3].action.data[5], /可能与/);
    for (const action of planned.slice(1)) Object.assign(rows[action.action.rowIndex], action.action.data);
    const late = plain(ctx.prepare([edit(0, 0, { 0: '2026-12-06', 1: '16:00' })], [clock, schedule]));
    assert.equal(late[1].action.data[4], '已过期未确认');
    assert.equal(late[1].action.data[5], '带钥匙');
    assert.match(late[2].action.data[5], /结果待确认/);
    assert.doesNotMatch(late[2].action.data[5], /冲突/);
    assert.equal(late.some(item => item.action.tableIndex === 1 && item.action.rowIndex === 3), false);
});
