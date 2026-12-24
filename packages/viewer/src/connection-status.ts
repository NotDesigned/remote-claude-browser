/** What the top bar's status pill says, and the sentence behind it in the 「连接」 popover. */
import type { GatewayAway, GatewayConnectionState } from "./ws";

export type StatusTone = "ok" | "busy" | "bad";
export type ClientPhase =
  "picking" | "starting" | "ready" | "error" | "ending" | "closed" | "replaced";

export type ConnectionKind =
  | "connected"
  | "syncing"
  | "input-unsynced"
  | "input-lost"
  | "connecting"
  | "reconnecting"
  | "starting"
  | "replaced"
  | "ending"
  | "ended"
  | "failed";

export interface ConnectionStatus {
  kind: ConnectionKind;
  text: string;
  tone: StatusTone;
  /** One sentence on why, and what it means for the person typing. */
  reason: string;
}

export function describeConnection(input: {
  clientPhase: ClientPhase;
  connection: GatewayConnectionState;
  /** Why the gateway ended the connection, if it said so. */
  away?: GatewayAway;
  inputUnsynced: boolean;
  /** The gateway's short reason, while input is not synced. */
  inputFailureReason?: string;
  /** Something typed never reached the page. */
  inputLost?: boolean;
  inputReady: boolean;
}): ConnectionStatus {
  const { clientPhase, connection } = input;
  if (clientPhase === "replaced")
    return {
      kind: "replaced",
      text: "已由另一页面接管",
      tone: "bad",
      reason: "这个会话已在另一个页面打开，本页面不再显示画面，也不再发送输入。",
    };
  if (clientPhase === "closed")
    return { kind: "ended", text: "已结束", tone: "bad", reason: "会话已结束，远程浏览器已断开。" };
  if (clientPhase === "ending")
    return { kind: "ending", text: "结束中", tone: "bad", reason: "正在结束会话。" };
  if (clientPhase === "error")
    return {
      kind: "failed",
      text: "未连接",
      tone: "bad",
      reason: "会话没有连上，页面上的提示说明了原因和可以做什么。",
    };
  if (clientPhase !== "ready")
    return {
      kind: "starting",
      text: "连接中",
      tone: "busy",
      reason: "正在准备远程浏览器。",
    };
  if (connection === "connecting")
    return {
      kind: "connecting",
      text: "连接中",
      tone: "busy",
      reason: "正在连接远程浏览器，连上后才能操作；正在输入的文字会在连上后补发。",
    };
  if (connection !== "open" && input.away === "asleep")
    return {
      kind: "reconnecting",
      text: "唤醒中",
      tone: "busy",
      reason: "远程页面休眠了（离开太久，或刚改了浏览器配置），正在重新打开；打开之前不能输入。",
    };
  if (connection !== "open" && input.away === "restarting")
    return {
      kind: "reconnecting",
      text: "服务器重启中",
      tone: "busy",
      reason: "服务器正在重启，多半是在更新，通常不到一分钟。好了会自动连上，不用刷新页面。",
    };
  if (connection !== "open")
    return {
      kind: "reconnecting",
      text: "重新连接中",
      tone: "busy",
      reason: "与服务器的连接断开了，正在自动重试；正在输入的文字可以接着打，连上后补发。",
    };
  if (input.inputUnsynced)
    return {
      kind: "input-unsynced",
      text: "输入未同步",
      tone: "bad",
      reason:
        "远程页面没有接受你在下拉框、数字或日期这类控件里设置的值，在这个控件里按回车暂时不会发送；会自动重试，也可以点「重新同步」。" +
        (input.inputFailureReason ? `原因：${input.inputFailureReason}` : ""),
    };
  if (input.inputLost === true)
    return {
      kind: "input-lost",
      text: "输入未同步",
      tone: "bad",
      reason:
        "你输入的内容有一部分没有发到远程页面：页面已经换了、关闭后重新打开，或断开太久。输入框里显示的是远程页面现有的内容，请检查后重新输入。",
    };
  if (!input.inputReady)
    return {
      kind: "syncing",
      text: "同步中",
      tone: "busy",
      reason: "正在载入页面内容，载入完成后才能输入。",
    };
  return {
    kind: "connected",
    text: "已连接",
    tone: "ok",
    reason: "页面已同步，输入会直接发送到远程浏览器。",
  };
}
