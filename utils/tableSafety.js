// Identify the message and table state that an asynchronous request was based on.
export function captureTableContext(chat, piece) {
    if (!Array.isArray(chat) || !piece || !chat.includes(piece)) return null;
    return { chat, piece, swipe: piece.swipe_id, message: piece.mes, hashes: JSON.stringify(piece.hash_sheets ?? null) };
}

export function sameTableContext(snapshot, chat, piece) {
    return !!snapshot && chat === snapshot.chat && piece === snapshot.piece && chat.includes(piece)
        && piece.swipe_id === snapshot.swipe
        && piece.mes === snapshot.message
        && JSON.stringify(piece.hash_sheets ?? null) === snapshot.hashes;
}

export function stripTableEditBlocks(text, includeUnclosed = false) {
    const pattern = includeUnclosed
        ? /<tableEdit\b[^>]*>[\s\S]*?(?:<\/tableEdit\s*>|$)/gi
        : /<tableEdit\b[^>]*>[\s\S]*?<\/tableEdit\s*>/gi;
    return String(text ?? '').replace(pattern, '');
}

// 只清理发送给模型的副本，保留聊天存档里补表、回滚所需的指令。
export function stripTableEditHistory(messages) {
    if (!Array.isArray(messages)) return;
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role !== 'assistant') continue;
        if (typeof message.content === 'string') {
            const content = stripTableEditBlocks(message.content);
            if (content === message.content) continue;
            if (!content.trim() && !message.tool_calls?.length && !message.function_call) messages.splice(index, 1);
            else messages[index] = { ...message, content };
        } else if (Array.isArray(message.content)) {
            const content = message.content.flatMap(part => {
                if (part?.type !== 'text' || typeof part.text !== 'string') return [part];
                const text = stripTableEditBlocks(part.text);
                if (text === part.text) return [part];
                return text.trim() ? [{ ...part, text }] : [];
            });
            if (content.length === message.content.length && content.every((part, index) => part === message.content[index])) continue;
            if (!content.length && !message.tool_calls?.length && !message.function_call) messages.splice(index, 1);
            else messages[index] = { ...message, content };
        }
    }
}

const tableFillMarkers = new Set();

// 主 API 会重新组装消息数组，使用临时标记识别这次已有独立表格上下文的请求。
export async function requestScopedTableFill(messages, send) {
    const index = messages.findLastIndex(message => typeof message.content === 'string' && message.content.trim());
    if (index < 0) throw new Error('独立填表提示词为空');
    const marker = `<!-- st-memory-table-fill:${Math.random().toString(36).slice(2)} -->`;
    const tagged = messages.map((message, position) => position === index
        ? { ...message, content: marker + '\n' + message.content }
        : { ...message });
    tableFillMarkers.add(marker);
    try {
        return await send(tagged);
    } finally {
        tableFillMarkers.delete(marker);
    }
}

export function consumeTableFillMarker(messages) {
    if (!Array.isArray(messages) || !tableFillMarkers.size) return false;
    let found = false;
    for (const message of messages) {
        if (typeof message?.content !== 'string') continue;
        for (const marker of tableFillMarkers) {
            if (!message.content.includes(marker)) continue;
            message.content = message.content.replaceAll(marker + '\n', '').replaceAll(marker, '');
            found = true;
        }
    }
    return found;
}

// A rebuild may update existing rows, but may not silently change the schema.
export function validateRebuiltTables(tables, sheets) {
    if (!Array.isArray(tables) || !tables.length) throw new Error('整理结果中没有有效表格');
    const used = new Set();
    return tables.map((table, position) => {
        if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('整理结果包含无效表格');
        const index = table.tableIndex === undefined ? position : table.tableIndex;
        if (!Number.isInteger(index) || index < 0 || index >= sheets.length) throw new Error('整理结果中的表格编号无效');
        const sheet = table.tableUid ? sheets.find(item => item.uid === table.tableUid) : sheets[index];
        if (!sheet || (table.tableUid && table.tableIndex !== undefined && sheet !== sheets[index]) || used.has(sheet.uid))
            throw new Error('整理结果中的表格标识无效或重复');
        used.add(sheet.uid);
        const headers = sheet.getHeader().map(value => String(value ?? ''));
        if (!Array.isArray(table.columns) || table.columns.length !== headers.length ||
            table.columns.some((value, i) => String(value ?? '') !== headers[i]))
            throw new Error(`表格「${sheet.name}」的表头与原表不一致`);
        if (!Array.isArray(table.content) || table.content.some(row => !Array.isArray(row) ||
            row.length !== headers.length || row.some(value => value !== null && !['string', 'number', 'boolean'].includes(typeof value))))
            throw new Error(`表格「${sheet.name}」的行数据不完整或格式无效`);
        return { sheet, columns: headers, content: table.content.map(row => row.map(value => String(value ?? ''))) };
    });
}
