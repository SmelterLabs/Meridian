import { describe, expect, it } from "vitest";
import { commandsIn, type Packages } from "./check-commands.js";

const names: Record<string, string> = { "": "root", "apps/ui": "@x/ui", "apps/api": "@x/api" };
const packages: Packages = { dirs: new Set(Object.keys(names)), name: (dir) => names[dir] };
/** What a text runs, as `folders: names`; `*` is "cannot be told". */
const runs = (source: string, program = false, cwd: string | null = "") =>
  commandsIn(source, program, cwd, packages).runs.map((run) => `${run.dirs ? run.dirs.join(",") || "top" : "*"}: ${run.names ? run.names.join(",") : "*"}`);
const INSTALL = expect.stringMatching(/^\*: preinstall,install,postinstall,/);

describe("the package scripts a command line runs", () => {
  it.each([
    ["pnpm gate", ["top: gate"]],
    ["pnpm gate --quick && yarn lint; bun run build", ["top: gate", "top: lint", "top: build"]],
    ["npm run build -- --watch", ["top: build"]],
    ["npm run-script build", ["top: build"]],
    ["npm t", ["top: test"]],
    ["npm test", ["top: test"]],
    ["npm restart", ["top: restart,stop,start"]],
    ["corepack pnpm@9 run gate", ["top: gate"]],
    ["./node_modules/.bin/pnpm gate", ["top: gate"]],
    ["pnpm.cmd gate", ["top: gate"]],
    ['sh -c "pnpm gate"', ["top: gate"]],
    ["exec pnpm --silent run gate", ["top: gate"]],
    ["node --run lint", ["top: lint"]],
    ["run-s lint build", ["top: lint,build"]],
    ['concurrently "npm:lint" "pnpm build"', ["top: lint", "top: build"]],
    ["pnpm --filter @x/ui test", ["apps/ui: test"]],
    ["pnpm --filter=./apps/ui --filter @x/api test", ["apps/ui,apps/api: test"]],
    ["pnpm -C apps/ui/src test", ["apps/ui: test"]],
    ["npm --prefix apps/api run lint", ["apps/api: lint"]],
    ["npm -w @x/ui run lint", ["apps/ui: lint"]],
    ["yarn workspace @x/api lint", ["apps/api: lint"]],
    ["pnpm -r test", ["*: test"]],
    ["npm run lint --workspaces", ["*: lint"]],
    ["npm test -w @x/ui -- --watch --workspaces", ["apps/ui: test"]],
    ["pnpm --reporter=silent --loglevel error gate", ["top: gate"]],
    ["npm --workspaces run lint", ["*: lint"]],
    ["cd apps/ui && npm test", ["*: test"]],
    ['pnpm --dir "$root" lint', ["*: lint"]],
    ["pnpm --filter '@x/*' test", ["*: test"]],
    ["pnpm --filter @x/gone test", ["*: test"]],
    // Nothing a package script is run by.
    ["command -v pnpm >/dev/null || exit 0", []],
    ["if ! which yarn; then exit 0; fi", []],
    ["pnpm --version", []],
    ["npm run", []],
    ["cat pnpm-lock.yaml node_modules/pnpm/README $npm_config_x .npmrc", []],
    ["if [ -f yarn.lock ]; then echo ok; fi", []],
    ["cat yarn.lock bun.lockb turbo.json nx.json", []],
    ["npx eslint .", []],
    ["vitest --run", []],
  ])("%s", (line, expected) => expect(runs(line)).toEqual(expected));

  it.each([
    ["pnpm run $NAME", ["top: *"]],
    ['pnpm "$@"', ["top: *"]],
    ["npm run build:*", ["top: *"]],
    ["pnpm run /^lint/", ["top: *"]],
    ["npm run build:{a,b}", ["top: *"]],
    ["run-p 'lint:*'", ["top: *"]],
    ['concurrently "npm:watch-*"', ["top: *"]],
    ["pnpm --future-option gate", ["top: *"]],
    ["pnpm", ["top: *"]],
    ["PM=pnpm; $PM gate", ["top: *"]],
    ['PM="npm"\n"$PM" run gate', ["top: *"]],
    ["for pm in pnpm npm; do $pm test; done", ["top: *", "top: *"]],
    ["pnpm --silent", ["top: *"]],
    ["node --run $NAME", ["top: *"]],
    ["steps: [pnpm, lint]", ["top: *"]],
    ["turbo run build", ["*: *"]],
    ["npx nx affected -t lint", ["*: *"]],
    ["yarn workspaces foreach run lint", ["*: *"]],
    ["pnpm --filter @x/ui run $NAME", ["apps/ui: *"]],
  ])("cannot tell what %s runs", (line, expected) => expect(runs(line)).toEqual(expected));

  it("counts the scripts an install runs by itself", () => {
    expect(runs('pnpm --dir "$root" install --frozen-lockfile')).toEqual(["*: install", INSTALL]);
    expect(runs("npm ci")).toEqual([INSTALL]);
    expect(runs("yarn")).toEqual(["top: *", INSTALL]);
    // Package names passed to an install are not separate invocations, while anything after a separator still is.
    expect(runs("RUN npm i -g pnpm@11 \\")).toEqual([INSTALL]);
    expect(runs("npm i -g foo && pnpm $BAR")).toEqual([INSTALL, "top: *"]);
    expect(runs("npm i -g foo; pnpm $BAR")).toEqual([INSTALL, "top: *"]);
    expect(runs("npm i -g $(pnpm $BAR)")).toEqual([INSTALL, "top: *"]);
    expect(runs("npm i -g `pnpm $BAR`")).toEqual([INSTALL, "top: *"]);
    expect(runs('concurrently "npm i -g foo" "pnpm $BAR"')).toEqual([INSTALL, "top: *"]);
    expect(runs('concurrently "npm i -g pnpm@11" "pnpm $BAR"')).toEqual([INSTALL, "top: *"]);
    expect(runs("if ($ci) { npm ci } else { pnpm lint }")).toEqual([INSTALL, "top: lint"]);
    expect(runs("if ($ci) { npm ci } else { pnpm $X }")).toEqual([INSTALL, "top: *"]);
    expect(runs("pre-commit: { commands: { deps: { run: npm ci }, lint: { run: pnpm lint } } }")).toEqual([INSTALL, "top: lint"]);
    expect(runs("pnpm exec npm run $BAR")).toEqual(["top: exec", "top: *"]);
    expect(runs("pnpm run `cat name`")).toEqual(["top: *"]);
    expect(runs("pnpm run build`echo x`")).toEqual(["top: *"]);
    expect(runs("pnpm run $(cat name)")).toEqual(["top: *"]);
    // Commands already inside backticks end at the closing backtick instead of turning dynamic.
    expect(runs("out=`npm ci`")).toEqual([INSTALL]);
    expect(runs("out=`npm test --workspaces`")).toEqual(["*: test"]);
    expect(runs("v=`pnpm gate`")).toEqual(["top: gate"]);
    expect(runs("echo 'Run `pnpm gate`'")).toEqual(["top: gate"]);
    expect(runs("v=`pnpm --version`")).toEqual([]);
    expect(runs("v=`pnpm run \\`cat name\\``")).toEqual(["top: *"]);
  });

  it("reads the folder a package script runs in", () => {
    expect(runs("npm run lint", false, "apps/ui")).toEqual(["apps/ui: lint"]);
    expect(runs("pnpm -C ../api lint", false, "apps/ui")).toEqual(["apps/api: lint"]);
    expect(runs("npm run lint", false, null)).toEqual(["*: lint"]);
  });

  it("reads a folder that picks packages from where the command runs, not from the top", () => {
    expect(runs("pnpm --filter ./ui test", false, "apps")).toEqual(["apps/ui: test"]);
    expect(runs("pnpm --filter ./apps test")).toEqual(["apps/ui,apps/api: test"]);
    expect(runs("pnpm --filter ../api test", false, "apps/ui")).toEqual(["apps/api: test"]);
    // From a package's own folder, `./apps/ui` is not the top's `apps/ui`.
    expect(runs("pnpm --filter ./apps/ui test", false, "apps/api")).toEqual(["*: test"]);
    expect(runs("npm --workspace apps/ui run test", false, "apps/api")).toEqual(["*: test"]);
    expect(runs("pnpm --filter ./apps/ui test", false, null)).toEqual(["*: test"]);
    expect(runs("cd apps && pnpm --filter ./ui test")).toEqual(["*: test"]);
    expect(runs("pnpm --filter ../elsewhere test")).toEqual(["*: test"]);
  });
});

describe("the package scripts a program runs", () => {
  it.each([
    ["spawn('pnpm', ['gate', '--quick'])", ["top: gate"]],
    ['subprocess.run(["pnpm", "run", "gate"], check=True)', ["top: gate"]],
    ["spawnSync('cmd', ['/c', 'pnpm', 'gate'])", ["top: gate"]],
    ["const step = { name: 'ui', command: 'pnpm', args: ['--filter', '@x/ui', 'test'] };", ["apps/ui: test"]],
    ["const step = {\n  command: 'pnpm',\n  name: 'ui',\n  args: ['gate'],\n};", ["top: gate"]],
    ["execSync('pnpm gate')", ["top: gate"]],
    ["await $`pnpm gate`", ["top: gate"]],
    ["if (step.command === 'pnpm') return;", []],
    ["execFileSync('where.exe', ['pnpm'], {})", []],
    ["const yarn = 1; const nx = yarn + 2;", []],
    ["join(home, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')", ["top: bin"]],
    ["'RUN npm i -g pnpm@11 \\\\'", [INSTALL]],
    ["spawn('npm', ['i', '-g', 'pnpm@11', '--force'])", [INSTALL]],
    ["execSync('npm ci --silent\\n pnpm lint')", [INSTALL, "top: lint"]],
    ["spawn('npm', ['ci', '&&', 'pnpm', 'lint'], { shell: true })", [INSTALL, "top: lint"]],
    ["spawn('npm', ['i', 'foo && pnpm lint'], { shell: true })", [INSTALL, "top: lint"]],
    ["execSync('out=`npm ci`')", [INSTALL]],
    ["execSync('v=`pnpm gate`')", ["top: gate"]],
    ["console.log(`Run \\`pnpm gate\\``)", ["top: gate"]],
  ])("%s", (line, expected) => expect(runs(line, true)).toEqual(expected));

  it.each([
    ["spawn('pnpm', args)"],
    ["const pm = 'pnpm';\nspawn(pm, ['run', 'gate']);"],
    ["cmd = 'pnpm';"],
    ["spawn('pnpm')"],
    ["return { command: 'pnpm' };"],
    ["spawn('pnpm', ['run', name])"],
    ["spawn('pnpm', ['run', ...names])"],
    ["spawn('pnpm', ['run'].concat(names))"],
    ["const step = { command: 'pnpm', args };"],
    ["const step = { command: 'pnpm', options: { a: 1 }, args: ['gate'] };"],
    ["execSync(`pnpm run ${name}`)"],
    ["execSync('pnpm run ' + name)"],
    ["execSync('pnpm `echo evil`')"],
    ["execSync('pnpm run `cat name`')"],
    ["execSync(`pnpm run \\`cat name\\``)"],
    ["execSync('npm ci --silent\\n pnpm $X')"],
    ["execSync('npm i -g foo && pnpm $BAR')"],
    ["execSync('npm i -g `pnpm $BAR`')"],
    ["execSync(`npm i -g ${pnpm}`)"],
    ["/* npm i -g foo */ const pm = 'pnpm';"],
    ["spawn('npm', ['i', getPkg('pnpm')])"],
    ["spawn('npm', ['i', 'foo && pnpm $BAR'], { shell: true })"],
    ["spawn('npm', ['ci', '&&', 'pnpm', '$BAR'], { shell: true })"],
    ["const step = { command: 'npm', onDone: 'pnpm $BAR', args: ['i'] };"],
    ["spawn('pnpm', ['exec', 'npm', 'run', name])"],
    ['os.system(f"pnpm run {name}")'],
    ['os.system("pnpm run %s" % name)'],
    ["spawn(win ? 'pnpm.cmd' : 'pnpm', ['gate'])"],
  ])("cannot tell what %s runs", (line) => expect(runs(line, true)).toContain("top: *"));
});

describe("lint-staged and husky", () => {
  it("are noticed, with a settings file named on the command line", () => {
    const read = commandsIn("npx lint-staged --config tools/staged.json\nnpx husky-run pre-commit", false, "", packages);
    expect(read).toMatchObject({ lintStaged: "lint-staged --config tools/staged.json", husky: "husky-run pre-commit", configs: ["tools/staged.json"], runs: [] });
  });
});
