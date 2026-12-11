import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevron, IconViewOptions } from "./chatShared";

export type SidebarGroupBy = "project" | "status" | "date" | "none";
export type SidebarSortBy = "recent" | "status" | "project" | "title" | "created";

export const DEFAULT_SIDEBAR_GROUP_BY: SidebarGroupBy = "project";
export const DEFAULT_SIDEBAR_SORT_BY: SidebarSortBy = "recent";

export const SIDEBAR_GROUP_OPTIONS: readonly { value: SidebarGroupBy; label: string }[] = [
  { value: "project", label: "Project" },
  { value: "status", label: "Status" },
  { value: "date", label: "Date" },
  { value: "none", label: "None" },
];

export const SIDEBAR_SORT_OPTIONS: readonly { value: SidebarSortBy; label: string }[] = [
  { value: "recent", label: "Recent" },
  { value: "status", label: "Status" },
  { value: "project", label: "Project" },
  { value: "title", label: "Title" },
  { value: "created", label: "Created" },
];

type Branch = "group" | "sort";
/** Where a submenu opens: beside the menu when the viewport has room, otherwise expanded inside it. */
type SubmenuSide = "right" | "left" | "inline";
type MenuLayout = { top: number; left: number; width: number; side: SubmenuSide };

const MENU_WIDTH = 220;
const SUBMENU_WIDTH = 168;
const SUBMENU_GAP = 4;
const VIEWPORT_MARGIN = 8;

function measureLayout(button: HTMLElement): MenuLayout {
  const rect = button.getBoundingClientRect();
  const viewport = window.innerWidth;
  const width = Math.min(MENU_WIDTH, viewport - VIEWPORT_MARGIN * 2);
  const left = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(rect.right - width, viewport - width - VIEWPORT_MARGIN)));
  const flyout = SUBMENU_WIDTH + SUBMENU_GAP;
  const side: SubmenuSide = left + width + flyout <= viewport - VIEWPORT_MARGIN
    ? "right"
    : left - flyout >= VIEWPORT_MARGIN ? "left" : "inline";
  return { top: Math.round(rect.bottom + 4), left, width, side };
}

/** The sidebar's one "View options" button and its menu: Grouping and Ordering submenus plus Reset to defaults.
 *  It owns no preference state; every choice goes through the sidebar's own change handlers. */
export function SidebarViewMenu({
  groupBy,
  sortBy,
  onGroupBy,
  onSortBy,
}: {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  onGroupBy: (next: SidebarGroupBy) => void;
  onSortBy: (next: SidebarSortBy) => void;
}) {
  const [layout, setLayout] = useState<MenuLayout | null>(null);
  const [submenu, setSubmenu] = useState<Branch | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mainItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const subItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const lastBranchRef = useRef<Branch>("group");
  const open = layout !== null;

  const close = useCallback(() => {
    setLayout(null);
    setSubmenu(null);
    lastBranchRef.current = "group";
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (buttonRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (submenu) setSubmenu(null);
      else close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [open, submenu, close]);

  // Focus follows the menu level: the checked choice when a submenu opens, its parent row when it closes.
  useEffect(() => {
    if (!open) return;
    if (submenu) {
      const items = subItemRefs.current.filter((item): item is HTMLButtonElement => item !== null);
      (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
    } else {
      mainItemRefs.current[lastBranchRef.current === "sort" ? 1 : 0]?.focus();
    }
  }, [open, submenu]);

  const branches = [
    {
      id: "group" as const,
      label: "Grouping",
      options: SIDEBAR_GROUP_OPTIONS as readonly { value: string; label: string }[],
      value: groupBy as string,
      pick: (value: string) => onGroupBy(value as SidebarGroupBy),
    },
    {
      id: "sort" as const,
      label: "Ordering",
      options: SIDEBAR_SORT_OPTIONS as readonly { value: string; label: string }[],
      value: sortBy as string,
      pick: (value: string) => onSortBy(value as SidebarSortBy),
    },
  ];
  const atDefaults = groupBy === DEFAULT_SIDEBAR_GROUP_BY && sortBy === DEFAULT_SIDEBAR_SORT_BY;

  const toggleSubmenu = (branch: Branch) => {
    lastBranchRef.current = branch;
    setSubmenu((current) => (current === branch ? null : branch));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const active = document.activeElement as HTMLButtonElement | null;
    const inSubmenu = submenu !== null && subItemRefs.current.includes(active);
    const items = (inSubmenu ? subItemRefs : mainItemRefs).current
      .filter((item): item is HTMLButtonElement => item !== null && !item.disabled);
    const index = active ? items.indexOf(active) : -1;
    const focusAt = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    switch (event.key) {
      case "ArrowDown": focusAt(index + 1); break;
      case "ArrowUp": focusAt(index < 0 ? items.length - 1 : index - 1); break;
      case "Home": focusAt(0); break;
      case "End": focusAt(items.length - 1); break;
      case "ArrowRight": {
        const branch = branches[mainItemRefs.current.indexOf(active)];
        if (inSubmenu || !branch) break;
        event.preventDefault();
        lastBranchRef.current = branch.id;
        setSubmenu(branch.id);
        break;
      }
      case "ArrowLeft":
        if (!inSubmenu) break;
        event.preventDefault();
        setSubmenu(null);
        break;
      case "Tab":
        // Hand focus back to the button so Tab continues from there instead of from a removed menu item.
        close();
        break;
      default:
    }
  };

  const renderSubmenu = (branch: (typeof branches)[number]) => (
    <div
      className="project-chat-group-menu project-chat-view-submenu"
      role="menu"
      aria-label={branch.label}
      data-for={branch.id}
    >
      {branch.options.map((option, index) => {
        const checked = option.value === branch.value;
        return (
          <button
            key={option.value}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            tabIndex={-1}
            ref={(element) => { subItemRefs.current[index] = element; }}
            onClick={() => branch.pick(option.value)}
          >
            <span className="project-chat-view-check" aria-hidden="true">{checked && <IconCheck />}</span>
            <span className="project-chat-view-label">{option.label}</span>
          </button>
        );
      })}
    </div>
  );

  const openBranch = branches.find((branch) => branch.id === submenu) ?? null;

  const popover = layout && (
    <div
      ref={popoverRef}
      className="project-chat-view-menu"
      data-submenu-side={layout.side}
      style={{ top: layout.top, left: layout.left, width: layout.width }}
      onKeyDown={onKeyDown}
    >
      <div className="project-chat-group-menu project-chat-view-panel" role="menu" aria-label="View options">
        {branches.map((branch, index) => (
          <div key={branch.id} className="project-chat-view-branch">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={submenu === branch.id}
              tabIndex={-1}
              ref={(element) => { mainItemRefs.current[index] = element; }}
              onClick={() => toggleSubmenu(branch.id)}
            >
              <span className="project-chat-view-label">{branch.label}</span>
              <span className="project-chat-view-value">
                {branch.options.find((option) => option.value === branch.value)?.label}
              </span>
              <span className="project-chat-view-chevron" aria-hidden="true"><IconChevron /></span>
            </button>
            {layout.side === "inline" && submenu === branch.id && renderSubmenu(branch)}
          </div>
        ))}
        <div className="project-chat-view-divider" role="separator" />
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={atDefaults}
          ref={(element) => { mainItemRefs.current[branches.length] = element; }}
          onClick={() => {
            onGroupBy(DEFAULT_SIDEBAR_GROUP_BY);
            onSortBy(DEFAULT_SIDEBAR_SORT_BY);
            // The item disables itself once both are back at their defaults, so move focus off it.
            setSubmenu(null);
            lastBranchRef.current = "group";
            mainItemRefs.current[0]?.focus();
          }}
        >
          <span className="project-chat-view-label">Reset to defaults</span>
        </button>
      </div>
      {layout.side !== "inline" && openBranch && renderSubmenu(openBranch)}
    </div>
  );

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="project-chat-icon-btn project-chat-view-btn"
        aria-label="View options"
        title="Group and sort"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else if (buttonRef.current) setLayout(measureLayout(buttonRef.current));
        }}
      >
        <IconViewOptions />
      </button>
      {popover && typeof document !== "undefined" ? createPortal(popover, document.body) : null}
    </>
  );
}
