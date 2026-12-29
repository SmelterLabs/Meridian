import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ACCENTS } from "./theme/appearance";

// The React fixtures elsewhere in this suite don't implement layout or the
// cascade. Load the production stylesheets in a disposable Chromium profile,
// without booting Meridian, opening a server, or touching an existing profile.
function browserExecutable(): string {
  const windowsRoots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA];
  const candidates = process.env.MERIDIAN_TEST_BROWSER
    ? [process.env.MERIDIAN_TEST_BROWSER]
    : [
        ...windowsRoots.flatMap((root) => root ? [
          join(root, "Google", "Chrome", "Application", "chrome.exe"),
          join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        ] : []),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge",
      ];
  const browser = candidates.find(existsSync);
  if (!browser) throw new Error("CSS behavior tests require Chromium, Chrome or Edge. Set MERIDIAN_TEST_BROWSER to its executable path.");
  return browser;
}

const sheets = [
  "theme/fonts.css", "theme/tokens.css", "styles.css", "designTokens.css", "motion.css", "theme/nightCircuit.css", "theme/dusk.css", "theme/glass.css",
  "mc/projectsRail.css", "mc/missionControl.css", "mc/overflowMenu.css",
  "diagnostics/diagnostics.css",
  "settings/settings-window.css", "settings/account-settings.css",
  "chat/projectChat.css", "DeployBanner.css", "components/ConfirmDialog.css", "automation/automation.css", "appUpdate/appUpdate.css",
];

const primaries = [
  "Antigravity · Gemini 4 Neon", "Claude · Opus 5.5 · 1M", "Grok · Grok 4.7",
  "Codex · GPT-6.1 Spark", "Opencode · Qwen9.9", "Muse · Muse Spark 1.3",
];

// A terminal panel at three heights; the content inside each is 384px tall.
const panelHeights = [680, 280, 810];

// The read-only notices a tile draws over its terminal, as TerminalChrome renders them.
const panelNotices = [
  { kind: "none", html: "" },
  { kind: "held", html: `<div class="mc-observer-banner" role="status"><span>Read-only — owned by viewer-3f9c2a71-another-browser-tab</span><button type="button" class="mc-observer-takeover">Take over</button></div>` },
  { kind: "free", html: `<div class="mc-observer-banner" role="status"><span>Read-only — terminal is free</span><button type="button" class="mc-observer-takeover">Take over</button></div>` },
  { kind: "blocked", html: `<div class="mc-blocked-banner" role="alert"><span>Ownership unconfirmed — read-only</span><button type="button" class="mc-ownership-retry">Retry</button></div>` },
];

const tones = ["ok", "near", "capped", "stale", "error", "login", "unknown"];

const fixture = `
  <div hidden><div class="project-chat">
    <div class="project-chat-reading"><article class="project-chat-message">
      <div class="project-chat-prose"><div class="project-chat-codeblock"><pre><code>diff</code></pre></div></div>
    </article></div>
    <div class="project-chat-composer-card"><textarea></textarea></div>
    <div class="project-chat-updates-popover"></div>
  </div></div>
  <header class="meridian-titlebar">Meridian</header>
  <div class="meridian-crash-fallback" role="alert">Meridian crashed</div>
  <button class="meridian-theme-toggle"><span class="meridian-theme-toggle-name">Meridian theme</span>
    <span class="meridian-theme-toggle-label">Switch themes</span></button>
  <div class="meridian-rail" style="width:159px"><div class="mc-projects-section"><div class="mc-project-sublist">
    ${primaries.map((primary) => `
      <div class="mc-project-subrow"><span class="mc-project-subdot live"></span><span class="mc-project-subdot dead" id="subdot-dead"></span>
        <div class="mc-project-sublabel"><span class="mc-project-subprimary">${primary}</span></div></div>`).join("")}
  </div></div></div>
  <main class="surface-container">
    <div class="mc-root"><div class="dv-shell"><div data-stage-hidden><div class="mc-stage"></div>
      <span class="mc-project-dot working" id="hidden-dot"></span></div></div>
      <div class="dockview-theme-light" id="dock-light"><div id="dock-surface" style="background:var(--dv-group-view-background-color);width:20px;height:20px"></div></div>
      <div class="mc-local-mode-banner" id="local-banner">Local</div>
    </div>
    <section class="diagnostics">
      <div class="diagnostics-grid"><div class="diagnostics-section">Runtime</div><div class="diagnostics-section">Bridge</div></div>
      <div class="diagnostics-footer"><button>Refresh</button></div>
    </section>
  </main>
  <div class="account-settings-panel" style="height:220px">
    <div style="height:900px">Accounts</div><div id="dialog-end">Integrations</div>
  </div>
  <div class="settings-window" style="height:360px"><nav class="settings-nav"></nav><div class="settings-content">
    <header class="settings-content-header"><h2 class="settings-content-title">Accounts</h2></header>
    <div class="settings-section" id="settings-accounts">
      <div class="account-settings-body">
        <section class="login-section">
          <div class="login-list">
            <div class="login-heading login-provider"><h4>Claude</h4><button>Add account</button></div>
            ${Array.from({ length: 8 }, (_, i) => `<div class="login-entry"><div class="login-row">
              <div class="login-name"><b>Account ${i}</b><span>Verified</span></div>
              <div class="login-order"><select><option>Fallback ${i}</option></select><button>↑</button><button>↓</button></div>
              <div class="login-actions"><button>Verify</button><button>Rename</button><button>Remove</button></div>
            </div></div>`).join("")}
          </div>
        </section>
        <section class="login-section" id="integrations"><h3>Integrations</h3><button>Rescan GitHub</button></section>
      </div>
    </div>
  </div></div>
  <div id="paint-layer" style="position:fixed; inset:0; z-index:5"></div>
  <div class="mc-overflow-menu" style="left:20px; top:20px"><button class="mc-overflow-item">Action</button></div>
  <div class="mc-tab" style="display:flex; width:140px">
    <span id="tile-identity" style="white-space:nowrap">Codex · Spark</span>
    <span class="mc-usage-chip mc-usage-chip--tile"><span class="mc-usage-chip-summary">A long quota reset indicator</span></span>
  </div>
  <div class="mc-usage-strip">${tones.map((tone) => `<span class="mc-usage-chip mc-usage-chip--${tone}">${tone}</span>`).join("")}</div>
  <div class="mc-rail" id="behavior-rail" style="height:220px">
    <section class="mc-projects-section">
      <div class="mc-projects-header">Projects</div>
      <div class="mc-projects-list"><div class="mc-project-row" id="project-row"><span class="mc-project-count">2</span>Arbor</div></div>
    </section>
    <div class="mc-apps-group"><div class="mc-apps-buttons">
      <button class="mc-app-button">Antigravity</button><button class="mc-app-button">Claude</button>
      <button class="mc-app-button">Codex</button><button class="mc-app-button">Cursor</button><button class="mc-app-button">Grok</button>
    </div></div>
    <button class="mc-new" id="rail-new">+ New terminal</button>
    <button class="mc-tidy">Arrange grid</button>
    <span class="mc-project-dot working" id="dot-working"></span>
    <span class="mc-project-dot attention" id="dot-attention"></span>
    <span class="mc-project-dot idle" id="dot-idle"></span>
  </div>
  <div class="term-popout-root" id="popout">pop</div>
  <div class="project-chat" id="motion-probes" style="position:absolute;left:-5000px;top:0;width:400px;height:auto">
    ${["working", "merging", "loading", "reconnecting", "connected", "disconnected"].map((state) =>
      `<span class="project-chat-conn-dot" data-state="${state}" id="conn-${state}"></span>`).join("")}
    <span class="project-chat-conn-label" id="conn-label">Reconnecting…</span>
    <article class="project-chat-message" data-streaming="true"><div class="project-chat-assistant-head"><h4 id="streaming-head">Claude</h4></div></article>
    <span class="project-chat-activity-spinner" id="tool-spinner"></span>
    <button class="meridian-app-update-pill is-new" id="update-new">Update available</button>
    <button class="meridian-app-update-pill" id="update-known">Update available</button>
    <span class="project-chat-working-dots">${[1, 2, 3].map((n) => `<span id="working-dot-${n}"></span>`).join("")}</span>
    <span class="project-chat-task-spinner" id="task-spinner"></span>
    <span class="project-chat-task-spinner is-mini" id="plan-pill-spinner"></span>
    <span class="project-chat-task-spinner is-mini is-step" id="plan-step-spinner"></span>
    <div class="project-chat-task"><span class="project-chat-task-status" data-kind="working"><span class="project-chat-task-spinner" id="row-spinner"></span></span>
      <span class="project-chat-task-status" data-kind="merging" id="status-merging"></span>
      <span class="project-chat-task-status" data-kind="reviewing" id="status-reviewing"></span>
      <span class="project-chat-task-status" data-kind="waiting" id="status-waiting"></span></div>
    <div class="project-chat-group-summary"><span data-kind="merging"><svg id="group-merging"></svg></span>
      <span data-kind="reviewing"><svg id="group-reviewing"></svg></span><span data-kind="waiting"><svg id="group-waiting"></svg></span></div>
    <div data-tone="active"><span class="project-chat-session-dot" id="session-active"></span></div>
    <div data-tone="rest"><span class="project-chat-session-dot" id="session-rest"></span></div>
    <span class="deploy-banner-dot" id="deploy-dot"></span>
    <span class="sweep-spinner" id="sweep-spinner"></span>
    <div class="task-automation" data-tone="busy"><span class="task-automation-mark" id="automation-busy"></span></div>
    <div class="task-automation" data-tone="waiting"><span class="task-automation-mark" id="automation-waiting"></span></div>
    <div class="task-automation" data-tone="paused"><span class="task-automation-mark" id="automation-paused"></span></div>
    <div class="chat-model-popover" id="model-popover">Models</div>
    <div class="meridian-confirm-backdrop" id="confirm-backdrop" style="position:static"><div class="meridian-confirm-dialog" id="confirm-dialog">Sure?</div></div>
  </div>
  <div class="mc-kill-modal-overlay" id="modal-overlay" style="inset:auto;left:480px;top:120px;width:240px;height:220px">
    <div data-overflow-menu-layer>
      <div class="mc-overflow-menu" id="menu-in-layer" style="left:500px;top:150px"><button class="mc-overflow-item">Delete</button></div>
    </div>
  </div>
  <div class="mc-overflow-menu" id="menu-under" style="left:500px;top:150px"><button class="mc-overflow-item">Hidden</button></div>
  <span id="probe-panel" style="background:var(--panel)"></span>
  <span id="probe-panel-subtle" style="background:var(--panel-subtle)"></span>
  <span id="probe-surface" style="background:var(--dt-surface-0)"></span>
  <span id="probe-warn-soft" style="background:var(--warn-soft)"></span>
  <span id="probe-warn-text" style="color:var(--warn-text)"></span>
  <div id="panel-probes" style="position:absolute;left:-5000px;top:0">
    ${panelHeights.flatMap((height) => panelNotices.map((notice) => `
      <div class="panel-probe" data-notice="${notice.kind}" style="width:400px;height:${height}px;overflow:hidden">
        <div class="mc-panel-body"><div class="mc-panel-terminal">
          <div class="mc-terminal-tile" style="position:relative;width:100%;height:100%">
            <div class="mc-terminal-host panel-host" style="width:100%;height:100%"><div style="position:relative;height:384px"><span class="panel-row" style="display:block;height:16px">first row</span>
              <div class="panel-canvas" style="position:absolute;inset:0;z-index:1"></div></div></div>
            ${notice.html}
          </div>
        </div></div>
      </div>`)).join("")}
  </div>
  <div id="filter-pill-probes" style="position:absolute;left:-5000px;top:0">
    ${[
      { name: "default", width: 272, counts: [1, 0, 0, 0], pressed: 0 },
      { name: "busy", width: 272, counts: [12, 8, 14, 3], pressed: 2 },
      { name: "narrow", width: 210, counts: [1, 0, 0, 0], pressed: 0 },
    ].map(({ name, width, counts, pressed }) => `
      <div class="filter-pill-probe project-chat" data-probe="${name}" style="width:${width}px;height:auto">
        <div class="project-chat-sidebar-controls">
          <div class="project-chat-filter-pills">
            <button type="button" class="project-chat-filter-pill" aria-pressed="${pressed === 0}"><span>All</span></button>
            <button type="button" class="project-chat-filter-pill" aria-pressed="${pressed === 1}"><span>Active</span><span class="project-chat-filter-count">${counts[0]}</span></button>
            <button type="button" class="project-chat-filter-pill" aria-pressed="${pressed === 2}"><span>Needs you</span><span class="project-chat-filter-count">${counts[1]}</span></button>
            <button type="button" class="project-chat-filter-pill" aria-pressed="${pressed === 3}"><span>Draft</span><span class="project-chat-filter-count">${counts[2]}</span></button>
            <button type="button" class="project-chat-filter-pill" aria-pressed="${pressed === 4}"><span>Idle</span><span class="project-chat-filter-count">${counts[3]}</span></button>
          </div>
        </div>
      </div>`).join("")}
  </div>
`;

// This function is serialized into the fixture, so keep its dependencies
// inside the function. All measurements come from the browser's DOM and CSSOM.
function measure(blue: typeof ACCENTS.Blue) {
  const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const style = (selector: string, pseudo?: string) => getComputedStyle(get(selector), pseudo);
  const root = document.documentElement;
  const reading = ["celestial", "night-circuit", "dusk"].map((theme) => {
    root.dataset.theme = theme;
    root.dataset.accent = "Blue";
    root.style.setProperty("--accent", theme === "celestial" ? blue.light : blue.dark);
    root.style.setProperty("--font-mono", '"Test Mono", monospace');
    const tokens = style("html");
    const accent = tokens.getPropertyValue("--accent").trim();
    const active = ["--glass-fill", "--focus-ring", "--chrome-active-text"].every(
      (token) => tokens.getPropertyValue(token).trim() === accent,
    );
    const sizes = [-1, 0, 2].map((offset) => {
      root.style.setProperty("--density-offset", offset + "px");
      return [style(".project-chat-message").fontSize, style(".project-chat-composer-card textarea").fontSize,
        style(".project-chat-prose pre code").fontSize, style(".project-chat-reading").rowGap];
    });
    return { active, sizes, family: style(".project-chat-prose pre code").fontFamily };
  });
  delete root.dataset.accent;
  for (const key of ["--density-offset", "--font-mono", "--accent"]) root.style.removeProperty(key);
  root.dataset.theme = "night-circuit";
  const box = (selector: string) => get(selector).getBoundingClientRect();
  const stacked = (selector: string) => {
    const [first, second] = get(selector).children;
    return second.getBoundingClientRect().top >= first.getBoundingClientRect().bottom;
  };
  // The panel probes are measured one at a time at the window's top-left corner,
  // where a hit test can reach them, and hidden again before anything else is read.
  const probes = get("#panel-probes");
  probes.style.cssText = "position:fixed;left:0;top:0;z-index:2147483647";
  const probePanels = [...probes.querySelectorAll<HTMLElement>(".panel-probe")];
  for (const panel of probePanels) panel.style.display = "none";
  const panelHosts = probePanels.map((panel) => {
    panel.style.display = "block";
    const tile = panel.querySelector<HTMLElement>(".mc-terminal-tile")!;
    const tileBox = tile.getBoundingClientRect();
    const button = panel.querySelector<HTMLElement>("button");
    const buttonBox = button?.getBoundingClientRect();
    const hit = buttonBox
      ? document.elementFromPoint(buttonBox.left + buttonBox.width / 2, buttonBox.top + buttonBox.height / 2)
      : null;
    const hostBox = panel.querySelector<HTMLElement>(".panel-host")!.getBoundingClientRect();
    const rowBox = panel.querySelector<HTMLElement>(".panel-row")!.getBoundingClientRect();
    const rowHit = document.elementFromPoint(rowBox.left + 40, rowBox.top + rowBox.height / 2);
    const noticeBox = panel.querySelector<HTMLElement>(".mc-observer-banner, .mc-blocked-banner")?.getBoundingClientRect();
    const result = {
      notice: panel.dataset.notice!,
      panel: panel.getBoundingClientRect().height,
      tile: tileBox.height,
      host: hostBox.height,
      // The host ends at the tile's bottom padding, whatever sits above it.
      hostToTileBottom: tileBox.bottom - hostBox.bottom,
      noticeBottom: noticeBox ? noticeBox.bottom : null,
      firstRow: {
        top: rowBox.top,
        // The terminal's own surface is what a point on the first row reaches.
        uncovered: Boolean(rowHit && panel.querySelector(".panel-host")!.contains(rowHit)),
      },
      button: button && buttonBox ? {
        label: button.textContent,
        height: buttonBox.height,
        insideTile: buttonBox.top >= tileBox.top && buttonBox.bottom <= tileBox.bottom
          && buttonBox.left >= tileBox.left && buttonBox.right <= tileBox.right,
        receivesClick: hit === button,
      } : null,
    };
    panel.style.display = "none";
    return result;
  });
  probes.style.cssText = "display:none";
  const focus = (selector: string) => {
    get(selector).focus();
    const { outlineStyle, outlineWidth } = style(selector);
    return [outlineStyle, outlineWidth];
  };
  const panel = get(".account-settings-panel");
  panel.scrollTop = panel.scrollHeight;
  const rail = Array.from(document.querySelectorAll(".mc-project-subprimary")).map((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const row = element.closest(".mc-project-subrow")!.getBoundingClientRect();
    return { text: element.textContent, lines: range.getClientRects().length, fits: text.right <= row.right + 0.5 };
  });
  const night = {
    railAnimation: style(".meridian-rail", "::after").animationDuration,
    surfaceAnimation: style(".surface-container", "::after").animationDuration,
    railAnimationName: style(".meridian-rail", "::after").animationName,
    surfaceAnimationName: style(".surface-container", "::after").animationName,
    railPointer: style(".meridian-rail", "::after").pointerEvents,
    surfacePointer: style(".surface-container", "::after").pointerEvents,
    railSpine: style(".meridian-rail", "::before").backgroundImage,
    scanLines: style(".surface-container", "::before").backgroundImage,
    stagePlayState: style(".mc-stage", "::before").animationPlayState,
    animatedProperties: [...new Set(
      document.getAnimations().filter((animation) => animation instanceof CSSAnimation &&
        animation.animationName.startsWith("night-circuit-"))
        .flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes())
        .flatMap((frame) => Object.keys(frame))
        .filter((property) => !["offset", "computedOffset", "easing", "composite"].includes(property)),
    )].sort(),
  };
  const surfaceSnapshot = () => [
    ".meridian-titlebar", ".meridian-rail", ".surface-container", ".mc-root", ".dv-shell",
  ].map((selector) => {
    const { width, height } = box(selector);
    const { display, position, overflow, pointerEvents, zIndex, backgroundColor, backgroundImage, color } = style(selector);
    return { geometry: [width, height, display, position, overflow, pointerEvents, zIndex],
      paint: [backgroundColor, backgroundImage, color] };
  });
  const paintOf = () => ({
    diagnostics: style(".diagnostics").backgroundColor,
    settings: style(".account-settings-panel").backgroundColor,
    dock: style("#dock-surface").backgroundColor,
    popout: style("#popout").backgroundColor,
    banner: style("#local-banner").backgroundColor,
    bannerText: style("#local-banner").color,
    probePanel: style("#probe-panel").backgroundColor,
    probeSubtle: style("#probe-panel-subtle").backgroundColor,
    probeSurface: style("#probe-surface").backgroundColor,
    probeWarnSoft: style("#probe-warn-soft").backgroundColor,
    probeWarnText: style("#probe-warn-text").color,
  });
  const dark = surfaceSnapshot();
  const crashDark = style(".meridian-crash-fallback").backgroundColor;
  const paintDark = paintOf();
  document.documentElement.dataset.theme = "celestial";
  const light = surfaceSnapshot();
  const crashLight = style(".meridian-crash-fallback").backgroundColor;
  const paintLight = paintOf();
  document.documentElement.dataset.theme = "dusk";
  const dusk = surfaceSnapshot();
  const paintDusk = paintOf();
  const duskRow = getComputedStyle(get("#project-row"));
  const duskTheme = {
    rowLeftBorder: duskRow.borderLeftWidth,
    rowRadius: duskRow.borderTopLeftRadius,
    toggleBorder: style(".meridian-theme-toggle").borderTopColor,
  };
  document.documentElement.dataset.theme = "night-circuit";
  const chips = Array.from(document.querySelectorAll<HTMLElement>(".mc-usage-strip > .mc-usage-chip")).map((element) => {
    const tone = [...element.classList].find((name) => name.startsWith("mc-usage-chip--")) ?? "";
    const computed = getComputedStyle(element);
    return {
      tone: tone.replace("mc-usage-chip--", ""),
      color: computed.color,
      borderColor: computed.borderTopColor,
      borderStyle: computed.borderTopStyle,
      opacity: computed.opacity,
    };
  });
  const dotState = (selector: string) => {
    const computed = style(selector);
    const before = getComputedStyle(get(selector), "::before");
    return { content: before.content, animationName: computed.animationName, playState: computed.animationPlayState };
  };
  // What is animating one element (or its pseudo-element) right now, straight from the browser.
  const motion = ([selector, pseudo]: readonly [string, string?]) => {
    const target = get(selector);
    const running = document.getAnimations().filter((animation) => animation instanceof CSSAnimation &&
      (animation.effect as KeyframeEffect).target === target &&
      ((animation.effect as KeyframeEffect).pseudoElement ?? undefined) === pseudo);
    const timing = running[0]?.effect?.getComputedTiming();
    return {
      target: selector + (pseudo ?? ""),
      names: running.map((animation) => (animation as CSSAnimation).animationName),
      states: running.map((animation) => animation.playState),
      properties: [...new Set(running.flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes())
        .flatMap((frame) => Object.keys(frame))
        .filter((property) => !["offset", "computedOffset", "easing", "composite"].includes(property)))].sort(),
      opacities: [...new Set(running.flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes())
        .map((frame) => Number(frame.opacity)))].sort(),
      duration: Number(timing?.duration ?? 0),
      delay: Number(timing?.delay ?? 0),
      endless: timing?.iterations === Infinity,
      easing: getComputedStyle(target, pseudo).animationTimingFunction,
    };
  };
  const activity = ([
    ["#conn-working"], ["#conn-merging"], ["#conn-loading"], ["#conn-reconnecting"],
    ["#streaming-head", "::after"], ["#tool-spinner"],
    ["#working-dot-1"], ["#working-dot-2"], ["#working-dot-3"],
    ["#task-spinner"], ["#plan-pill-spinner"], ["#plan-step-spinner"], ["#row-spinner"],
    ["#status-merging"], ["#status-reviewing"], ["#group-merging"], ["#group-reviewing"],
    ["#session-active"], ["#deploy-dot"], ["#sweep-spinner"], ["#dot-working"],
    ["#automation-busy"], ["#automation-waiting"],
  ] as const).map(motion);
  const decorative = ([
    ["#model-popover"], ["#confirm-backdrop"], ["#confirm-dialog"], ["#update-new"],
    [".meridian-rail", "::after"], [".surface-container", "::after"],
  ] as const).map(motion);
  const atRest = ([
    ["#conn-connected"], ["#conn-disconnected"], ["#status-waiting"], ["#group-waiting"],
    ["#session-rest"], ["#dot-attention"], ["#dot-idle"], ["#automation-paused"], ["#update-known"],
  ] as const).map(motion);
  const projectRow = get("#project-row");
  const projectBox = projectRow.getBoundingClientRect();
  const appsBox = get("#behavior-rail .mc-apps-buttons").getBoundingClientRect();
  const layerMenu = get("#menu-in-layer");
  const layerBox = layerMenu.getBoundingClientRect();
  const layerHit = document.elementFromPoint(layerBox.left + 12, layerBox.top + 12);
  const appButtons = [...document.querySelectorAll<HTMLElement>("#behavior-rail .mc-app-button")];
  const accountList = get("#settings-accounts");
  accountList.scrollTop = accountList.scrollHeight;
  const accountSection = accountList.getBoundingClientRect();
  const integrations = box("#integrations");
  const bodyStyle = getComputedStyle(document.body);
  const railBox = get("#behavior-rail").getBoundingClientRect();
  const filterPills = [...document.querySelectorAll<HTMLElement>(".filter-pill-probe")].map((probe) => {
    const group = probe.querySelector<HTMLElement>(".project-chat-filter-pills")!;
    const groupBox = group.getBoundingClientRect();
    const pills = [...group.querySelectorAll<HTMLElement>(".project-chat-filter-pill")];
    const rowCounts = new Map<number, number>();
    let inside = true;
    for (const pill of pills) {
      const rect = pill.getBoundingClientRect();
      const top = Math.round(rect.top);
      rowCounts.set(top, (rowCounts.get(top) ?? 0) + 1);
      if (rect.left < groupBox.left - 0.5 || rect.right > groupBox.right + 0.5 || pill.scrollWidth > pill.clientWidth) {
        inside = false;
      }
    }
    const rows = [...rowCounts.entries()].sort(([a], [b]) => a - b).map(([, count]) => count);
    return {
      name: probe.dataset.probe!,
      rows,
      inside,
      overflow: group.scrollWidth > group.clientWidth,
    };
  });
  return {
    reading,
    narrow: matchMedia("(max-width: 640px)").matches,
    reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
    rail,
    diagnosticsStack: stacked(".diagnostics-grid"),
    focus: [focus(".diagnostics-footer button")],
    dialogEndVisible: panel.scrollTop > 0 && box("#dialog-end").bottom <= box(".account-settings-panel").bottom,
    menu: {
      fixed: style(".mc-overflow-menu").position === "fixed",
      takesPointer: document.elementFromPoint(24, 24)?.closest(".mc-overflow-menu") === get(".mc-overflow-menu"),
    },
    tile: {
      shrink: style(".mc-usage-chip--tile").flexShrink,
      summaryClips: style(".mc-usage-chip-summary").textOverflow,
      identityFits: get("#tile-identity").scrollWidth <= get("#tile-identity").clientWidth,
    },
    night,
    motion: { activity, decorative, atRest },
    surfaces: { dark, light, dusk },
    duskTheme,
    theme: {
      height: box(".meridian-theme-toggle").height,
      nameVisible: box(".meridian-theme-toggle-name").width > 0,
      focus: focus(".meridian-theme-toggle"),
      accessibleDetailClipped: style(".meridian-theme-toggle-label").clip !== "auto",
      crashDark,
      crashLight,
    },
    paint: { dark: paintDark, light: paintLight, dusk: paintDusk },
    chips,
    dots: {
      working: dotState("#dot-working"),
      attention: dotState("#dot-attention"),
      idle: dotState("#dot-idle"),
      hidden: dotState("#hidden-dot"),
    },
    subdots: {
      live: style(".mc-project-subdot.live").backgroundColor,
      dead: style("#subdot-dead").backgroundColor,
      deadShadow: style("#subdot-dead").boxShadow,
      deadWidth: box("#subdot-dead").width,
    },
    projects: {
      sectionHeight: box("#behavior-rail .mc-projects-section").height,
      rowHeight: projectBox.height,
      appsBelowRow: appsBox.top >= projectBox.bottom - 1,
      railOverflowY: style("#behavior-rail").overflowY,
      railOverflowX: style("#behavior-rail").overflowX,
      listOverflowY: style("#behavior-rail .mc-projects-list").overflowY,
    },
    apps: {
      inside: appButtons.every((button) => button.getBoundingClientRect().right <= appsBox.right + 1),
      clipped: appButtons.filter((button) => button.scrollWidth > button.clientWidth).map((button) => button.textContent),
      truncating: appButtons.some((button) => {
        const computed = getComputedStyle(button);
        return computed.textOverflow === "ellipsis" || computed.overflowX !== "visible";
      }),
      hairline: [style("#behavior-rail .mc-apps-group").borderTopStyle, style("#behavior-rail .mc-apps-group").borderTopWidth],
      fontSize: style(".mc-app-button").fontSize,
      focus: focus(".mc-app-button"),
    },
    settingsAccounts: {
      listScrolls: accountList.scrollHeight > accountList.clientHeight,
      integrationsVisible: integrations.top >= accountSection.top && integrations.bottom <= accountSection.bottom + 1,
      fitsWidth: accountList.scrollWidth <= accountList.clientWidth,
      actionsWrapped: box(".login-actions").top >= box(".login-order").bottom,
      groupBorder: style(".login-list").borderTopStyle,
      rowBorder: style(".login-entry").borderTopStyle,
    },
    actions: {
      addMinHeight: style("#rail-new").minHeight,
      addWidth: box("#rail-new").width,
      railWidth: railBox.width,
      quietMatch: style(".mc-new").backgroundColor === style(".mc-tidy").backgroundColor,
      addFocus: focus("#rail-new"),
    },
    type: {
      body: bodyStyle.fontSize,
      lineRatio: Number.parseFloat(bodyStyle.lineHeight) / Number.parseFloat(bodyStyle.fontSize),
      header: style(".mc-projects-header").fontSize,
      row: style("#project-row").fontSize,
      count: style(".mc-project-count").fontSize,
    },
    panelHosts,
    filterPills,
    updatesLayer: {
      screen: Number(style(".project-chat").zIndex),
      list: Number(style(".project-chat-updates-popover").zIndex),
    },
    menuLayer: {
      menuZ: Number(style(".mc-overflow-menu").zIndex),
      overlayZ: Number(style("#modal-overlay").zIndex),
      hitsLayer: Boolean(layerHit && layerMenu.contains(layerHit)),
      layerMax: style("#menu-in-layer").maxWidth,
      railMax: style("#menu-under").maxWidth,
    },
  };
}

type Measurements = ReturnType<typeof measure>;

function inspect(browser: string, width: number, height: number, reduced = false): Measurements {
  const dir = mkdtempSync(join(tmpdir(), "meridian-css-"));
  try {
    const page = join(dir, "fixture.html");
    const links = sheets.map((sheet) => `<link rel="stylesheet" href="${new URL(sheet, import.meta.url).href}">`).join("");
    writeFileSync(page, `<!doctype html><html data-theme="night-circuit"><meta charset="utf-8">
      ${links}<body>${fixture}<pre id="measurements"></pre><script>
      addEventListener("load", () => {
        document.getElementById("measurements").textContent =
          JSON.stringify((${measure.toString()})(${JSON.stringify(ACCENTS.Blue)}));
      });
      </script></body></html>`, "utf8");
    const dom = execFileSync(browser, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`,
      `--window-size=${width},${height}`,
      // Said either way: a computer with animation effects switched off would otherwise report reduced
      // motion for every run, and the animations measured here would all read "none".
      reduced ? "--force-prefers-reduced-motion" : "--force-prefers-no-reduced-motion",
      "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const result = dom.match(/<pre id="measurements">([^<]+)<\/pre>/)?.[1];
    if (!result) throw new Error("Headless Chromium did not return the CSS measurements");
    return JSON.parse(result.replace(/&amp;/g, "&")) as Measurements;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

describe("cockpit styles in Chromium", () => {
  let wide: Measurements;
  let desktop: Measurements;
  let narrow: Measurements;

  beforeAll(() => {
    const browser = browserExecutable();
    wide = inspect(browser, 1440, 900);
    desktop = inspect(browser, 1280, 720);
    narrow = inspect(browser, 620, 820, true);
  }, 55_000);

  it("applies appearance tokens to chat, code, focus and primary controls in every theme", () => {
    for (const { active, sizes, family } of wide.reading) {
      expect(active).toBe(true);
      expect(family).toContain("Test Mono");
      expect(sizes).toEqual([
        ["12.5px", "12.5px", "11px", "4px"],
        ["13.5px", "13.5px", "12px", "6px"],
        ["15.5px", "15.5px", "14px", "10px"],
      ]);
    }
  });

  it("fits all six tile primaries on one line in the 159px rail at both desktop sizes", () => {
    for (const output of [wide, desktop]) {
      expect(output.rail.map((row) => row.text)).toEqual(primaries);
      for (const row of output.rail) expect(row, row.text ?? "").toMatchObject({ lines: 1, fits: true });
    }
  });

  it("draws the updates list above the Tasks screen where that screen takes a layer of its own", () => {
    // At 900px and below the Tasks screen sits on the modal layer. A list on a lower layer opened
    // underneath it: the press did everything except show anything.
    expect(narrow.updatesLayer.screen).toBeGreaterThan(0);
    expect(narrow.updatesLayer.list).toBeGreaterThan(narrow.updatesLayer.screen);
    expect(wide.updatesLayer.list).toBe(narrow.updatesLayer.list);
  });

  it("stacks diagnostics at narrow widths while keeping keyboard focus visible", () => {
    expect(wide).toMatchObject({ narrow: false, diagnosticsStack: false });
    expect(narrow).toMatchObject({ narrow: true, diagnosticsStack: true });
    expect(narrow.focus).toEqual([["solid", "2px"]]);
  });

  it("keeps long Accounts dialogs scrollable and wraps row controls on narrow screens", () => {
    expect(wide.dialogEndVisible).toBe(true);
    expect(narrow.dialogEndVisible).toBe(true);
    expect(wide.settingsAccounts.actionsWrapped).toBe(false);
    expect(narrow.settingsAccounts.actionsWrapped).toBe(true);
  });

  it("keeps the floating menu above competing rail chrome and able to receive a pointer", () => {
    expect(wide.menu).toEqual({ fixed: true, takesPointer: true });
  });

  it("lets the quota indicator shrink and clip while the tile identity fits", () => {
    expect(wide.tile).toEqual({ shrink: "1", summaryClips: "ellipsis", identityFits: true });
  });

  it("keeps the Night Circuit rail and surface animations out of pointer input and respects reduced motion", () => {
    expect(wide.reduced).toBe(false);
    expect(narrow.reduced).toBe(true);
    expect(wide.night).toMatchObject({ railAnimation: "7s", surfaceAnimation: "9s", railPointer: "none", surfacePointer: "none" });
    expect(wide.night.railSpine).toContain("linear-gradient");
    expect(wide.night.scanLines).toContain("repeating-linear-gradient");
    expect(wide.night.stagePlayState).toBe("paused");
    expect(wide.night.animatedProperties).toEqual(["opacity", "transform"]);
    expect(narrow.night).toMatchObject({ railAnimationName: "none", surfaceAnimationName: "none" });
  });

  it("repaints the shell, rail, surface, stage and dock without changing their layout", () => {
    const { dark, light } = wide.surfaces;
    expect(dark.map((surface) => surface.geometry)).toEqual(light.map((surface) => surface.geometry));
    for (const [index, surface] of dark.entries()) expect(surface.paint).not.toEqual(light[index].paint);
    expect(wide.theme.crashDark).not.toBe(wide.theme.crashLight);
  });

  it("repaints the same surfaces for Dusk Glass, with unboxed rows and controls", () => {
    const { dark, light, dusk } = wide.surfaces;
    expect(dusk.map((surface) => surface.geometry)).toEqual(light.map((surface) => surface.geometry));
    for (const [index, surface] of dusk.entries()) {
      expect(surface.paint).not.toEqual(light[index].paint);
      expect(surface.paint).not.toEqual(dark[index].paint);
    }
    expect(wide.paint.dusk.dock).not.toBe(wide.paint.light.dock);
    expect(wide.duskTheme).toEqual({ rowLeftBorder: "0px", rowRadius: "8px", toggleBorder: "rgba(0, 0, 0, 0)" });
  });

  it("shows a compact, visibly named theme toggle with a keyboard focus ring", () => {
    expect(wide.theme).toMatchObject({ height: 24, nameVisible: true, focus: ["solid", "2px"], accessibleDetailClipped: true });
  });

  it("paints diagnostics and settings from the active theme", () => {
    for (const paint of [wide.paint.dark, wide.paint.light]) {
      expect(paint.diagnostics).toBe(paint.probePanel);
      expect(paint.settings).toBe(paint.probePanel);
      expect(paint.dock).toBe(paint.probeSurface);
      expect(paint.popout).toBe(paint.probeSurface);
      expect(paint.banner).toBe(paint.probeWarnSoft);
      expect(paint.bannerText).toBe(paint.probeWarnText);
      expect(paint.dock).not.toBe("rgb(255, 255, 255)");
    }
    expect(wide.paint.dark.dock).not.toBe(wide.paint.light.dock);
  });

  it("gives every quota state its own computed chip and keeps the meaningful edges", () => {
    expect(wide.chips.map((chip) => chip.tone)).toEqual(["ok", "near", "capped", "stale", "error", "login", "unknown"]);
    const fingerprint = (chip: Measurements["chips"][number]) =>
      [chip.color, chip.borderColor, chip.borderStyle, chip.opacity].join("|");
    expect(new Set(wide.chips.map(fingerprint)).size).toBe(7);
    const byTone = Object.fromEntries(wide.chips.map((chip) => [chip.tone, chip]));
    expect(byTone.ok.borderColor).toBe("rgba(0, 0, 0, 0)");
    expect(byTone.near.borderColor).not.toBe(byTone.ok.borderColor);
    expect(byTone.capped.borderColor).not.toBe(byTone.ok.borderColor);
    expect(byTone.error.borderStyle).toBe("dashed");
    expect(byTone.login.borderStyle).toBe("dashed");
    expect(byTone.unknown.borderStyle).toBe("dotted");
    expect(byTone.unknown.color).not.toBe(byTone.ok.color);
  });

  it("animates every activity indicator, and only those, when motion is allowed", () => {
    for (const indicator of wide.motion.activity) {
      expect(indicator.names, indicator.target).toHaveLength(1);
      expect(indicator.names[0], indicator.target).not.toBe("activity-calm");
      expect(indicator.states, indicator.target).toEqual(["running"]);
    }
    for (const decoration of wide.motion.decorative) expect(decoration.names, decoration.target).toHaveLength(1);
    for (const still of wide.motion.atRest) expect(still.names, still.target).toEqual([]);
  });

  it("draws the eye to a new update with one short glow, then stays still", () => {
    const glow = wide.motion.decorative.find((entry) => entry.target === "#update-new")!;
    expect(glow).toMatchObject({ names: ["app-update-glow"], properties: ["boxShadow"], endless: false });
    expect(glow.duration + glow.delay).toBeLessThanOrEqual(2500);
    expect(narrow.motion.decorative.find((entry) => entry.target === "#update-new")!.names).toEqual([]);
  });

  it("keeps every activity indicator alive under reduced motion with an opacity-only pulse, and stops decoration", () => {
    expect(narrow.reduced).toBe(true);
    for (const indicator of narrow.motion.activity) {
      expect(indicator.names, indicator.target).toEqual(["activity-calm"]);
      expect(indicator.states, indicator.target).toEqual(["running"]);
      // Nothing moves, turns or changes size: opacity is the only thing the keyframes touch.
      expect(indicator.properties, indicator.target).toEqual(["opacity"]);
      expect(indicator.opacities, indicator.target).toEqual([0.4, 1]);
      expect(indicator.duration, indicator.target).toBeGreaterThanOrEqual(1600);
      expect(indicator.duration, indicator.target).toBeLessThanOrEqual(2000);
      expect(indicator.endless, indicator.target).toBe(true);
      expect(indicator.easing, indicator.target).toBe("ease-in-out");
    }
    // The three working dots fade one after another.
    const dotDelays = narrow.motion.activity.filter(({ target }) => target.startsWith("#working-dot-")).map(({ delay }) => delay);
    expect(dotDelays).toEqual([0, 300, 600]);
    for (const decoration of narrow.motion.decorative) expect(decoration.names, decoration.target).toEqual([]);
    for (const still of narrow.motion.atRest) expect(still.names, still.target).toEqual([]);
  });

  it("marks project dots by shape, pulses only the working dot, and pauses that pulse while hidden", () => {
    expect(new Set([wide.dots.working.content, wide.dots.attention.content, wide.dots.idle.content]).size).toBe(3);
    expect(wide.dots.working.content).not.toBe("none");
    expect(wide.dots.working.animationName).toContain("mc-project-dot-working-pulse");
    expect(wide.dots.working.playState).toBe("running");
    expect(wide.dots.attention.animationName).toBe("none");
    expect(wide.dots.idle.animationName).toBe("none");
    expect(wide.dots.hidden.animationName).toContain("mc-project-dot-working-pulse");
    expect(wide.dots.hidden.playState).toBe("paused");
    expect(narrow.dots.working.animationName).toBe("activity-calm");
    expect(wide.subdots.live).not.toBe(wide.subdots.dead);
    expect(wide.subdots.deadShadow).toContain("rgb");
    expect(wide.subdots.deadWidth).toBe(5);
  });

  it("keeps project rows clickable in a short rail and the rail itself the scroller", () => {
    expect(wide.projects.sectionHeight).toBeGreaterThan(wide.projects.rowHeight);
    expect(wide.projects.rowHeight).toBeGreaterThan(10);
    expect(wide.projects.appsBelowRow).toBe(true);
    expect(wide.projects).toMatchObject({ railOverflowY: "auto", railOverflowX: "hidden", listOverflowY: "visible" });
  });

  it("never cuts an Apps name short at the rail's default width: no truncating rule, names wrap inside the group", () => {
    for (const layout of [wide, narrow]) {
      expect(layout.apps.truncating).toBe(false);
      expect(layout.apps.clipped).toEqual([]);
      expect(layout.apps.inside).toBe(true);
    }
  });

  it("keeps Integrations reachable below all accounts without horizontal scrolling", () => {
    for (const layout of [wide, narrow]) {
      expect(layout.settingsAccounts).toMatchObject({
        listScrolls: true, integrationsVisible: true, fitsWidth: true, groupBorder: "solid", rowBorder: "solid",
      });
    }
  });

  it("lays the rail controls out at the readable sizes: the Apps as small text under a hairline, New terminal unclipped", () => {
    expect(wide.apps).toMatchObject({ hairline: ["solid", "1px"], fontSize: "11px" });
    expect(wide.apps.focus).toEqual(["solid", "2px"]);
    expect(wide.actions.addMinHeight).toBe("34px");
    expect(wide.actions.addWidth).toBeGreaterThan(wide.actions.railWidth - 24);
    expect(wide.actions.quietMatch).toBe(true);
    expect(wide.actions.addFocus).toEqual(["solid", "2px"]);
    expect(wide.type.body).toBe("16.5px");
    expect(wide.type.lineRatio).toBeCloseTo(1.45, 2);
    expect(wide.type).toMatchObject({
      header: "12px", row: "13.5px", count: "11.5px",
    });
  });

  it("sizes the terminal host from its panel, taller or shorter than the content inside it", () => {
    expect(wide.panelHosts.map(({ panel }) => panel)).toEqual(panelHeights.flatMap((height) => panelNotices.map(() => height)));
    for (const { notice, panel, tile, host, hostToTileBottom } of wide.panelHosts) {
      // The tile fills the panel; the host is the tile minus its 4px padding,
      // and shorter again by whatever notice is drawn above it.
      expect(tile).toBe(panel);
      expect(hostToTileBottom).toBe(4);
      if (notice === "none") expect(host).toBe(panel - 8);
      else expect(host).toBeLessThan(panel - 8 - 24);
      expect(host).toBeGreaterThan(panel / 2);
    }
  });

  it("keeps the first terminal row readable under a read-only notice", () => {
    for (const { notice, panel, noticeBottom, firstRow } of wide.panelHosts) {
      const where = `${notice} at ${panel}px`;
      expect(firstRow.uncovered, where).toBe(true);
      if (noticeBottom !== null) expect(firstRow.top, where).toBeGreaterThanOrEqual(noticeBottom);
    }
  });

  it("draws Take over and Retry inside the tile, above the terminal, where a click reaches them", () => {
    const withButton = wide.panelHosts.filter(({ notice }) => notice !== "none");
    expect(withButton).toHaveLength(panelHeights.length * (panelNotices.length - 1));
    for (const { notice, panel, button } of withButton) {
      const where = `${notice} at ${panel}px`;
      expect(button?.label, where).toBe(notice === "blocked" ? "Retry" : "Take over");
      expect(button?.height, where).toBeGreaterThanOrEqual(20);
      expect(button?.insideTile, where).toBe(true);
      expect(button?.receivesClick, where).toBe(true);
    }
  });

  it("clicks a menu portaled into a modal", () => {
    expect(wide.menuLayer.menuZ).toBeLessThan(wide.menuLayer.overlayZ);
    expect(wide.menuLayer.overlayZ).toBe(10000);
    expect(wide.menuLayer.hitsLayer).toBe(true);
    expect(wide.menuLayer.layerMax).toBe("320px");
    expect(wide.menuLayer.railMax).toBe("208px");
  });

  it("fits all five sidebar status filter pills on one line at the default width and pairs Draft with Idle when narrow", () => {
    expect(wide.filterPills).toEqual([
      { name: "default", rows: [5], inside: true, overflow: false },
      { name: "busy", rows: [5], inside: true, overflow: false },
      { name: "narrow", rows: [3, 2], inside: true, overflow: false },
    ]);
  });
});


// ── A read-only tile over a real terminal grid ──────────────────────────────
// A read-only tile keeps the owner's grid and never lays out, so the grid can be
// taller than the room the notice leaves. Real xterm, a fixed grid, three notices.
const GRID_ROWS = 50;

// Serialized into the fixture: keep its dependencies inside the function.
function measureReadOnlyGrid(done: (result: unknown) => void, gridRows: number) {
  const tiles = [...document.querySelectorAll<HTMLElement>(".grid-tile")];
  let pending = tiles.length;
  const results: unknown[] = [];
  tiles.forEach((tile, index) => {
    const host = tile.querySelector<HTMLElement>(".mc-terminal-host")!;
    const term = new (window as any).Terminal({ rows: gridRows, cols: 40, fontSize: 13, scrollback: 0 });
    term.open(host);
    const lines = Array.from({ length: gridRows }, (_, row) => `row-${String(row + 1).padStart(2, "0")}`);
    // Positions come from xterm's own row elements, which exist from open(). Their
    // text is painted on a later frame that a headless run does not always reach,
    // so what each row holds is read from the terminal's buffer instead.
    term.write(lines.join("\r\n"), () => { setTimeout(() => {
      const rows = [...host.querySelectorAll<HTMLElement>(".xterm-rows > div")];
      const notice = tile.querySelector<HTMLElement>(".mc-observer-banner, .mc-blocked-banner")!;
      const see = (index: number) => {
        const row = rows[index];
        const box = row.getBoundingClientRect();
        const hostBox = host.getBoundingClientRect();
        const tileBox = tile.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + 30, box.top + box.height / 2);
        return {
          text: term.buffer.active.getLine(index).translateToString(true),
          insideHost: box.top >= hostBox.top - 0.5 && box.bottom <= hostBox.bottom + 0.5,
          insideTile: box.top >= tileBox.top && box.bottom <= tileBox.bottom,
          belowNotice: box.top >= notice.getBoundingClientRect().bottom,
          reachesTerminal: Boolean(hit && host.contains(hit)),
        };
      };
      const gridHeight = rows[rows.length - 1].getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
      // As the tile opens: the newest output is what a reader needs first.
      const lastAtOpen = see(rows.length - 1);
      rows[0].scrollIntoView({ block: "nearest" });
      const firstAfterScroll = see(0);
      rows[rows.length - 1].scrollIntoView({ block: "nearest" });
      const lastAfterScroll = see(rows.length - 1);
      results[index] = {
        notice: tile.dataset.notice,
        rows: rows.length,
        termRows: term.rows,
        gridTallerThanHost: gridHeight > host.clientHeight,
        lastAtOpen, firstAfterScroll, lastAfterScroll,
      };
      pending -= 1;
      if (pending === 0) done(results);
    }, 200); });
  });
}

type ReadOnlyRow = { text: string; insideHost: boolean; insideTile: boolean; belowNotice: boolean; reachesTerminal: boolean };
type ReadOnlyGrid = {
  notice: string; rows: number; termRows: number; gridTallerThanHost: boolean;
  lastAtOpen: ReadOnlyRow; firstAfterScroll: ReadOnlyRow; lastAfterScroll: ReadOnlyRow;
};

function inspectReadOnlyGrid(browser: string): ReadOnlyGrid[] {
  const dir = mkdtempSync(join(tmpdir(), "meridian-css-"));
  try {
    const page = join(dir, "fixture.html");
    const href = (file: string) => new URL(file, import.meta.url).href;
    const links = ["../node_modules/@xterm/xterm/css/xterm.css", ...sheets]
      .map((sheet) => `<link rel="stylesheet" href="${href(sheet)}">`).join("");
    const tiles = panelNotices.filter(({ kind }) => kind !== "none").map((notice, index) => `
      <div class="grid-tile-frame" style="position:fixed;left:${index * 420}px;top:0;width:400px;height:680px">
        <div class="mc-panel-body"><div class="mc-panel-terminal">
          <div class="mc-terminal-tile grid-tile" data-notice="${notice.kind}" data-ownership="${notice.kind === "blocked" ? "blocked" : "observer"}"
            style="position:relative;width:100%;height:100%">
            <div class="mc-terminal-host" style="width:100%;height:100%"></div>
            ${notice.html}
          </div>
        </div></div>
      </div>`).join("");
    writeFileSync(page, `<!doctype html><html data-theme="night-circuit"><meta charset="utf-8">
      ${links}<script src="${href("../node_modules/@xterm/xterm/lib/xterm.js")}"></script>
      <body><div class="mc-root">${tiles}</div><pre id="measurements"></pre><script>
      addEventListener("load", () => {
        (${measureReadOnlyGrid.toString()})((result) => {
          document.getElementById("measurements").textContent = JSON.stringify(result);
        }, ${GRID_ROWS});
      });
      </script></body></html>`, "utf8");
    const dom = execFileSync(browser, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`, "--window-size=1440,900",
      "--force-prefers-no-reduced-motion",
      "--allow-file-access-from-files", "--virtual-time-budget=8000",
      "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 20_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    const result = dom.match(/<pre id="measurements">([^<]+)<\/pre>/)?.[1];
    if (!result) throw new Error("Headless Chromium did not return the terminal grid measurements");
    return JSON.parse(result.replace(/&amp;/g, "&")) as ReadOnlyGrid[];
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

describe("a read-only tile over a real terminal grid", () => {
  let grids: ReadOnlyGrid[];

  beforeAll(() => {
    grids = inspectReadOnlyGrid(browserExecutable());
  }, 30_000);

  it("opens on the newest row and lets the reader scroll to the first, without resizing the grid", () => {
    expect(grids.map(({ notice }) => notice)).toEqual(["held", "free", "blocked"]);
    const last = `row-${GRID_ROWS}`;
    for (const grid of grids) {
      const where = grid.notice;
      // The grid is the owner's: every row is there and it does not fit the host.
      expect(grid.termRows, where).toBe(GRID_ROWS);
      expect(grid.rows, where).toBe(GRID_ROWS);
      expect(grid.gridTallerThanHost, where).toBe(true);
      const visible = { insideHost: true, insideTile: true, belowNotice: true, reachesTerminal: true };
      expect(grid.lastAtOpen, where).toEqual({ text: last, ...visible });
      expect(grid.firstAfterScroll, where).toEqual({ text: "row-01", ...visible });
      expect(grid.lastAfterScroll, where).toEqual({ text: last, ...visible });
    }
  });
});

// ── S0-Y: missionControl.css split by area, cascade unchanged ────────────────
// missionControl.css is now an index that @imports rail, stage, tiles,
// projects, usage and terminal-search, in the single file's original order.
// These are the computed styles the single file gave (recorded before the
// split, Chromium 1280x720) for elements styled by every part of it; the split
// files must give exactly the same.
const cascadeFixture = `
  <div class="mc-root" style="height:420px">
    <div class="mc-rail">
      <button class="mc-new" id="c-add">+ New terminal</button>
      <div class="mc-projects-section"><div class="mc-project-row active" id="c-project">Arbor
        <span class="mc-project-dot working" id="c-dot"></span></div></div>
    </div>
    <div class="mc-stage" id="c-stage">
      <div class="mc-tile-dead" id="c-dead"><button>Restart</button></div>
      <div class="mc-tab" id="c-tab"><span class="mc-tab-title">w2</span></div>
      <div class="mc-search-bar" id="c-search"><input class="mc-search-input"></div>
    </div>
  </div>
  <div class="mc-usage-strip"><span class="mc-usage-chip mc-usage-chip--capped" id="c-chip">capped</span></div>
`;

const CASCADE_ELEMENTS = ["c-add", "c-project", "c-dot", "c-stage", "c-dead", "c-tab", "c-search", "c-chip"];
const CASCADE_PROPERTIES = [
  "display", "position", "box-sizing", "color", "background-color", "font-size", "font-weight", "line-height",
  "padding-top", "padding-left", "margin-top", "border-top-width", "border-top-style", "border-top-left-radius",
  "width", "height", "gap", "z-index", "opacity", "overflow-y", "animation-name", "cursor",
];

function cascadeComputed(browser: string): Record<string, Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "meridian-css-cascade-"));
  try {
    const page = join(dir, "cascade.html");
    const links = sheets.map((sheet) => `<link rel="stylesheet" href="${new URL(sheet, import.meta.url).href}">`).join("");
    writeFileSync(page, `<!doctype html><html data-theme="night-circuit"><meta charset="utf-8">${links}
      <body>${cascadeFixture}<pre id="measurements"></pre><script>
      addEventListener("load", () => {
        const ids = ${JSON.stringify(CASCADE_ELEMENTS)};
        const props = ${JSON.stringify(CASCADE_PROPERTIES)};
        const out = {};
        for (const id of ids) {
          const style = getComputedStyle(document.getElementById(id));
          out[id] = Object.fromEntries(props.map((prop) => [prop, style.getPropertyValue(prop)]));
        }
        document.getElementById("measurements").textContent = JSON.stringify(out);
      });
      </script></body></html>`, "utf8");
    const dom = execFileSync(browser, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`, "--window-size=1280,720",
      "--force-prefers-no-reduced-motion",
      "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const result = dom.match(/<pre id="measurements">([^<]+)<\/pre>/)?.[1];
    if (!result) throw new Error("Headless Chromium did not return the cascade measurements");
    return JSON.parse(result.replace(/&amp;/g, "&").replace(/&quot;/g, '"')) as Record<string, Record<string, string>>;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

const SINGLE_FILE_CASCADE: Record<string, Record<string, string>> = {
  "c-add": {
    "display": "block",
    "position": "static",
    "box-sizing": "border-box",
    "color": "rgb(120, 157, 166)",
    "background-color": "color(srgb 0.0243137 0.065098 0.0870588)",
    "font-size": "13px",
    "font-weight": "500",
    "line-height": "normal",
    "padding-top": "7px",
    "padding-left": "10px",
    "margin-top": "0px",
    "border-top-width": "1px",
    "border-top-style": "solid",
    "border-top-left-radius": "7px",
    "width": "228px",
    "height": "34px",
    "gap": "normal",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "pointer"
  },
  "c-project": {
    "display": "flex",
    "position": "relative",
    "box-sizing": "content-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "rgb(11, 40, 49)",
    "font-size": "13.5px",
    "font-weight": "500",
    "line-height": "19.575px",
    "padding-top": "5px",
    "padding-left": "8px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "210px",
    "height": "19.5625px",
    "gap": "6px",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "pointer"
  },
  "c-dot": {
    "display": "flex",
    "position": "static",
    "box-sizing": "content-box",
    "color": "rgb(182, 255, 74)",
    "background-color": "rgba(0, 0, 0, 0)",
    "font-size": "9px",
    "font-weight": "500",
    "line-height": "9px",
    "padding-top": "0px",
    "padding-left": "0px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "9px",
    "height": "9px",
    "gap": "normal",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "mc-project-dot-working-pulse",
    "cursor": "pointer"
  },
  "c-stage": {
    "display": "flex",
    "position": "relative",
    "box-sizing": "content-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "rgba(0, 0, 0, 0)",
    "font-size": "16.5px",
    "font-weight": "400",
    "line-height": "23.925px",
    "padding-top": "0px",
    "padding-left": "0px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "1035px",
    "height": "420px",
    "gap": "normal",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
  },
  "c-dead": {
    "display": "flex",
    "position": "absolute",
    "box-sizing": "content-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "color(srgb 0.027451 0.0745098 0.0980392 / 0.86)",
    "font-size": "16.5px",
    "font-weight": "400",
    "line-height": "23.925px",
    "padding-top": "0px",
    "padding-left": "0px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "1035px",
    "height": "420px",
    "gap": "8px",
    "z-index": "10",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
  },
  "c-tab": {
    "display": "flex",
    "position": "static",
    "box-sizing": "border-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "rgba(0, 0, 0, 0)",
    "font-size": "12.5px",
    "font-weight": "400",
    "line-height": "18.125px",
    "padding-top": "0px",
    "padding-left": "12px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "1035px",
    "height": "420px",
    "gap": "8px",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
  },
  "c-search": {
    "display": "flex",
    "position": "absolute",
    "box-sizing": "content-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "rgb(7, 19, 25)",
    "font-size": "12px",
    "font-weight": "400",
    "line-height": "17.4px",
    "padding-top": "4px",
    "padding-left": "6px",
    "margin-top": "0px",
    "border-top-width": "1px",
    "border-top-style": "solid",
    "border-top-left-radius": "6px",
    "width": "166px",
    "height": "24px",
    "gap": "4px",
    "z-index": "10",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
  },
  "c-chip": {
    "display": "flex",
    "position": "static",
    "box-sizing": "content-box",
    "color": "rgb(255, 113, 138)",
    "background-color": "rgb(7, 19, 25)",
    "font-size": "11px",
    "font-weight": "400",
    "line-height": "13.2px",
    "padding-top": "1px",
    "padding-left": "6px",
    "margin-top": "0px",
    "border-top-width": "1px",
    "border-top-style": "solid",
    "border-top-left-radius": "6px",
    "width": "1230px",
    "height": "13.1875px",
    "gap": "0px",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
  }
};

describe("missionControl.css split by area", () => {
  it("gives the same computed styles the single file gave, for elements from every part of it", () => {
    const computed = cascadeComputed(browserExecutable());
    expect(Object.keys(computed)).toEqual(CASCADE_ELEMENTS);
    for (const id of CASCADE_ELEMENTS) expect(computed[id], id).toEqual(SINGLE_FILE_CASCADE[id]);
  }, 30_000);
});
