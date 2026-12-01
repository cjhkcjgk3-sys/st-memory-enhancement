const MINUTES_PER_DAY = 1440;
const TERMINAL_STATUS = /^(?:已完成|已取消|已失败|已放弃|已拒绝|已结束)$/;
const CLOCK_STATUS = /^(?:未开始|临近|今日待履行|已到时间待处理|已过期未确认)$/;
const CHECK_MARKER = /(?:^|\n)【日程检查】[^\n]*$/;

const datePattern = /(?<!\d)(\d{4})\s*(?:[-/.]|年)\s*(\d{1,2})\s*(?:[-/.]|月)\s*(\d{1,2})日?(?!\d)/g;
const timePattern = /(?<!\d)(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)/g;

function dayNumber(match) {
    const [, year, month, day] = match.map(Number);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date.getTime() / 60000;
}

function readCalendar(value, isDeadline = false) {
    const text = String(value ?? '').normalize('NFKC').trim();
    if (!text || /日期(?:待定|未定)|约在|之后|之前/.test(text)) return null;
    const dates = [...text.matchAll(datePattern)];
    if (!dates.length || dates.length > 2) return null;
    const day = dayNumber(dates[0]);
    const endDay = dates.length === 2 ? dayNumber(dates[1]) : day;
    if (day == null || endDay == null) return null;
    const times = [...text.matchAll(timePattern)];
    if (times.length > 2 || times.some(([, h, m]) => Number(h) > 23 || Number(m) > 59)) return null;
    if (!times.length || /待定|未定|大约|上午|下午|晚上|凌晨|或|左右/.test(text)) {
        if (dates.length !== 1) return null;
        return { day, start: isDeadline ? day + MINUTES_PER_DAY - 1 : day, end: day + MINUTES_PER_DAY, dateOnly: true };
    }
    const minutes = ([, h, m]) => Number(h) * 60 + Number(m);
    const start = day + minutes(times[0]);
    if (times.length === 1 && dates.length === 1) return { day, start, end: start, point: true };
    if (times.length !== 2 || isDeadline) return null;
    const separator = text.slice(times[0].index + times[0][0].length, times[1].index);
    if (!/[-–—~～至到]/.test(separator)) return null;
    const end = endDay + minutes(times[1]) + (/次日/.test(separator) && dates.length === 1 ? MINUTES_PER_DAY : 0);
    return end > start ? { day, start, end } : null;
}

function isPast(plan, clock) {
    if (plan.point) return clock.day > plan.day;
    return clock.start >= plan.end;
}

function scheduleStatus(plan, deadline, clock) {
    if ((plan && isPast(plan, clock)) || (deadline && clock.start > deadline.start)) return '已过期未确认';
    const next = !plan || (deadline && deadline.start < plan.start) ? deadline : plan;
    if (!next) return '';
    if (!clock.dateOnly && !next.dateOnly && clock.start >= next.start) return '已到时间待处理';
    if (clock.day === next.day) return '今日待履行';
    if (!clock.dateOnly && next.start > clock.start && next.start - clock.start <= MINUTES_PER_DAY) return '临近';
    return '未开始';
}

function overlaps(first, second) {
    if (first.point && second.point) return first.start === second.start;
    if (first.point) return first.start >= second.start && first.start < second.end;
    if (second.point) return second.start >= first.start && second.start < first.end;
    return first.start < second.end && second.start < first.end;
}

function addConflict(entry, other) {
    const potential = entry.plan.dateOnly || other.plan.dateOnly;
    let range = '';
    if (!potential && !entry.plan.point && !other.plan.point) {
        const format = minute => new Date(minute * 60000).toISOString().slice(11, 16);
        range = `${format(Math.max(entry.plan.start, other.plan.start))}-${format(Math.min(entry.plan.end, other.plan.end))}`;
    }
    if (/冲突|重叠|撞期/.test(entry.base) && (entry.base.includes(other.name) || (range && entry.base.includes(range)))) return;
    const label = `${potential ? '可能与' : '时间与'}「${other.name}」冲突`;
    entry.notes.push(range ? `${label}（${range}）` : label);
}

// 只更新可计算的日期、状态和冲突提示。剧情结果与原有的待处理说明由剧情决定。
export function getScheduleUpdates(tables) {
    const clockTable = tables.find(({ columns }) => ['日期', '时间', '地点（当前描写）'].every(name => columns.includes(name)));
    const clockRow = clockTable?.content[0];
    const clock = clockRow ? readCalendar(`${clockRow[clockTable.columns.indexOf('日期')]} ${clockRow[clockTable.columns.indexOf('时间')]}`) : null;
    const changes = [];
    tables.forEach(({ columns, content }, tableIndex) => {
        const [title, planned, deadline, state, notes] = ['事项', '计划日期与时间段', '截止时间', '当前状态', '当前进展或待处理事项'].map(name => columns.indexOf(name));
        if ([title, planned, deadline, state, notes].includes(-1)) return;
        const entries = content.map((row, rowIndex) => {
            const previous = String(row[notes] ?? '');
            return {
                rowIndex, previous, base: previous.replace(CHECK_MARKER, '').trimEnd(),
                name: String(row[title] ?? '').trim(), status: String(row[state] ?? '').trim(),
                plan: readCalendar(row[planned]), deadline: readCalendar(row[deadline], true), notes: [],
            };
        });
        const active = entries.filter(entry => entry.name && !TERMINAL_STATUS.test(entry.status));
        const upcoming = active.filter(({ plan }) => plan && (!clock || (plan.point ? clock.start <= plan.start : !isPast(plan, clock))));
        for (const [index, entry] of upcoming.entries()) {
            for (const other of upcoming.slice(index + 1)) {
                if (!overlaps(entry.plan, other.plan)) continue;
                addConflict(entry, other);
                addConflict(other, entry);
            }
        }
        for (const entry of entries) {
            const { previous, base, rowIndex, status } = entry;
            const data = {};
            if (clock && entry.name && !TERMINAL_STATUS.test(status)) {
                const next = scheduleStatus(entry.plan, entry.deadline, clock);
                if (next && CLOCK_STATUS.test(status) && next !== status) data[state] = next;
                else if (next === '已过期未确认' && /^(?:待确认|进行中)$/.test(status)) entry.notes.push('计划或期限已过，结果待确认');
            }
            const labels = [...new Set(entry.notes)].join('；').replace(/[\r\n]+/g, ' ');
            const nextNotes = labels ? [base, `【日程检查】${labels}`].filter(Boolean).join('\n') : base;
            if ((labels || CHECK_MARKER.test(previous)) && previous !== nextNotes) data[notes] = nextNotes;
            if (Object.keys(data).length) changes.push({ tableIndex, rowIndex, data });
        }
    });
    return changes;
}
