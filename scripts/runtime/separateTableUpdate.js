import {BASE, EDITOR, SYSTEM, USER} from '../../core/manager.js';
import { executeIncrementalUpdateFromSummary } from "./absoluteRefresh.js";
import { newPopupConfirm } from '../../components/popupConfirm.js';
import { reloadCurrentChat } from "/script.js";
import { getTablePromptFromSheets, initTableData } from "../../index.js";
import { captureTableContext, sameTableContext } from "../../utils/tableSafety.js";

let stepByStepBusy = false;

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

export async function TableTwoStepSummary(mode, requestedFloor) {
    if (mode !== "manual" && (USER.tableBaseSetting.isExtensionAble === false || USER.tableBaseSetting.step_by_step === false)) return;
    if (stepByStepBusy) return;

    const chat = USER.getContext().chat ?? [];
    const floor = requestedFloor ?? chat.findLastIndex(isVisibleReply);
    const target = chat[floor];
    if (!isVisibleReply(target)) {
        EDITOR.warning(requestedFloor === undefined ? '当前聊天没有可填表的 AI 回复。' : '请填写一条可见的 AI 回复的楼层号。');
        return;
    }

    const snapshot = captureTableContext(chat, target);
    const stillSelected = () => chat[floor] === target && isVisibleReply(target) &&
        (requestedFloor !== undefined || chat.findLastIndex(isVisibleReply) === floor) &&
        sameTableContext(snapshot, USER.getContext().chat, target);

    stepByStepBusy = true;
    try {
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
        const result = await executeIncrementalUpdateFromSummary({
            chat, floor, target, sheets, savedTables, visibleHistory, originTableText,
            finalPrompt: initTableData(undefined, false, originTableText),
            useMainAPI: USER.tableBaseSetting.step_by_step_use_main_api ?? true,
            isSilentMode: confirmResult === 'dont_remind_active',
            canApply: () => stillSelected() && BASE.sheetsData.context === savedTables &&
                (!baseSnapshot || (chat[priorFloor] === priorPiece && isVisibleReply(priorPiece) &&
                    sameTableContext(baseSnapshot, chat, priorPiece))),
        });
        if (result === 'success' && requestedFloor === undefined && USER.getContext().chat === chat &&
            chat.findLastIndex(isVisibleReply) === floor && USER.getChatPiece().piece === target) {
            reloadCurrentChat();
        }
    } catch (error) {
        EDITOR.error('独立填表失败', error.message, error);
    } finally {
        stepByStepBusy = false;
    }
}
