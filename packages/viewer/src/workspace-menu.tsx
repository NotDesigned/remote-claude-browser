import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { FrontendUser } from "@mirror/protocol";
import { dismissOnOutsideOrEscape } from "./outside-press";
import { Icon } from "./ui";

export type WorkspaceDestination =
  "profiles" | "network" | "proxies" | "cpa" | "admin" | "account" | "mailboxes";
export interface WorkspaceMenuProps {
  user: FrontendUser;
  onNavigate(destination: WorkspaceDestination): void;
  onLogout(): void;
  logoutPending: boolean;
  error: string | null;
}

function destinations(user: FrontendUser): [WorkspaceDestination, string][] {
  return [
    ["profiles", "浏览器配置"],
    ["network", "网络与接入"],
    ["mailboxes", "收件箱"],
    ...(user.role === "admin" ? [["admin", "管理后台"] as [WorkspaceDestination, string]] : []),
    ["account", "我的账号"],
  ];
}

/** The pages of the workbench: the top of the ⋯ menu, in a session and on the picker alike. */
export function WorkspaceNav(props: WorkspaceMenuProps & { onDone?(): void }) {
  return (
    <nav aria-label="导航">
      {destinations(props.user).map(([value, label]) => (
        <button
          type="button"
          class="item"
          key={value}
          onClick={() => {
            props.onDone?.();
            props.onNavigate(value);
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}

/** Who is signed in, and 退出登录: the bottom of the ⋯ menu. */
export function WorkspaceAccount(props: WorkspaceMenuProps) {
  return (
    <div class="menu-account">
      <span>
        {props.user.username}{" "}
        <span class="hint">{props.user.role === "admin" ? "管理员" : "普通用户"}</span>
      </span>
      <button
        type="button"
        class="btn quiet"
        disabled={props.logoutPending}
        onClick={props.onLogout}
      >
        {props.logoutPending ? "退出中…" : "退出登录"}
      </button>
      {props.error && (
        <p class="message" data-tone="bad" role="alert">
          {props.error}
        </p>
      )}
    </div>
  );
}

/**
 * The ⋯ menu where there is no session bar (the configuration picker): the pages, then
 * `children` (its settings), then the account.
 */
export function WorkspaceMenu(props: WorkspaceMenuProps & { children?: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current!.focus();
  };
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // Keyboard users land inside the menu, as they would in a dialog.
    panel.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus();
    return dismissOnOutsideOrEscape(
      (target) => target instanceof Node && !!root.current?.contains(target),
      () => setOpen(false),
      (event) => {
        event.preventDefault();
        close();
      },
    );
  }, [open]);
  return (
    <div class="workspace-menu" ref={root}>
      <button
        class="btn quiet workspace-menu-trigger"
        type="button"
        ref={trigger}
        aria-label="菜单"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? "workspace-menu-panel" : undefined}
        onClick={() => setOpen(!open)}
      >
        {props.user.username}
        <Icon name="down" />
      </button>
      {open && (
        <div
          class="sheet-layer"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div
            id="workspace-menu-panel"
            class="floating popover"
            ref={panel}
            role="dialog"
            aria-label="菜单"
          >
            <WorkspaceNav {...props} onDone={close} />
            {props.children}
            <WorkspaceAccount {...props} />
          </div>
        </div>
      )}
    </div>
  );
}
