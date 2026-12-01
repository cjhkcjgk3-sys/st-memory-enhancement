import {BASE, EDITOR, SYSTEM, USER} from '../../core/manager.js';
import { executeIncrementalUpdateFromSummary } from "./absoluteRefresh.js";
import { newPopupConfirm } from '../../components/popupConfirm.js';
import { reloadCurrentChat } from "/script.js";
import { getTablePromptFromSheets } from "../../index.js";
import { captureTableContext, sameTableContext } from "../../utils/tableSafety.js";

const fillQueue = [];
const completedAutoFills = new WeakMap();
let activeFill;

/**
 * 初始化两步总结所需的数据
 * @param chat
 * */
function InitChatForTableTwoStepSummary(chat) {
    // 如果currentPiece.uid未定义，则初始化为随机字符串
    if (chat.uid === undefined) {
        chat.uid = SYSTEM.generateRandomString(22);
    }
    // 如果currentPiece.uid_that_references_table_step_update未定义，则初始化为{}
    if (chat.two_step_links === undefined) {
        chat.two_step_links = {};
    }
    // 如果currentPiece.uid_that_references_table_step_update未定义，则初始化为{}
    if (chat.two_step_waiting === undefined) {
        chat.two_step_waiting = {};
    }
}

/**
 * 获取当前滑动对话的唯一标识符
 * @param chat
 * @returns {string}
 */
function getSwipeUid(chat) {
    // 初始化chat
    InitChatForTableTwoStepSummary(chat);
    // 获取当前swipe的唯一标识符
    const swipeUid = `${chat.uid}_${chat.swipe_id}`;
    // 检查当前swipe是否已经存在必要的数据结构
    if (!(swipeUid in chat.two_step_links)) chat.two_step_links[swipeUid] = [];
    if (!(swipeUid in chat.two_step_waiting)) chat.two_step_waiting[swipeUid] = true;
    return swipeUid;
}

function isVisibleReply(message) {
    return message?.is_user === false && message.is_system !== true;
}

function autoFillEnabled() {
    return USER.tableBaseSetting.isExtensionAble !== false && USER.tableBaseSetting.step_by_step === true;
}

function sameReply(left, right) {
    return left?.piece === right.piece && left.swipe === right.swipe && left.message === right.message;
}

function fillStillCurrent({ automatic, followLatest, floor, snapshot }) {
    const { chat, piece } = snapshot;
    return (!automatic || autoFillEnabled()) && chat[floor] === piece && isVisibleReply(piece) &&
        (!followLatest || chat.findLastIndex(isVisibleReply) === floor) &&
        sameTableContext(snapshot, USER.getContext().chat, piece);
}

export async function TableTwoStepSummary(mode, requestedFloor) {
    const automatic = mode === 'auto';
    if (automatic && !autoFillEnabled()) return;
    if (!automatic && activeFill) {
        EDITOR.info('独立填表正在进行，请等本次完成。');
        return;
    }

    const chat = USER.getContext().chat ?? [];
    const floor = requestedFloor == null ? chat.findLastIndex(isVisibleReply) : Number(requestedFloor);
    const target = chat[floor];
    if (!isVisibleReply(target)) {
        if (!automatic) EDITOR.warning(requestedFloor === undefined ? '当前聊天没有可填表的 AI 回复。' : '请填写一条可见的 AI 回复的楼层号。');
        return;
    }

    const snapshot = captureTableContext(chat, target);
    if (automatic && (sameReply(activeFill?.snapshot, snapshot) || sameReply(completedAutoFills.get(target), snapshot) ||
        fillQueue.some(fill => sameReply(fill.snapshot, snapshot)))) return;

    fillQueue.push({ automatic, followLatest: !automatic && requestedFloor === undefined, floor, snapshot });
    await drainFillQueue();
}

async function drainFillQueue() {
    if (activeFill) return;
    let lastSavedFill;
    while (fillQueue.length) {
        const fill = fillQueue.shift();
        if (!fillStillCurrent(fill)) continue;
        activeFill = fill;
        try {
            if (await fillTables(fill) === 'success') {
                lastSavedFill = fill;
                if (fill.automatic) completedAutoFills.set(fill.snapshot.piece, fill.snapshot);
            }
        } catch (error) {
            EDITOR.error('独立填表失败', error.message, error);
        } finally {
            activeFill = undefined;
        }
    }

    if (lastSavedFill && (lastSavedFill.automatic || lastSavedFill.followLatest)) {
        const { chat, piece } = lastSavedFill.snapshot;
        // 末尾已经有新消息时，不重载聊天，以免打断下一轮生成。
        if (USER.getContext().chat !== chat || chat.at(-1) !== piece || !isVisibleReply(piece)) return;
        try {
            await reloadCurrentChat();
        } catch (error) {
            console.error('独立填表保存后重载聊天失败:', error);
        }
    }
}

async function fillTables(fill) {
    const { floor, snapshot: { chat, piece: target } } = fill;
    const stillSelected = () => fillStillCurrent(fill);

    const confirmResult = USER.tableBaseSetting.confirm_before_execution === false ? true : await newPopupConfirm(
        `为第 ${floor} 楼执行独立填表？`,
        '取消', '执行填表', 'stepwiseSummaryConfirm', '不再提示', '一直选是',
    );
    if (!stillSelected()) {
        EDITOR.warning('待填表的楼层已变化，本次操作已取消。');
        return;
    }
    if (confirmResult === false) {
        const swipeUid = getSwipeUid(target);
        target.two_step_waiting[swipeUid] = true;
        return;
    }

    const priorChat = chat.slice(0, floor);
    const userFloor = priorChat.findLastIndex(message => message?.is_user === true);
    const userMessage = priorChat[userFloor];
    const userSnapshot = userMessage && userMessage.is_system !== true ? captureTableContext(chat, userMessage) : null;
    const priorFloor = priorChat.findLastIndex(message => isVisibleReply(message) && (message.hash_sheets || message.dataTable));
    const priorPiece = priorFloor < 0 ? null : BASE.getLastSheetsPiece(priorFloor, 0, false).piece;
    const baseSnapshot = captureTableContext(chat, priorPiece);
    const hashes = { ...priorPiece?.hash_sheets, ...target.hash_sheets };
    const savedTables = BASE.sheetsData.context;
    // 每次请求使用独立的表实例，翻看其他楼层时不会改变待写入的表。
    const sheets = savedTables.length ? savedTables.map(data => {
        const sheet = new BASE.Sheet(data.uid);
        if (typeof sheet.template === 'string') sheet.template = { uid: sheet.template };
        if (hashes[sheet.uid]) {
            sheet.hashSheet = hashes[sheet.uid].map(row => [...row]);
            sheet.markPositionCacheDirty();
        } else {
            sheet.initHashSheet();
        }
        return sheet;
    }) : BASE.templates.filter(template => template.enable !== false).map(template => new BASE.Sheet(template));
    const visibleHistory = priorChat.filter(isVisibleReply);
    const originTableText = getTablePromptFromSheets(sheets, false, false, [...visibleHistory, target]);
    return executeIncrementalUpdateFromSummary({
        chat, floor, target, sheets, savedTables, visibleHistory, originTableText,
        userText: userSnapshot?.message,
        useMainAPI: USER.tableBaseSetting.step_by_step_use_main_api ?? true,
        isSilentMode: confirmResult === 'dont_remind_active',
        canApply: () => stillSelected() && BASE.sheetsData.context === savedTables &&
            (!userSnapshot || (chat[userFloor] === userMessage && userMessage.is_system !== true && sameTableContext(userSnapshot, chat, userMessage))) &&
            (!baseSnapshot || (chat[priorFloor] === priorPiece && isVisibleReply(priorPiece) &&
                sameTableContext(baseSnapshot, chat, priorPiece))),
    });
}
