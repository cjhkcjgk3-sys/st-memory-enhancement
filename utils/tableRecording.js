import { getScheduleUpdates } from './scheduleChecks.js';

const fieldRules = [
    ['心理状态', '角色名', '20～40', 60, '只记有依据的当前情绪、心理活动及行为倾向，整格替换，排除性格、外貌和过去的心理或经过。'],
    ['其他重要信息', '角色名', '30～60', 80, '只记其余字段无法容纳的长期人物信息，避免复述其他列或记流水账。'],
    ['详细描述', '计划日期与时间段', '30～60', 80, '只记事项内容、要求和条件，避开独立列已有的参与者、时间、地点、进度及结果。'],
    ['事件描述', '剧情编号', '40～80', 100, '只记核心事件、关键行为、结果和必要因果，省略文学修饰、无关细节和旧剧情。'],
];

export const tableRecordingInstructions = '逐表核对本轮，依据明确发生、具有记忆价值的事实增改。仅修改实际受影响的字段，整格替换并保留仍有效的信息。缺席或仅登场不构成改档依据，禁止推测、错列和重复登记。无变化时输出空的 <tableEdit><!-- --></tableEdit>。';

const has = (columns, ...names) => names.every(name => columns.includes(name));
const logTable = columns => has(columns, '剧情编号', '事件描述', '事件类型');
const scheduleTable = columns => has(columns, '事项', '角色及参与者', '计划日期与时间段');
const personTable = columns => has(columns, '角色名') && ['心理状态', '角色对<user>关系', '对<user>关系'].some(name => columns.includes(name));
const limitsFor = columns => fieldRules.filter(([field, anchor]) => has(columns, field, anchor));

export function getTableRecordingInstructions(columns, rebuilding = false) {
    const rules = limitsFor(columns).map(([field, , length, maximum, duty]) =>
        `${field} ${length}字，尽量不超过${maximum}字。${duty}`);
    if (rules.length) rules.push('篇幅以更新后单格全文为准，依据不足可低于目标，不凑字数、不累加失效内容。');
    if (scheduleTable(columns)) rules.push('用最新剧情时空核对所有未结束事项，包含相关角色缺席的事项。确定的到期和时段重叠由插件复查；仅记有依据的进展、结果和通行条件，时间不明时保留不确定性，勿擅自完成或改约。');
    if (logTable(columns)) rules.push(`保留旧日志，${rebuilding ? '补录此前缺失的事件' : '有实际进展时本轮最多增一条'}，剧情编号从现有最大值顺增。只有有依据的补充或纠正才改最新一条的描述、类型或关联事项。`);
    return rules.join('\n');
}

export function clarifyRecordingTemplate(template) {
    return template.split('\n').filter(line => !/^\s*(?:insertRow\([01245],|updateRow\(4, 1,).*(?:冬天\/下雪|体重60kg\/黑色长发|制服\/短发|依赖\/喜欢|破坏表白失败|社团赛奖品|悠悠向<user>表白", 2:)/.test(line))
        .join('\n')
        .replace(/每次回复都必须根据剧情在正确的位置进行增、删、改操作，禁止捏造信息和填入未知。/g,
            '每次回复都核对表格，只在有明确依据时写入；无变化时输出空填表标签。')
        .replace(/^\s*-社交表格\(tableIndex: 2\)中禁止出现对<user>的态度。反例 \(禁止\)：.*$/gm, '');
}

const cleanText = value => String(value ?? '').normalize('NFKC').trim();
const matchText = value => cleanText(value).replace(/\s+/g, '').toLowerCase();
function idNumber(value) {
    const text = cleanText(value);
    const id = Number(text);
    return /^\d+$/.test(text) && Number.isSafeInteger(id) ? id : 0;
}
const logEditFields = new Set(['事件描述', '事件类型', '关联事项']);

function checkFields(table, row, before, index) {
    const { columns, sheet } = table;
    for (const [field, , , max] of limitsFor(columns)) {
        const column = columns.indexOf(field);
        if (row[column] !== before?.[column]) {
            const length = [...String(row[column] ?? '')].filter(character => !/\s/u.test(character)).length;
            if (length > max) console.warn(`「${sheet.name}」第 ${index + 1} 行「${field}」${length} 字，超过建议上限 ${max} 字，仍将写入`);
        }
        const content = matchText(row[column]);
        // 短状态和占位词在不同字段中可能都合理，只拦截整段重复。
        if (content.length < 8) continue;
        const previous = matchText(before?.[column]);
        const duplicate = columns.find((_, other) => other !== column && content === matchText(row[other]) &&
            (content !== previous || content !== matchText(before?.[other])));
        if (duplicate) throw new Error(`「${sheet.name}」第 ${index + 1} 行「${field}」与「${duplicate}」内容重复`);
    }
}

function duplicateKeys(columns, row) {
    const at = name => matchText(row[columns.indexOf(name)]);
    const keys = [];
    if (personTable(columns) && at('角色名')) keys.push(`角色名 ${at('角色名')}`);
    if (scheduleTable(columns) && at('事项')) keys.push(`日程 ${[at('事项'), at('角色及参与者'), at('计划日期与时间段')].join(' / ')}`);
    if (logTable(columns)) {
        const id = idNumber(row[columns.indexOf('剧情编号')]);
        if (id) keys.push(`剧情编号 ${id}`);
        if (at('事件描述')) keys.push(`事件 ${[at('日期'), at('地点'), at('事件描述')].join(' / ')}`);
    }
    return keys;
}

function checkDuplicates({ columns, content, original, sheet }) {
    const counts = new Map();
    for (const row of original) for (const key of duplicateKeys(columns, row)) counts.set(key, (counts.get(key) ?? 0) + 1);
    const seen = new Map();
    for (const row of content) for (const key of duplicateKeys(columns, row)) {
        const count = (seen.get(key) ?? 0) + 1;
        if (count > Math.max(1, counts.get(key) ?? 0)) throw new Error(`「${sheet.name}」出现重复记录（${key}）`);
        seen.set(key, count);
    }
}

function nextLogId(columns, rows) {
    const index = columns.indexOf('剧情编号');
    return rows.reduce((max, row) => Math.max(max, idNumber(row[index])), 0) + 1;
}

function checkLogInsert(columns, row, next) {
    if (idNumber(row[columns.indexOf('剧情编号')]) !== next) throw new Error(`新的剧情编号应为 ${next}`);
    if (!cleanText(row[columns.indexOf('事件描述')]) || !cleanText(row[columns.indexOf('事件类型')]))
        throw new Error('新增剧情日志须填写事件描述和事件类型');
}

function readTable(sheet) {
    const columns = sheet.getHeader?.() ?? [];
    const original = sheet.getContent?.() ?? [];
    return { sheet, columns, original, content: [...original], logAdded: false };
}

export function prepareRecordingActions(actions, sheets) {
    const tables = sheets.map(readTable);
    const merged = [];
    const updates = new Map();
    for (const item of actions) {
        if (item.type !== 'update') { merged.push(item); continue; }
        const { tableIndex, rowIndex, data } = item.action;
        const key = `${tableIndex}/${rowIndex}`;
        if (!updates.has(key)) {
            const mergedAction = { ...item, action: { tableIndex, rowIndex, data: {} } };
            updates.set(key, mergedAction);
            merged.push(mergedAction);
        }
        for (const [column, value] of Object.entries(data)) updates.get(key).action.data[Number(column)] = value;
    }
    const prepared = [];
    for (const item of merged) {
        const { tableIndex, rowIndex, data } = item.action;
        const table = tables[tableIndex];
        const { columns, content } = table;
        if (!columns.length || !table.sheet.getContent) { prepared.push(item); continue; }
        const isLog = logTable(columns);
        if (item.type === 'delete') {
            if (isLog) throw new Error('自动填表保留剧情日志。如需明确删除，请在数据页操作');
            content.splice(rowIndex, 1);
        } else if (item.type === 'insert') {
            const row = columns.map((_, index) => data[index]);
            checkFields(table, row, null, content.length);
            if (isLog) {
                if (table.logAdded) throw new Error('每轮最多新增一条剧情日志');
                checkLogInsert(columns, row, nextLogId(columns, content));
                table.logAdded = true;
            }
            content.push(row);
        } else {
            const before = content[rowIndex];
            const changed = Object.entries(data).filter(([index, value]) => String(value) !== String(before[index] ?? ''));
            if (!changed.length) continue;
            if (isLog && (rowIndex !== table.original.length - 1 || changed.some(([index]) => !logEditFields.has(columns[index]))))
                throw new Error('剧情日志只允许更新最新一条的事件描述、类型或关联事项');
            const row = [...before];
            for (const [index, value] of changed) row[index] = value;
            checkFields(table, row, before, rowIndex);
            content[rowIndex] = row;
            item.action.data = Object.fromEntries(changed);
        }
        prepared.push(item);
    }
    for (const table of tables) checkDuplicates(table);
    for (const action of getScheduleUpdates(tables)) prepared.push({ type: 'update', action });
    return prepared;
}

export function applyRebuildRecordingRules(prepared, sheets) {
    const tables = sheets.map(readTable);
    const bySheet = new Map(prepared.map(result => [result.sheet, result]));
    for (const table of tables) {
        const proposed = bySheet.get(table.sheet);
        if (!proposed) continue;
        const { columns, original } = table;
        table.content = proposed.content;
        const isLog = logTable(columns);
        if (isLog && proposed.content.length < original.length) throw new Error('表格整理必须保留已有剧情日志');
        let next = isLog ? nextLogId(columns, original) : 0;
        proposed.content.forEach((row, index) => {
            const before = original[index]?.map(value => String(value ?? ''));
            checkFields(table, row, before, index);
            if (!isLog) return;
            if (!before) checkLogInsert(columns, row, next++);
            else if (row.some((value, col) => value !== before[col] && (index < original.length - 1 || !logEditFields.has(columns[col]))))
                throw new Error('表格整理必须保留旧剧情日志及其编号');
        });
        checkDuplicates(table);
    }
    for (const { tableIndex, rowIndex, data } of getScheduleUpdates(tables)) {
        const table = tables[tableIndex];
        const row = [...table.content[rowIndex]];
        for (const [index, value] of Object.entries(data)) row[index] = value;
        table.content[rowIndex] = row;
        if (!bySheet.has(table.sheet)) bySheet.set(table.sheet, { sheet: table.sheet, columns: table.columns, content: table.content });
    }
    return [...bySheet.values()];
}
