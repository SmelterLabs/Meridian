import { composerViewport, watchComposerBounds } from "./composerViewport";
import { createPortal } from "react-dom";
import { chatEffort } from "../../../../shared/chat-effort.js";
import { levelName, matchingRows, modelRows, pickerPosition, rowChoice, type ModelRow } from "./modelPicker";
import { useId, useLayoutEffect, type KeyboardEvent as ReactKeyboardEvent, useMemo, useRef, useState } from "react";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import {
  formatProviderModelLabel,
  providerDisplayName,
} from "../mc/modelDisplayName";
import { useConfirmDialog } from "../components/ConfirmDialog";
import {
  changeLocalModel,
  conflictQuestion,
  groupLocalModels,
  localModelView,
  progressText,
  useLocalModels,
  type LocalModelView,
} from "../models/localModels";
import antigravityIcon from "./icons/antigravity.svg";
import geminiIcon from "./icons/gemini.svg";
import museIcon from "./icons/muse.svg";

function providerKey(id: string) {
  return id.split(":", 1)[0] ?? "";
}

export function providerName(id: string) {
  return providerDisplayName(id);
}

export function ProviderIcon({ model, size = 20 }: { model: string; size?: number }) {
  const provider = providerKey(model).toLowerCase();
  const cls = "project-chat-provider-icon";
  if (provider === "claude") {
    return (
      <svg className={cls} data-provider="claude" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          fill="#D97757"
          d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
        />
      </svg>
    );
  }
  if (provider === "muse") {
    return (
      <span
        className={cls}
        data-provider="muse"
        aria-hidden="true"
        style={{ width: size, height: size, backgroundImage: `url("${museIcon}")`, backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" }}
      />
    );
  }
  if (provider === "antigravity" || provider === "gemini") {
    const src = provider === "antigravity" ? antigravityIcon : geminiIcon;
    return (
      <span
        className={cls}
        data-provider={provider}
        aria-hidden="true"
        style={{ width: size, height: size, backgroundImage: `url("${src}")`, backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" }}
      />
    );
  }
  if (provider === "codex" || provider === "openai") {
    return (
      <svg className={cls} data-provider="codex" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
      </svg>
    );
  }
  if (provider === "grok") {
    return (
      <svg className={cls} data-provider="grok" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
      </svg>
    );
  }
  if (provider === "opencode") {
    return (
      <svg className={cls} data-provider="opencode" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
      </svg>
    );
  }
  return (
    <svg className={cls} data-provider={provider || "other"} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
      <path d="M3.5 14c2.2-5 5.2-5 7.5 0s5.3 5 7.5 0" />
    </svg>
  );
}

const FAVORITES = "meridian.chat.modelFavorites";

function readFavorites(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FAVORITES) ?? "[]");
    return Array.isArray(saved) ? [...new Set(saved.filter((key): key is string => typeof key === "string"))] : [];
  } catch { return []; }
}

type Props = {
  models: readonly ProjectChatModel[];
  model: string;
  effort?: string | undefined;
  disabled: boolean;
  placement?: "up" | "down";
  onSelect: (id: string, effort?: string) => void;
};

function navigate(event: ReactKeyboardEvent<HTMLDivElement>, searching: boolean) {
  if (event.nativeEvent.isComposing) return;
  const target = event.target as HTMLElement;
  const panel = event.currentTarget;
  const group = target.closest(".model-row, .model-effort");
  const key = event.key;
  if (key === "Enter" && target.tagName === "INPUT") {
    event.preventDefault();
    if (searching) panel.querySelector<HTMLButtonElement>(".model-main")?.click();
  } else if (group && (key === "ArrowRight" || key === "ArrowLeft")) {
    const levels = [...group.querySelectorAll<HTMLButtonElement>("[data-level]")];
    const at = levels.indexOf(target as HTMLButtonElement);
    const next = key === "ArrowRight"
      ? at < 0 ? levels.find((button) => button.dataset.marked === "true") ?? levels[0] : levels[at + 1]
      : levels[at - 1] ?? group.querySelector<HTMLButtonElement>(".model-main");
    event.preventDefault();
    next?.focus();
  } else if (key === "ArrowDown" || key === "ArrowUp") {
    const stops = [...panel.querySelectorAll<HTMLElement>("[data-nav]")];
    const at = stops.indexOf(group?.querySelector<HTMLElement>("[data-nav]") ?? target);
    event.preventDefault();
    stops[Math.max(0, Math.min(stops.length - 1, at + (key === "ArrowDown" ? 1 : -1)))]?.focus();
  }
}

export function ChatModelPicker({ models, model, effort, disabled, placement = "down", onSelect }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const restoreAfterSave = useRef(false);
  const [visible, setVisible] = useState(false);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [error, setError] = useState("");
  /** The local model being made ready after a click, and what went wrong with the last one. */
  const [changing, setChanging] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ key: string; message: string } | null>(null);
  const local = useLocalModels();
  const { confirm, dialog } = useConfirmDialog();
  const [position, setPosition] = useState<ReturnType<typeof pickerPosition>>();
  const rows = useMemo(() => modelRows(models), [models]);
  const groups = useMemo(() => {
    const providers = new Map<string, ModelRow[]>();
    for (const row of rows) {
      if (!providers.has(row.provider)) providers.set(row.provider, []);
      providers.get(row.provider)!.push(row);
    }
    return providers;
  }, [rows]);
  /** How each local row reads: its server, its state word and what picking it would do. */
  const views = useMemo(() => {
    const map = new Map<string, LocalModelView>();
    for (const row of rows) {
      const view = localModelView(row.key, local, row.variants[0]?.local?.endpointName);
      if (view) map.set(row.key, view);
    }
    return map;
  }, [rows, local]);
  const unavailable = disabled || !rows.length;
  const open = visible && !unavailable;
  const active = models.find((item) => item.id === model);
  const baseId = active?.fastOf ?? model;
  const fastChoice = models.find((item) => item.fastOf === baseId);
  const current = rows.find((row) => row.variants.some((item) => item.id === baseId));
  const level = chatEffort(active, effort);
  const label = formatProviderModelLabel(model, { preferredLabel: active?.label });
  const title = active?.variantEffort ? label.replace(/\s+\([^()]+\)$/, "") : label;
  const query = search.trim();

  function close() {
    setVisible(false);
    trigger.current?.focus();
  }

  useLayoutEffect(() => {
    if (unavailable) setVisible(false);
    // A pending save can disable the trigger and move focus to the body. Restore
    // on the first enabled render, unless the person has moved elsewhere.
    if (!visible && !unavailable && restoreAfterSave.current) {
      if (document.activeElement === document.body) trigger.current?.focus();
      restoreAfterSave.current = false;
    }
  }, [visible, unavailable]);

  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      if (trigger.current) setPosition(pickerPosition(trigger.current.getBoundingClientRect(),
        placement === "up", composerViewport(), window.innerHeight));
    }
    function scroll(event: Event) {
      if (!(event.target instanceof Node && panel.current?.contains(event.target))) place();
    }
    function outside(event: PointerEvent) {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setVisible(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    place();
    panel.current?.querySelector("input")?.focus({ preventScroll: true });
    const frame = requestAnimationFrame(() => {
      panel.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: "nearest" });
    });
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    const unwatch = watchComposerBounds(trigger.current?.closest?.(".project-chat-composer-card") ?? null, place);
    window.addEventListener("scroll", scroll, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
      unwatch();
      window.removeEventListener("scroll", scroll, true);
    };
  }, [open, placement]);

  function favorite(key: string) {
    const next = favorites.includes(key) ? favorites.filter((item) => item !== key) : [...favorites, key];
    try {
      localStorage.setItem(FAVORITES, JSON.stringify(next));
      setFavorites(next);
      setError("");
    } catch { setError("Couldn’t save favorites in this browser."); }
  }

  function carriedLevel(row: ModelRow) {
    // An opaque provider default belongs to that model, not the next one.
    return row !== current && level === "default" ? undefined : level;
  }

  function choose(row: ModelRow, wanted: string | undefined) {
    const choice = rowChoice(row, wanted);
    if (active?.fastOf === choice.model) choice.model = active.id;
    close();
    if (choice.model !== model || choice.effort !== level) {
      restoreAfterSave.current = true;
      onSelect(choice.model, choice.effort);
    }
  }

  function pick(row: ModelRow, wanted = carriedLevel(row)) {
    const view = views.get(row.key);
    // A local model that is not in memory is loaded first, and chosen only once the server has it.
    // A failure leaves the selection as it was.
    if (view?.serverId && view.swap) {
      if (changing) return;
      setChanging(row.key);
      setRefused(null);
      // The one question a pick can ask: starting a model beside a program on its saved conflict port.
      void changeLocalModel(view.serverId, view.model, {
        confirm: (plan) => confirm({ ...conflictQuestion(plan), tone: "default" }),
      }).then((result) => {
        setChanging(null);
        if (result.outcome === "done") choose(row, wanted);
        else if (result.outcome === "refused") setRefused({ key: row.key, message: result.message });
      });
      return;
    }
    choose(row, wanted);
  }

  function levels(row: ModelRow, footer = false) {
    const marked = row === current ? level : rowChoice(row, carriedLevel(row)).effort;
    const stop = marked ?? row.levels[0];
    return (
      <div className={footer ? "model-segments" : "model-levels"} role="group" aria-label={`Reasoning effort for ${row.name}`}>
        {row.levels.map((value) => {
          const name = levelName(value);
          return <button key={value} type="button" data-level={value} data-marked={value === marked}
            tabIndex={footer && value === stop ? 0 : -1} data-nav={footer && value === stop ? "" : undefined}
            aria-pressed={row === current && value === level} aria-label={`${row.name}: ${name} effort`}
            title={value === "default" ? "Use the provider’s default effort" : `${name} effort`}
            onClick={() => pick(row, value)}>{name}</button>;
        })}
      </div>
    );
  }

  function renderRow(row: ModelRow, pinned = false) {
    const selected = row === current;
    const starred = favorites.includes(row.key);
    const view = views.get(row.key);
    const busy = changing === row.key;
    const progress = busy && view?.serverId ? local.progress[view.serverId] : undefined;
    const detail = busy ? (progress ? progressText(progress) : "Checking the server…")
      : refused?.key === row.key ? refused.message
      : view?.swap ?? null;
    return (
      <div className="model-row" key={row.key} data-current={selected} data-local={view ? "" : undefined} aria-busy={busy || undefined}>
        <button type="button" className="model-main" data-nav="" aria-pressed={selected} disabled={changing !== null && !busy}
          title={view ? `${view.serverName} · ${row.name} · ${view.word}` : `${providerName(row.provider)} · ${row.name}`}
          onClick={() => pick(row)}>
          <ProviderIcon model={row.key} size={14} />
          <span>{row.name}</span>
          {view && <small className="model-state" data-state={view.word.replace(/ /g, "-")}>{view.word}</small>}
          {view && (query || pinned) && <small>{view.serverName}</small>}
          {!view && (query || pinned) && <small>{providerName(row.provider)}</small>}
          {selected && <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2 8l4 4 8-9" stroke="currentColor" strokeWidth="2" fill="none" />
          </svg>}
        </button>
        {row.levels.length > 0 && levels(row)}
        <button type="button" className="model-star" aria-pressed={starred} data-pinned={pinned}
          title={starred ? "Remove from favorites" : "Add to favorites"}
          aria-label={`${starred ? "Remove" : "Add"} ${row.name} (${row.provider}) ${starred ? "from" : "to"} favorites`}
          onClick={() => favorite(row.key)}>
          <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1l2.2 4.5 5 .7-3.6 3.5.9 5L8 12.3l-4.5 2.4.9-5L.8 6.2l5-.7Z"
              strokeLinejoin="round" stroke="currentColor" fill={starred ? "currentColor" : "none"} />
          </svg>
        </button>
        {detail && <p className="model-swap" data-testid="model-swap" role={refused?.key === row.key && !busy ? "alert" : "status"}
          data-tone={refused?.key === row.key && !busy ? "error" : busy ? "busy" : undefined}>{detail}</p>}
      </div>
    );
  }

  /** A provider's rows: its own models, then the ones on local servers under "Local", one block per server. */
  function renderGroup(items: ModelRow[]) {
    const { other, local: servers } = groupLocalModels(items, (row) => row.key, local, (row) => row.variants[0]?.local?.endpointName);
    return <>
      {other.map((row) => renderRow(row))}
      {servers.length > 0 && <div className="model-local" role="group" aria-label="Local">
        <h5>Local</h5>
        {servers.map((server) => <div className="model-local-server" key={server.serverName} role="group" aria-label={server.serverName}>
          <h6>{server.serverName}{server.offline && <small> · server offline</small>}</h6>
          {server.items.map(({ item }) => renderRow(item))}
        </div>)}
      </div>}
    </>;
  }

  const currentView = current ? views.get(current.key) : undefined;
  const currentProgress = currentView?.serverId ? local.progress[currentView.serverId] : undefined;
  const pinned = favorites.flatMap((key) => rows.filter((row) => row.key === key));
  const matches = query ? matchingRows(rows, query, favorites) : [];
  return (
    <div className="chat-model-picker">
      <button type="button" ref={trigger} className="chat-model-trigger" aria-label="Model"
        aria-description={`${title} · ${levelName(level)}`} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open ? id : undefined} title={`${title} · ${levelName(level)}`} disabled={unavailable}
        onClick={() => {
          setSearch("");
          setError("");
          setCollapsed([]);
          setFavorites(readFavorites());
          setVisible(!open);
        }}>
        <ProviderIcon model={model} size={16} />
        <span>{current?.name ?? title}{active?.fastOf && current ? " · Fast" : ""}</span>
        {/* A local model has no effort to show: the room goes to the word "local", and to a swap while one runs. */}
        {currentView && <span className="model-local-chip" data-testid="model-local-chip">local</span>}
        {currentProgress && currentProgress.phase !== "ready"
          ? <span className="model-current-effort" role="status">· {progressText(currentProgress)}</span>
          : !currentView && <span className="model-current-effort">· {levelName(level)}</span>}
        <span aria-hidden="true">{(placement === "up") !== open ? "▴" : "▾"}</span>
      </button>
      {open && createPortal(
        <div className="chat-model-popover" ref={panel} id={id} role="dialog" aria-label="Model picker"
          style={position} onKeyDown={(event) => navigate(event, Boolean(query))}>
          <div className="model-search">
            <label>
              <svg width="13" height="13" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.5" aria-hidden="true">
                <circle cx="6.5" cy="6.5" r="5" /><path d="M10 10l5 5" />
              </svg>
              <input data-nav="" placeholder="Search models" aria-label="Search models or providers"
                autoComplete="off" spellCheck={false} value={search} onChange={(event) => setSearch(event.target.value)} />
            </label>
          </div>
          {error && <div role="alert">{error}</div>}
          <div className="chat-model-list" key={query ? "matches" : "all"}>
            {query ? <section aria-label="Matches">
              {matches.map((row) => renderRow(row))}
              {!matches.length && <p>No matching models found.</p>}
            </section> : <>
              {pinned.length > 0 && <section aria-label="Favorites">
                <h4>Favorites</h4>
                {pinned.map((row) => renderRow(row, true))}
              </section>}
              <section aria-label="All models">
                <h4>All models</h4>
                {[...groups].map(([provider, items]) => {
                  const folded = collapsed.includes(provider);
                  return <div key={provider}>
                    <button type="button" data-nav="" className="model-provider" aria-expanded={!folded}
                      onClick={() => setCollapsed(folded ? collapsed.filter((p) => p !== provider) : [...collapsed, provider])}>
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M3 1l4 4-4 4" stroke="currentColor" strokeWidth="1.5" fill="none" />
                      </svg>
                      <ProviderIcon model={provider} size={13} />{providerName(provider)}
                      <small>{folded && current?.provider === provider && "● "}{items.length}</small>
                    </button>
                    {!folded && <div className="model-group">{renderGroup(items)}</div>}
                  </div>;
                })}
              </section>
              {!pinned.length && <p>Star a model to keep it at the top.</p>}
            </>}
          </div>
          {fastChoice && <div className="model-effort">
            <h4>Speed</h4>
            <div className="model-segments" role="group" aria-label="Model speed">
              {[baseId, fastChoice.id].map((id, index) => (
                <button key={id} type="button" data-level={id} data-marked={id === model}
                  tabIndex={id === model ? 0 : -1} data-nav={id === model ? "" : undefined}
                  aria-pressed={id === model} onClick={() => {
                    close();
                    if (id === model) return;
                    restoreAfterSave.current = true;
                    onSelect(id, level);
                  }}>{index ? "Fast" : "Standard"}</button>
              ))}
            </div>
            <span>Fast uses more quota</span>
          </div>}
          <div className="model-effort">
            <h4>Effort</h4>
            {current?.levels.length ? levels(current, true) :
              <span>{level ? `${levelName(level)} is fixed for this variant.` : "This model has no adjustable effort in chat."}</span>}
          </div>
        </div>, document.body)}
      {dialog}
    </div>
  );
}
