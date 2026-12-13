import { useEffect, useRef } from "react";
import { menuSections, useContextMenu, type ContextMenuAction } from "./ContextMenu";
import { answerContextMenu, copyMenuActions, hasClass, readContextTarget, selectedText } from "./contextTarget";

/** A region with actions of its own, found by the class of its element. */
export type ContextMenuSurface = {
  className: string;
  /** The menu's accessible name on this surface. */
  label: string;
  /** Read at each right-click, so the labels match the state of the moment. */
  actions: () => Array<ContextMenuAction | false | null | undefined>;
};

/**
 * The right-click answer for every surface that has no menu of its own (the title bar, settings, the terminal
 * rail, banners, dialogs, empty areas): Copy selection and Copy link address when they apply, the surface's
 * own actions where it has some, and otherwise no menu at all, so the browser's own menu never appears over
 * the app by accident.
 *
 * It listens on the document in the bubble phase, after every React handler and every element's own listener,
 * and does nothing to an event one of them answered. Shift+Right-click, terminals and text fields keep the
 * browser's menu or their own behaviour (`answerContextMenu`), and Dockview's tab strip keeps its tab menu.
 */
export function AppContextMenu({ surfaces = [] }: { surfaces?: readonly ContextMenuSurface[] }) {
  const menu = useContextMenu();
  const open = menu.open;
  const surfacesRef = useRef(surfaces);
  surfacesRef.current = surfaces;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onContextMenu = (event: MouseEvent) => {
      const target = readContextTarget(event.target, selectedText());
      if (target.path.some((node) => hasClass(node, "dv-tabs-and-actions-container"))) return;
      const surface = surfacesRef.current.find((item) => target.path.some((node) => hasClass(node, item.className)));
      const items = menuSections(copyMenuActions(target), surface ? surface.actions() : []);
      answerContextMenu({ open }, event, target, items, surface?.label ?? "Page actions");
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [open]);
  return <>{menu.element}</>;
}
