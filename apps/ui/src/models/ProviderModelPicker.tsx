import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { Catalog, CatalogProvider, CatalogProviderId } from "./catalogClient";
import {
  catalogModelLabel,
  OPENCODE_OWN_GROUP,
  OPENCODE_OWN_LABEL,
  ZAI_CODING_PLAN_GROUP,
  ZAI_CODING_PLAN_LABEL,
  type ModelOption,
} from "./registry";
import { groupLocalModels, useLocalModels } from "./localModels";
import "./ProviderModelPicker.css";

/**
 * Grouped, collapsible model picker (spec
 * 2026-09-16-provider-model-catalog, Slice B1). Providers render in a fixed
 * order (OpenCode Zen, OpenRouter, Nous Portal) with a caret that collapses
 * the whole provider, and Free/Paid sections inside each (Free open, Paid
 * collapsed by default). Static options render in named groups (Local and
 * subscription-only choices such as Z.A.I. GLM), never inside a provider. With
 * `catalog === null` the picker retains its static groups — it never renders
 * empty.
 *
 * Collapse state persists per harness in localStorage
 * (`meridian.model-picker.<harness>`); defaults apply only when nothing is
 * stored. The selected model is always visible: if `value` sits in a
 * collapsed provider or section, both render expanded until the maintainer toggles
 * them himself (the mount expansion never writes to storage).
 *
 * Keyboard: headers are buttons with aria-expanded; options are a radio
 * group where Arrow/Enter/Space/Tab work. The component reads its document
 * from the root's ownerDocument, so it renders inside pop-out windows.
 */

export interface ProviderModelPickerProps {
  readonly value: string;
  readonly onChange: (id: string) => void;
  readonly catalog: Catalog | null;
  readonly staticOptions: ModelOption[];
  readonly harness: string;
  readonly disabled?: boolean;
  readonly label?: string;
}

const PROVIDER_ORDER: readonly { id: CatalogProviderId; fallback: string }[] = [
  { id: "opencode", fallback: "OpenCode Zen" },
  { id: "openrouter", fallback: "OpenRouter" },
  { id: "nous", fallback: "Nous Portal" },
];

const LOCAL_KEY = "local";
const STATIC_GROUPS = [
  // First, under the tool's own name: it is the starting choice and belongs to no provider or server.
  { key: OPENCODE_OWN_GROUP, title: OPENCODE_OWN_LABEL },
  { key: LOCAL_KEY, title: "Local" },
  { key: ZAI_CODING_PLAN_GROUP, title: ZAI_CODING_PLAN_LABEL },
] as const;

function storageKeyFor(harness: string): string {
  return `meridian.model-picker.${harness}`;
}

function defaultCollapse(): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const group of STATIC_GROUPS) map[group.key] = false;
  for (const provider of PROVIDER_ORDER) {
    map[provider.id] = false;
    map[`${provider.id}::free`] = false;
    map[`${provider.id}::paid`] = true;
  }
  return map;
}

function readStoredCollapse(
  root: HTMLElement | null,
  harness: string,
): Record<string, boolean> | null {
  try {
    const storage = root?.ownerDocument?.defaultView?.localStorage;
    const raw = storage?.getItem(storageKeyFor(harness));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

function writeCollapse(
  root: HTMLElement | null,
  harness: string,
  map: Record<string, boolean>,
): void {
  try {
    const storage = root?.ownerDocument?.defaultView?.localStorage;
    storage?.setItem(storageKeyFor(harness), JSON.stringify(map));
  } catch {
    // Storage can throw in private mode; collapse state just won't persist.
  }
}

/** `stale · 12m` — relative to now, coarse on purpose. */
function relativeAge(iso: string | null, nowMs: number): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  const seconds = Math.max(0, Math.round((nowMs - parsed) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Where the current selection lives: a static group or one provider's
 * free/paid section. Drives the "selected model is always visible" rule. */
function findValueKeys(
  value: string,
  catalog: Catalog | null,
  staticOptions: ModelOption[],
): { provider: string; section: string | null } | null {
  const staticOption = staticOptions.find((option) => option.id === value);
  if (staticOption) {
    return { provider: staticOption.group ?? LOCAL_KEY, section: null };
  }
  if (!catalog) return null;
  for (const provider of catalog.providers) {
    if (provider.free.some((model) => model.id === value)) {
      return { provider: provider.id, section: `${provider.id}::free` };
    }
    if (provider.paid.some((model) => model.id === value)) {
      return { provider: provider.id, section: `${provider.id}::paid` };
    }
  }
  return null;
}

function sortById<T extends { id: string }>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => a.id.localeCompare(b.id));
}

function optionLabelForStatic(option: ModelOption): string {
  return option.label || option.id;
}

function catalogProviderForModel(id: string, catalog: Catalog | null): CatalogProvider | undefined {
  return catalog?.providers.find((provider) => id.startsWith(`${provider.id}/`));
}

/** A live provider owns its choices; stale/unavailable catalogs retain saved fallbacks. */
export function staticOptionsForCatalog(options: ModelOption[], catalog: Catalog | null): ModelOption[] {
  return options.filter((option) => {
    const provider = catalogProviderForModel(option.id, catalog);
    if (!provider) return true;
    if (provider.status === "live") return false;
    return ![...provider.free, ...provider.paid].some((model) => model.id === option.id);
  });
}

interface GroupRender {
  key: string;
  testid: string;
  title: string;
  chip: { text: string; unavailable: boolean } | null;
  sections: {
    key: string;
    title: string;
    options: { id: string; label: string }[];
  }[];
}

export function ProviderModelPicker({
  value,
  onChange,
  catalog,
  staticOptions,
  harness,
  disabled = false,
  label,
}: ProviderModelPickerProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [collapse, setCollapse] = useState<Record<string, boolean>>(defaultCollapse);
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    const stored = readStoredCollapse(rootRef.current, harness);
    setCollapse({ ...defaultCollapse(), ...(stored ?? {}) });
    // Seed once: collapse state comes from storage (or the defaults), not
    // from whatever was on screen before this picker mounted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visibleStatics = useMemo(
    () => staticOptionsForCatalog(staticOptions, catalog),
    [catalog, staticOptions],
  );
  const valueKeys = useMemo(
    () => findValueKeys(value, catalog, visibleStatics),
    [value, catalog, visibleStatics],
  );

  const isCollapsed = (key: string): boolean => {
    const stored = collapse[key] ?? false;
    if (!stored) return false;
    if (touched.has(key)) return true;
    // Not yet touched by the user: the section holding the selection stays
    // visible so the current model is never hidden behind our own default.
    return !(
      valueKeys !== null && (key === valueKeys.provider || key === valueKeys.section)
    );
  };

  const toggleKey = (key: string) => {
    if (disabled) return;
    const next: Record<string, boolean> = { ...collapse, [key]: !collapse[key] };
    const touchedNext = new Set(touched).add(key);
    const toStore: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(next)) {
      const forceOpen =
        v === true &&
        !touchedNext.has(k) &&
        valueKeys !== null &&
        (k === valueKeys.provider || k === valueKeys.section);
      toStore[k] = forceOpen ? false : v;
    }
    setCollapse(next);
    setTouched(touchedNext);
    writeCollapse(rootRef.current, harness, toStore);
  };

  const local = useLocalModels();
  const staticGroups = STATIC_GROUPS.map((group) => ({
    ...group,
    options: visibleStatics
      .filter((option) => (option.group ?? LOCAL_KEY) === group.key)
      .map((option) => ({
        id: option.id,
        label: optionLabelForStatic(option),
      })),
  })).filter(
    (group) => group.key === LOCAL_KEY || group.options.length > 0,
  );

  const providers: GroupRender[] = [];
  if (catalog) {
    for (const entry of PROVIDER_ORDER) {
      const provider: CatalogProvider | undefined = catalog.providers.find(
        (p) => p.id === entry.id,
      );
      if (!provider) continue;
      const chip =
        provider.status === "stale"
          ? {
              text: `stale · ${relativeAge(provider.fetchedAt, Date.now()) ?? "unknown"}`,
              unavailable: false,
            }
          : provider.status === "unavailable"
            ? { text: "unavailable", unavailable: true }
            : null;
      providers.push({
        key: provider.id,
        testid: `mpk-provider-${provider.id}`,
        title: provider.label || entry.fallback,
        chip,
        sections: [
          {
            key: `${provider.id}::free`,
            title: "Free",
            options: sortById(provider.free).map((model) => ({
              id: model.id,
              label: catalogModelLabel(model),
            })),
          },
          {
            key: `${provider.id}::paid`,
            title: "Paid",
            options: sortById(provider.paid).map((model) => ({
              id: model.id,
              label: catalogModelLabel(model),
            })),
          },
        ],
      });
    }
  }

  const visibleOptionIds: string[] = [];
  for (const group of staticGroups) {
    if (isCollapsed(group.key)) continue;
    for (const option of group.options) visibleOptionIds.push(option.id);
  }
  for (const group of providers) {
    if (isCollapsed(group.key)) continue;
    for (const section of group.sections) {
      if (isCollapsed(section.key)) continue;
      for (const option of section.options) visibleOptionIds.push(option.id);
    }
  }
  const visibleOrder = useRef(visibleOptionIds);
  visibleOrder.current = visibleOptionIds;

  const handleOptionKeyDown = (event: ReactKeyboardEvent, id: string) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const order = visibleOrder.current;
    const index = order.indexOf(id);
    if (index < 0) return;
    const step = event.key === "ArrowDown" ? 1 : order.length - 1;
    const nextId = order[(index + step) % order.length];
    optionRefs.current.get(nextId)?.focus();
    event.preventDefault();
  };

  const renderOption = (id: string, label: string) => (
    <button
      key={id}
      type="button"
      role="radio"
      aria-checked={id === value}
      className="mpk-option"
      data-testid={`mpk-option-${id}`}
      title={label}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(id);
      }}
      onKeyDown={(event) => handleOptionKeyDown(event, id)}
      ref={(element) => {
        if (element) optionRefs.current.set(id, element);
        else optionRefs.current.delete(id);
      }}
    >
      <span className="mpk-option-label">{label}</span>
    </button>
  );

  const renderSection = (
    sectionKey: string,
    title: string,
    options: { id: string; label: string }[],
  ) => {
    const collapsed = isCollapsed(sectionKey);
    const bodyId = sectionKey.replace(/[^a-z0-9-]/gi, "-");
    return (
      <div key={sectionKey} className="mpk-section">
        <button
          type="button"
          className="mpk-section-header"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          data-testid={`mpk-section-${sectionKey}`}
          disabled={disabled}
          onClick={() => toggleKey(sectionKey)}
        >
          <span className="mpk-caret" aria-hidden="true">
            {collapsed ? "▸" : "▾"}
          </span>
          <span className="mpk-section-title">{title}</span>
          <span className="mpk-count">{options.length}</span>
        </button>
        {!collapsed && (
          <div className="mpk-section-body" id={bodyId}>
            {options.map((option) => renderOption(option.id, option.label))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="mpk"
      ref={rootRef}
      role="radiogroup"
      aria-label={label ?? "Model"}
      aria-disabled={disabled || undefined}
    >
      {label ? <div className="mpk-label">{label}</div> : null}
      {staticGroups.map((group) => {
        const collapsed = isCollapsed(group.key);
        const bodyId =
          group.key === LOCAL_KEY ? "mpk-local-body" : `mpk-body-${group.key}`;
        return (
          <section key={group.key} className={`mpk-group mpk-group-${group.key}`}>
            <button
              type="button"
              className="mpk-header"
              aria-expanded={!collapsed}
              aria-controls={bodyId}
              data-testid={`mpk-provider-${group.key}`}
              disabled={disabled}
              onClick={() => toggleKey(group.key)}
            >
              <span className="mpk-caret" aria-hidden="true">
                {collapsed ? "▸" : "▾"}
              </span>
              <span className="mpk-header-title">{group.title}</span>
            </button>
            {!collapsed && (
              <div className="mpk-group-body" id={bodyId}>
                {(() => {
                  // Models on a local server sit under their server's name, each with its state word.
                  const { other, local: servers } = groupLocalModels(group.options, (option) => option.id, local);
                  return <>
                    {other.map((option) => renderOption(option.id, option.label))}
                    {servers.map((server) => (
                      <div key={server.serverName} className="mpk-local-server" role="group" aria-label={server.serverName}>
                        <div className="mpk-local-server-name">
                          {server.serverName}{server.offline ? " · server offline" : ""}
                        </div>
                        {server.items.map(({ item, view }) =>
                          renderOption(item.id, server.offline ? item.label : `${item.label} · ${view.word}`))}
                      </div>
                    ))}
                  </>;
                })()}
              </div>
            )}
          </section>
        );
      })}
      {providers.map((group) => {
        const collapsed = isCollapsed(group.key);
        return (
          <section key={group.key} className={`mpk-group mpk-group-${group.key}`}>
            <button
              type="button"
              className="mpk-header"
              aria-expanded={!collapsed}
              aria-controls={`mpk-body-${group.key}`}
              data-testid={group.testid}
              disabled={disabled}
              onClick={() => toggleKey(group.key)}
            >
              <span className="mpk-caret" aria-hidden="true">
                {collapsed ? "▸" : "▾"}
              </span>
              <span className="mpk-header-title">{group.title}</span>
              {group.chip ? (
                <span
                  className={
                    group.chip.unavailable
                      ? "mpk-chip mpk-chip-unavailable"
                      : "mpk-chip"
                  }
                >
                  {group.chip.text}
                </span>
              ) : null}
            </button>
            {!collapsed && (
              <div className="mpk-group-body" id={`mpk-body-${group.key}`}>
                {group.sections.map((section) =>
                  renderSection(section.key, section.title, section.options),
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
