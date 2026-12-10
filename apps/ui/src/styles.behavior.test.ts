import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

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
  "theme/fonts.css", "theme/tokens.css", "styles.css", "designTokens.css", "theme/nightCircuit.css", "theme/dusk.css", "theme/glass.css",
  "mc/projectsRail.css", "mc/missionControl.css", "mc/overflowMenu.css", "mc/workerActivity.css",
  "changes/seatChanges.css", "diagnostics/diagnostics.css", "insights/insights.css",
  "settings/settings-window.css", "settings/account-settings.css",
];

const primaries = [
  "Worker 4 · Antigravity · Gemini", "Worker 1 · Claude · Opus", "Worker 2 · Grok 4.7",
  "Worker 3 · Codex Spark", "Worker 6 · Opencode · Qwen3.8", "Worker 5 · Muse Spark 1.3",
];

const tones = ["ok", "near", "capped", "stale", "error", "login", "unknown"];

const fixture = `
  <header class="atlas-titlebar">Meridian</header>
  <div class="atlas-crash-fallback" role="alert">Meridian crashed</div>
  <button class="atlas-theme-toggle"><span class="atlas-theme-toggle-name">Meridian theme</span>
    <span class="atlas-theme-toggle-label">Switch themes</span></button>
  <div class="atlas-rail" style="width:159px"><div class="mc-projects-section"><div class="mc-project-sublist">
    ${primaries.map((primary) => `
      <div class="mc-project-subrow"><span class="mc-project-subdot live"></span><span class="mc-project-subdot dead" id="subdot-dead"></span>
        <div class="mc-project-sublabel"><span class="mc-project-subprimary">${primary}</span>
          <span class="mc-project-subsecondary">idle</span></div></div>`).join("")}
  </div></div></div>
  <main class="surface-container">
    <div class="mc-root"><div class="dv-shell"><div data-stage-hidden><div class="mc-stage"></div>
      <span class="mc-project-dot working" id="hidden-dot"></span></div></div>
      <div class="dockview-theme-light" id="dock-light"><div id="dock-surface" style="background:var(--dv-group-view-background-color);width:20px;height:20px"></div></div>
      <div class="mc-local-mode-banner" id="local-banner">Local</div>
    </div>
    <section class="seat-changes"><div class="seat-changes-body">
      <div class="seat-changes-files" tabindex="0">Files</div>
      <div class="seat-changes-diff-code">Diff</div>
      <div class="seat-changes-diff-line is-added" id="diff-added">+new</div>
      <div class="seat-changes-diff-line is-removed" id="diff-removed">-old</div>
    </div></section>
    <section class="diagnostics">
      <div class="diagnostics-grid"><div class="diagnostics-section">Runtime</div><div class="diagnostics-section">Bridge</div></div>
      <div class="diagnostics-footer"><button>Refresh</button></div>
    </section>
    <section class="insights">
      <div class="insights-cards"><div class="insights-card">Work</div><div class="insights-card">Models</div></div>
      <div class="insights-table-scroll"><table style="width:1500px"><tr><td>Models</td></tr></table></div>
      <button>Refresh</button>
    </section>
  </main>
  <div class="account-settings-panel" style="height:220px; overflow:auto">
    <div style="height:900px">Accounts</div><footer class="account-settings-actions"><button>Save</button></footer>
    <div style="height:200px"></div>
  </div>
  <div class="account-settings-provider-grid"><div>Claude</div><div>Codex</div></div>
  <div class="settings-window" style="height:360px"><nav class="settings-nav"></nav><div class="settings-content">
    <header class="settings-content-header"><h2 class="settings-content-title">Accounts</h2></header>
    <div class="settings-section" id="settings-accounts">
      <div class="account-settings-global-warning"><label><input type="checkbox">Enable routing</label><strong>Routing is on</strong><span>Global setting</span></div>
      <div class="account-settings-provider-grid">
        <fieldset class="account-settings-provider"><legend>Codex</legend><p>Choose the primary account.</p><div class="account-settings-account-list">${["Personal", "Work1", "Personal 2", "Work", "Work 2", "Spare"].map((name) => `<div class="account-settings-account-row"><div class="account-settings-account-main"><input type="radio"><div><div class="account-settings-account-label">${name}</div><div class="account-settings-account-identity">Identity verified</div></div></div><div class="account-settings-state state-ready">Ready</div><div class="account-settings-times">Checked Dec 5</div></div>`).join("")}</div></fieldset>
        <fieldset class="account-settings-provider"><legend>Claude</legend><div class="account-settings-account-list"></div></fieldset>
      </div>
      <div class="account-settings-feedback"></div>
      <footer class="account-settings-actions"><button class="account-settings-save">Save for next Restart/Open</button></footer>
    </div>
  </div></div>
  <div id="paint-layer" style="position:fixed; inset:0; z-index:5"></div>
  <div class="mc-overflow-menu" style="left:20px; top:20px"><button class="mc-overflow-item">Action</button></div>
  <div class="mc-tab" style="display:flex; width:140px">
    <span id="tile-identity" style="white-space:nowrap">Worker 1 · Spark</span>
    <span class="mc-usage-chip mc-usage-chip--tile"><span class="mc-usage-chip-summary">A long quota reset indicator</span></span>
    <span class="mc-worker-badge">Ready</span>
  </div>
  <div class="mc-usage-strip">${tones.map((tone) => `<span class="mc-usage-chip mc-usage-chip--${tone}">${tone}</span>`).join("")}</div>
  <div class="mc-rail" id="behavior-rail" style="height:220px">
    <section class="mc-projects-section">
      <div class="mc-projects-header">Projects</div>
      <div class="mc-projects-list"><div class="mc-project-row" id="project-row"><span class="mc-project-count">2</span>Atlas</div></div>
    </section>
    <div class="mc-apps-group"><div class="mc-apps-buttons">
      <button class="mc-app-button">Antigravity</button><button class="mc-app-button">Claude</button>
      <button class="mc-app-button">Codex</button><button class="mc-app-button">Cursor</button><button class="mc-app-button">Grok</button>
    </div></div>
    <button class="mc-new mc-add-worker">+ Add worker</button>
    <button class="mc-tidy">Arrange grid</button>
    <div class="mc-fleet-prefs-eyebrow">Order</div>
    <div class="mc-fleet-prefs-row" id="fleet-row"><span class="mc-fleet-grip">grip</span><span class="mc-fleet-name">Claude</span></div>
    <div class="mc-fleet-prefs-row dragging" id="fleet-dragging"><span class="mc-fleet-name">Codex</span></div>
    <div class="mc-fleet-prefs-row drop-before" id="fleet-drop"></div>
    <span class="mc-project-dot working" id="dot-working"></span>
    <span class="mc-project-dot attention" id="dot-attention"></span>
    <span class="mc-project-dot idle" id="dot-idle"></span>
  </div>
  <div class="term-popout-root" id="popout">pop</div>
  <div class="mc-worker-roster-dialog" id="roster"><div style="height:2400px">rows</div>
    <footer class="mc-kill-modal-actions" id="roster-actions"><button class="mc-kill-modal-danger">Remove</button></footer></div>
  <img class="mc-worker-setup-mark" alt="">
  <div class="mc-kill-modal-overlay" id="modal-overlay" style="inset:auto;left:480px;top:120px;width:240px;height:220px">
    <div data-overflow-menu-layer>
      <div class="mc-overflow-menu" id="menu-in-layer" style="left:500px;top:150px"><button class="mc-overflow-item">Retire</button></div>
    </div>
  </div>
  <div class="mc-overflow-menu" id="menu-under" style="left:500px;top:150px"><button class="mc-overflow-item">Hidden</button></div>
  <div class="mc-overflow-menu mc-tab-close-list" id="menu-tab-close" style="left:760px;top:40px"><button class="mc-overflow-item">Close</button></div>
  <span id="probe-panel" style="background:var(--panel)"></span>
  <span id="probe-panel-subtle" style="background:var(--panel-subtle)"></span>
  <span id="probe-err" style="color:var(--err)"></span>
  <span id="probe-surface" style="background:var(--dt-surface-0)"></span>
  <span id="probe-warn-soft" style="background:var(--warn-soft)"></span>
  <span id="probe-warn-text" style="color:var(--warn-text)"></span>
  <div id="terminal" class="mc-terminal-tile" style="position:relative; width:180px; height:70px">
    <div class="mc-worker-frame mc-worker-frame--working"></div>
    <div class="mc-tile-dead">Exited</div>
  </div>
`;

// This function is serialized into the fixture, so keep its dependencies
// inside the function. All measurements come from the browser's DOM and CSSOM.
function measure() {
  const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const style = (selector: string, pseudo?: string) => getComputedStyle(get(selector), pseudo);
  const box = (selector: string) => get(selector).getBoundingClientRect();
  const stacked = (selector: string) => {
    const [first, second] = get(selector).children;
    return second.getBoundingClientRect().top >= first.getBoundingClientRect().bottom;
  };
  const focus = (selector: string) => {
    get(selector).focus();
    const { outlineStyle, outlineWidth } = style(selector);
    return [outlineStyle, outlineWidth];
  };
  const panel = get(".account-settings-panel");
  const save = ".account-settings-actions";
  const firstSave = box(save).bottom - box(".account-settings-panel").top;
  panel.scrollTop = 300;
  const scrolledSave = box(save).bottom - box(".account-settings-panel").top;
  const table = get(".insights-table-scroll");
  table.scrollLeft = 140;
  const rail = Array.from(document.querySelectorAll(".mc-project-subprimary")).map((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const row = element.closest(".mc-project-subrow")!.getBoundingClientRect();
    return { text: element.textContent, lines: range.getClientRects().length, fits: text.right <= row.right + 0.5 };
  });
  const terminal = get("#terminal");
  const beforeFrame = box("#terminal").toJSON();
  const frame = terminal.querySelector<HTMLElement>(".mc-worker-frame")!;
  const frameStyle = getComputedStyle(frame);
  const { boxShadow, pointerEvents, zIndex } = frameStyle;
  const sweep = getComputedStyle(frame, "::before");
  const { animationName, animationDuration, display } = sweep;
  frame.remove();
  const sameTerminalSize = beforeFrame.width === box("#terminal").width &&
    beforeFrame.height === box("#terminal").height;
  const night = {
    railAnimation: style(".atlas-rail", "::after").animationDuration,
    surfaceAnimation: style(".surface-container", "::after").animationDuration,
    railAnimationName: style(".atlas-rail", "::after").animationName,
    surfaceAnimationName: style(".surface-container", "::after").animationName,
    railPointer: style(".atlas-rail", "::after").pointerEvents,
    surfacePointer: style(".surface-container", "::after").pointerEvents,
    railSpine: style(".atlas-rail", "::before").backgroundImage,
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
    ".atlas-titlebar", ".atlas-rail", ".surface-container", ".mc-root", ".dv-shell",
  ].map((selector) => {
    const { width, height } = box(selector);
    const { display, position, overflow, pointerEvents, zIndex, backgroundColor, backgroundImage, color } = style(selector);
    return { geometry: [width, height, display, position, overflow, pointerEvents, zIndex],
      paint: [backgroundColor, backgroundImage, color] };
  });
  const paintOf = () => ({
    insights: style(".insights-card").backgroundColor,
    diagnostics: style(".diagnostics").backgroundColor,
    changes: style(".seat-changes").backgroundColor,
    settings: style(".account-settings-panel").backgroundColor,
    added: style("#diff-added").backgroundColor,
    removed: style("#diff-removed").backgroundColor,
    dock: style("#dock-surface").backgroundColor,
    popout: style("#popout").backgroundColor,
    banner: style("#local-banner").backgroundColor,
    bannerText: style("#local-banner").color,
    danger: style(".mc-kill-modal-danger").color,
    probePanel: style("#probe-panel").backgroundColor,
    probeSubtle: style("#probe-panel-subtle").backgroundColor,
    probeErr: style("#probe-err").color,
    probeSurface: style("#probe-surface").backgroundColor,
    probeWarnSoft: style("#probe-warn-soft").backgroundColor,
    probeWarnText: style("#probe-warn-text").color,
  });
  const dark = surfaceSnapshot();
  const crashDark = style(".atlas-crash-fallback").backgroundColor;
  const paintDark = paintOf();
  document.documentElement.dataset.theme = "celestial";
  const light = surfaceSnapshot();
  const crashLight = style(".atlas-crash-fallback").backgroundColor;
  const paintLight = paintOf();
  document.documentElement.dataset.theme = "dusk";
  const dusk = surfaceSnapshot();
  const paintDusk = paintOf();
  const duskRow = getComputedStyle(get("#project-row"));
  const duskTheme = {
    rowLeftBorder: duskRow.borderLeftWidth,
    rowRadius: duskRow.borderTopLeftRadius,
    toggleBorder: style(".atlas-theme-toggle").borderTopColor,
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
  const projectRow = get("#project-row");
  const projectBox = projectRow.getBoundingClientRect();
  const appsBox = get("#behavior-rail .mc-apps-buttons").getBoundingClientRect();
  const dialog = get("#roster");
  const footer = get("#roster-actions");
  const footerInView = () => {
    const actions = footer.getBoundingClientRect();
    const host = dialog.getBoundingClientRect();
    return actions.top >= host.top - 1 && actions.bottom <= host.bottom + 1;
  };
  const footerBefore = footerInView();
  dialog.scrollTop = dialog.scrollHeight / 2;
  const footerMid = footerInView();
  const layerMenu = get("#menu-in-layer");
  const layerBox = layerMenu.getBoundingClientRect();
  const layerHit = document.elementFromPoint(layerBox.left + 12, layerBox.top + 12);
  const appButtons = [...document.querySelectorAll<HTMLElement>("#behavior-rail .mc-app-button")];
  const accountList = get("#settings-accounts .account-settings-provider-grid");
  accountList.scrollTop = accountList.scrollHeight;
  const accountBar = get("#settings-accounts .account-settings-actions").getBoundingClientRect();
  const accountListBox = accountList.getBoundingClientRect();
  const accountRows = accountList.querySelectorAll(".account-settings-account-row");
  const lastAccountRow = accountRows[accountRows.length - 1]!.getBoundingClientRect();
  const accountSection = get("#settings-accounts").getBoundingClientRect();
  const accountSaves = [box("#settings-accounts .account-settings-save"), box(".account-settings-panel .account-settings-actions button")];
  const bodyStyle = getComputedStyle(document.body);
  const dropMark = getComputedStyle(get("#fleet-drop"), "::before");
  const railBox = get("#behavior-rail").getBoundingClientRect();
  return {
    narrow: matchMedia("(max-width: 640px)").matches,
    reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
    rail,
    changesStack: stacked(".seat-changes-body"),
    diagnosticsStack: stacked(".diagnostics-grid"),
    insightsStack: stacked(".insights-cards"),
    tableScroll: table.scrollLeft,
    focus: [focus(".seat-changes-files"), focus(".diagnostics-footer button"), focus(".insights button")],
    providersStack: stacked(".account-settings-provider-grid"),
    save: { firstSave, scrolledSave, panelHeight: panel.clientHeight },
    menu: {
      fixed: style(".mc-overflow-menu").position === "fixed",
      takesPointer: document.elementFromPoint(24, 24)?.closest(".mc-overflow-menu") === get(".mc-overflow-menu"),
    },
    tile: {
      shrink: style(".mc-usage-chip--tile").flexShrink,
      summaryClips: style(".mc-usage-chip-summary").textOverflow,
      identityFits: get("#tile-identity").scrollWidth <= get("#tile-identity").clientWidth,
    },
    worker: {
      boxShadow, pointerEvents, zIndex: Number(zIndex), animationName, animationDuration, display, sameTerminalSize,
      badgePosition: style(".mc-worker-badge").position,
      deadLayer: Number(style(".mc-tile-dead").zIndex),
      terminalAnimation: style("#terminal").animationName,
    },
    night,
    usageAnimation: style(".mc-usage-strip").animationName,
    surfaces: { dark, light, dusk },
    duskTheme,
    theme: {
      height: box(".atlas-theme-toggle").height,
      nameVisible: box(".atlas-theme-toggle-name").width > 0,
      focus: focus(".atlas-theme-toggle"),
      accessibleDetailClipped: style(".atlas-theme-toggle-label").clip !== "auto",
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
      barBelowList: accountBar.top >= accountListBox.bottom - 1,
      barInWindow: accountBar.bottom <= accountSection.bottom + 1,
      lastRowAboveBar: lastAccountRow.bottom <= accountBar.top + 1,
      textSmallerThanDialog: Number.parseFloat(style("#settings-accounts .account-settings-account-label").fontSize)
        < Number.parseFloat(getComputedStyle(document.body).fontSize),
      saveSmallerThanDialog: accountSaves[0]!.height < accountSaves[1]!.height,
      groupBorder: style("#settings-accounts .account-settings-provider").borderTopStyle,
      rowBorder: style("#settings-accounts .account-settings-account-row").borderTopStyle,
    },
    actions: {
      addMinHeight: style(".mc-add-worker").minHeight,
      addWidth: box(".mc-add-worker").width,
      railWidth: railBox.width,
      quietMatch: style(".mc-new").backgroundColor === style(".mc-tidy").backgroundColor,
      addFocus: focus(".mc-add-worker"),
    },
    type: {
      body: bodyStyle.fontSize,
      lineRatio: Number.parseFloat(bodyStyle.lineHeight) / Number.parseFloat(bodyStyle.fontSize),
      eyebrow: style(".mc-fleet-prefs-eyebrow").fontSize,
      name: style(".mc-fleet-name").fontSize,
      header: style(".mc-projects-header").fontSize,
      row: style("#project-row").fontSize,
      count: style(".mc-project-count").fontSize,
    },
    fleet: {
      minHeight: style("#fleet-row").minHeight,
      columns: style("#fleet-row").gridTemplateColumns,
      gripWidth: box(".mc-fleet-grip").width,
      draggingCursor: style("#fleet-dragging").cursor,
      draggingOpacity: style("#fleet-dragging").opacity,
      draggingTransform: style("#fleet-dragging").transform,
      rowTransition: style("#fleet-row").transitionProperty,
      dropHeight: dropMark.height,
      dropColor: dropMark.backgroundColor,
    },
    roster: {
      overflowY: style("#roster").overflowY,
      scrolls: dialog.scrollHeight > dialog.clientHeight,
      footerVisibleBeforeScroll: footerBefore,
      footerVisibleWhileScrolling: footerMid,
    },
    setupAnimation: style(".mc-worker-setup-mark").animationName,
    menuLayer: {
      menuZ: Number(style(".mc-overflow-menu").zIndex),
      overlayZ: Number(style("#modal-overlay").zIndex),
      hitsLayer: Boolean(layerHit && layerMenu.contains(layerHit)),
      layerMax: style("#menu-in-layer").maxWidth,
      railMax: style("#menu-under").maxWidth,
      tabCloseZ: Number(style("#menu-tab-close").zIndex),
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
      ${links}<style>
        @keyframes fixture-pulse { to { opacity: .8 } }
        :where(.mc-usage-strip) { animation: fixture-pulse 1s infinite }
      </style><body>${fixture}<pre id="measurements"></pre><script>
      addEventListener("load", () => {
        document.getElementById("measurements").textContent =
          JSON.stringify((${measure.toString()})());
      });
      </script></body></html>`, "utf8");
    const dom = execFileSync(browser, [
      "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${join(dir, "profile")}`,
      `--window-size=${width},${height}`,
      ...(reduced ? ["--force-prefers-reduced-motion"] : []),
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

  it("fits all six worker primaries on one line in the 159px rail at both desktop sizes", () => {
    for (const output of [wide, desktop]) {
      expect(output.rail.map((row) => row.text)).toEqual(primaries);
      for (const row of output.rail) expect(row, row.text ?? "").toMatchObject({ lines: 1, fits: true });
    }
  });

  it("stacks changes and diagnostics at narrow widths while keeping keyboard focus visible", () => {
    expect(wide).toMatchObject({ narrow: false, changesStack: false, diagnosticsStack: false });
    expect(narrow).toMatchObject({ narrow: true, changesStack: true, diagnosticsStack: true });
    expect(narrow.focus).toEqual(Array.from({ length: 3 }, () => ["solid", "2px"]));
  });

  it("stacks Insights cards and lets the wide table actually scroll", () => {
    expect(wide.insightsStack).toBe(false);
    expect(narrow.insightsStack).toBe(true);
    expect(narrow.tableScroll).toBe(140);
  });

  it("keeps Save visible while settings scroll and stacks providers on a narrow screen", () => {
    expect(wide.save.firstSave).toBeLessThanOrEqual(wide.save.panelHeight + 1);
    expect(wide.save.scrolledSave).toBeCloseTo(wide.save.firstSave, 0);
    expect(narrow.providersStack).toBe(true);
  });

  it("keeps the floating menu above competing rail chrome and able to receive a pointer", () => {
    expect(wide.menu).toEqual({ fixed: true, takesPointer: true });
  });

  it("lets the quota indicator shrink and clip while the tile identity fits", () => {
    expect(wide.tile).toEqual({ shrink: "1", summaryClips: "ellipsis", identityFits: true });
    expect(wide.usageAnimation).toBe("fixture-pulse");
    expect(narrow.usageAnimation).toBe("none");
  });

  it("keeps the worker frame inside the terminal, below the exit layer, with a static reduced-motion edge", () => {
    expect(wide.reduced).toBe(false);
    expect(narrow.reduced).toBe(true);
    expect(wide.worker).toMatchObject({
      animationName: "mc-worker-edge-sweep", animationDuration: "3s", pointerEvents: "none",
      sameTerminalSize: true, badgePosition: "static", terminalAnimation: "none",
    });
    expect(wide.worker.zIndex).toBeLessThan(wide.worker.deadLayer);
    expect(narrow.worker).toMatchObject({ animationName: "none", display: "none" });
    expect(narrow.worker.boxShadow).toBe(wide.worker.boxShadow);
    expect(wide.worker.boxShadow).toContain("0px 0px 0px 3px");
  });

  it("keeps the Night Circuit rail and surface animations out of pointer input and respects reduced motion", () => {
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

  it("paints insights, diagnostics, changes and settings from the active theme", () => {
    // Night Circuit paints an Insights card from the inset-plate token. Celestial
    // wears the glass shape, where a card is the translucent pane wash instead.
    expect(wide.paint.dark.insights).toBe(wide.paint.dark.probeSubtle);
    expect(wide.paint.light.insights).toBe("rgba(255, 253, 246, 0.55)");
    for (const paint of [wide.paint.dark, wide.paint.light]) {
      expect(paint.diagnostics).toBe(paint.probePanel);
      expect(paint.changes).toBe(paint.probePanel);
      expect(paint.settings).toBe(paint.probePanel);
      expect(paint.dock).toBe(paint.probeSurface);
      expect(paint.popout).toBe(paint.probeSurface);
      expect(paint.banner).toBe(paint.probeWarnSoft);
      expect(paint.bannerText).toBe(paint.probeWarnText);
      expect(paint.danger).toBe(paint.probeErr);
      expect(paint.dock).not.toBe("rgb(255, 255, 255)");
      expect(paint.added).not.toBe(paint.removed);
    }
    expect(wide.paint.dark.insights).not.toBe(wide.paint.light.insights);
    expect(wide.paint.dark.added).not.toBe(wide.paint.light.added);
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

  it("marks project dots by shape, pulses only the working dot, and pauses that pulse while hidden", () => {
    expect(new Set([wide.dots.working.content, wide.dots.attention.content, wide.dots.idle.content]).size).toBe(3);
    expect(wide.dots.working.content).not.toBe("none");
    expect(wide.dots.working.animationName).toContain("mc-project-dot-working-pulse");
    expect(wide.dots.working.playState).toBe("running");
    expect(wide.dots.attention.animationName).toBe("none");
    expect(wide.dots.idle.animationName).toBe("none");
    expect(wide.dots.hidden.animationName).toContain("mc-project-dot-working-pulse");
    expect(wide.dots.hidden.playState).toBe("paused");
    expect(narrow.dots.working.animationName).toBe("none");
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

  it("fits Accounts to the settings window: lists scroll above a save bar that covers nothing, no box in a box", () => {
    for (const layout of [wide, narrow]) {
      expect(layout.settingsAccounts).toMatchObject({
        listScrolls: true, barBelowList: true, barInWindow: true, lastRowAboveBar: true,
        textSmallerThanDialog: true, saveSmallerThanDialog: true, groupBorder: "none", rowBorder: "solid",
      });
    }
  });

  it("lays the rail controls out at the readable sizes: the Apps as small text under a hairline, Add worker unclipped", () => {
    expect(wide.apps).toMatchObject({ hairline: ["solid", "1px"], fontSize: "11px" });
    expect(wide.apps.focus).toEqual(["solid", "2px"]);
    expect(wide.actions.addMinHeight).toBe("34px");
    expect(wide.actions.addWidth).toBeGreaterThan(wide.actions.railWidth - 24);
    expect(wide.actions.quietMatch).toBe(true);
    expect(wide.actions.addFocus).toEqual(["solid", "2px"]);
    expect(wide.type.body).toBe("16.5px");
    expect(wide.type.lineRatio).toBeCloseTo(1.45, 2);
    expect(wide.type).toMatchObject({
      eyebrow: "10px", name: "13px", header: "12px", row: "13.5px", count: "11.5px",
    });
    expect(wide.fleet.minHeight).toBe("30px");
    expect(wide.fleet.columns.split(" ").filter(Boolean).slice(1)).toEqual(["16px", "30px"]);
    expect(wide.fleet.gripWidth).toBe(16);
    expect(wide.fleet.draggingCursor).toBe("grabbing");
    expect(Number(wide.fleet.draggingOpacity)).toBeLessThan(1);
    expect(wide.fleet.draggingTransform).not.toBe("none");
    expect(narrow.fleet.draggingTransform).toBe("none");
    expect(wide.fleet.rowTransition).not.toBe("none");
    expect(narrow.fleet.rowTransition).toBe("none");
    expect(wide.fleet.dropHeight).toBe("2px");
    expect(wide.fleet.dropColor).not.toBe("rgba(0, 0, 0, 0)");
  });

  it("keeps roster actions in view, spins the setup mark, and clicks a menu portaled into a modal", () => {
    expect(wide.roster).toMatchObject({
      overflowY: "auto", scrolls: true, footerVisibleBeforeScroll: true, footerVisibleWhileScrolling: true,
    });
    expect(wide.setupAnimation).toContain("mc-worker-setup-spin");
    expect(narrow.setupAnimation).toBe("none");
    expect(wide.menuLayer.menuZ).toBeLessThan(wide.menuLayer.overlayZ);
    expect(wide.menuLayer.overlayZ).toBe(10000);
    expect(wide.menuLayer.hitsLayer).toBe(true);
    expect(wide.menuLayer.layerMax).toBe("320px");
    expect(wide.menuLayer.railMax).toBe("208px");
    expect(wide.menuLayer.tabCloseZ).toBeGreaterThan(wide.menuLayer.overlayZ);
  });
});


// ── S0-Y: missionControl.css split by area, cascade unchanged ────────────────
// missionControl.css is now an index that @imports rail, stage, tiles,
// projects, dialogs, usage, terminal-search and attention, in the single
// file's original order. These are the computed styles the single file gave
// (recorded before the split, Chromium 1280x720) for elements styled by every
// part of it; the split files must give exactly the same.
const cascadeFixture = `
  <div class="mc-root" style="height:420px">
    <div class="mc-rail">
      <button class="mc-new mc-add-worker" id="c-add">+ Add worker</button>
      <div class="mc-projects-section"><div class="mc-project-row active" id="c-project">Atlas
        <span class="mc-project-dot working" id="c-dot"></span></div></div>
      <div class="mc-attention-wrap" id="c-attention"><span class="mc-attention-notice">2 need you</span></div>
    </div>
    <div class="mc-stage" id="c-stage">
      <div class="mc-tile-dead" id="c-dead"><button>Restart</button></div>
      <div class="mc-tab" id="c-tab"><span class="mc-tab-title">w2</span></div>
      <div class="mc-search-bar" id="c-search"><input class="mc-search-input"></div>
    </div>
  </div>
  <div class="mc-worker-roster-dialog" id="c-roster"><div class="mc-worker-row">row</div></div>
  <div class="mc-usage-strip"><span class="mc-usage-chip mc-usage-chip--capped" id="c-chip">capped</span></div>
`;

const CASCADE_ELEMENTS = ["c-add", "c-project", "c-dot", "c-attention", "c-stage", "c-dead", "c-tab", "c-search", "c-roster", "c-chip"];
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
  "c-attention": {
    "display": "block",
    "position": "static",
    "box-sizing": "content-box",
    "color": "rgb(216, 245, 247)",
    "background-color": "rgba(0, 0, 0, 0)",
    "font-size": "16.5px",
    "font-weight": "400",
    "line-height": "23.925px",
    "padding-top": "6px",
    "padding-left": "8px",
    "margin-top": "0px",
    "border-top-width": "0px",
    "border-top-style": "none",
    "border-top-left-radius": "0px",
    "width": "212px",
    "height": "23.9219px",
    "gap": "normal",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "visible",
    "animation-name": "none",
    "cursor": "auto"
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
  "c-roster": {
    "display": "block",
    "position": "static",
    "box-sizing": "border-box",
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
    "width": "660px",
    "height": "33.3906px",
    "gap": "normal",
    "z-index": "auto",
    "opacity": "1",
    "overflow-y": "auto",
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
