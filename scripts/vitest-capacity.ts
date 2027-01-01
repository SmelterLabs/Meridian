import { acquireCapacity, readTestComputer, runSuite } from '../shared/test-capacity.mjs';

// Options that still mean "the whole suite" and write nothing into the copy. Anything else (a test
// file, a test name, a snapshot update, a report file) keeps the run on this computer.
const PASSED_ON = new Set(['--shard', '--reporter', '--bail', '--retry', '--silent', '--no-color']);
const DROPPED = new Set(['--maxWorkers', '--minWorkers']);
const FLAGS = new Set(['--silent', '--no-color']);
/** Options that take no value, so that what follows one is a file or folder of its own. */
const BARE = new Set(['--silent', '--no-color', '--run', '-u', '--update', '--coverage', '--passWithNoTests', '--globals']);
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** Whether `args`, Vitest's own arguments, name one test file and nothing else to run. */
export function namesOneFile(args: readonly string[]): boolean {
  const named = args.filter((arg, i) => {
    const before = args[i - 1] ?? '';
    const isValue = before.startsWith('-') && !before.includes('=') && !BARE.has(before);
    return !arg.startsWith('-') && !isValue && !(i === 0 && arg === 'run');
  });
  return named.length === 1 && TEST_FILE.test(named[0]!);
}

interface TestFile { project: { name: string } }

/**
 * The `sequence` setting for a divided run (`--shard`) that stays here: it is divided as one that is sent away
 * is. The files that run on any system go by Vitest's own rule, and the Windows files all with the first part.
 * Parts of one run can then be made in different places, as the test computer comes and goes, and every file
 * still runs once. Nothing is set for any other run. `Base` is Vitest's `BaseSequencer`, which only the
 * packages can import.
 */
export function dividedLikeElsewhere<Ctx, File extends TestFile, Rest extends object>(
  Base: new (ctx: Ctx) => Rest & { shard(files: File[]): Promise<File[]> }, args: readonly string[] = process.argv,
) {
  const shard = args.findIndex(arg => arg.split('=')[0] === '--shard');
  if (shard < 0 || args.some(arg => arg.startsWith('--sequence'))) return {};
  const first = (args[shard]!.split('=')[1] ?? args[shard + 1] ?? '').startsWith('1/');
  return {
    sequencer: class {
      constructor(ctx: Ctx) {
        const base = new Base(ctx);
        const byRule = base.shard.bind(base);
        base.shard = async files => {
          const windows = files.filter(file => file.project.name === 'windows');
          const others = files.filter(file => file.project.name !== 'windows');
          if (!windows.length || !others.length) return byRule(files);
          return [...await byRule(others), ...(first ? windows : [])];
        };
        return base;
      }
    } as unknown as typeof Base,
  };
}

/**
 * How a `vitest run` of a whole suite is split between the test computer and this one, or null when it
 * stays here. `args` are Vitest's own arguments; `portable` are the package's projects that run on any system.
 */
export function planElsewhere(args: readonly string[], portable: readonly string[], platform: string = process.platform) {
  if (args[0] !== 'run' && args[0] !== '--run') return null;
  const passed: string[] = [];
  const named: string[] = [];
  let shard = '';
  for (let i = 1; i < args.length; i += 1) {
    const [name = '', inline] = args[i]!.split(/=(.*)/s);
    const value = inline ?? (FLAGS.has(name) ? undefined : args[++i]);
    if (name === '--project' && value) named.push(value);
    else if (PASSED_ON.has(name)) passed.push(value === undefined ? name : `${name}=${value}`);
    else if (!DROPPED.has(name)) return null;
    if (name === '--shard') shard = value ?? '';
  }
  if (named.some(name => name !== 'windows' && !portable.includes(name))) return null;
  const there = named.length ? portable.filter(name => named.includes(name)) : portable;
  if (!there.length) return null;
  // The Windows files are too few to share out, so the first part of a divided run takes them all.
  const windows = platform === 'win32' && (!named.length || named.includes('windows')) && (!shard || shard.startsWith('1/'));
  return {
    elsewhere: ['pnpm', 'exec', 'vitest', 'run', ...there.flatMap(name => ['--project', name]), ...passed],
    here: windows ? ['run', '--project', 'windows'] : null,
  };
}

// Send a whole suite to the test computer when one is set up, however the run was started. Returns only
// when the run belongs here: no test computer, one that cannot be reached, or a run that stays here.
async function runElsewhere(portable: readonly string[]) {
  if (process.env.MERIDIAN_TESTS_HERE === '1') return;
  // Vitest reads this configuration once per project; the question is asked once per run.
  process.env.MERIDIAN_TESTS_HERE = '1';
  const plan = planElsewhere(process.argv.slice(2), portable);
  if (!plan) return;
  try {
    if (!readTestComputer()) return;
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}; running here instead.`);
    return;
  }
  let fellBack = false;
  const code = await runSuite(plan.elsewhere, { elsewhere: true, onFallback: () => { fellBack = true; } });
  if (fellBack) return;
  process.exit(code || !plan.here ? code : await runSuite([process.execPath, process.argv[1]!, ...plan.here]));
}

// Admit a direct one-shot run before Vitest starts its pool. Do not hold a
// slot for an idle watch session, for one named test file, or inside a remote
// test container (where admission is managed on the remote host).
export function testCapacity(maxWorkers: number, portable: readonly string[]) {
  return {
    name: 'meridian-test-capacity',
    async config() {
      if (!process.env.VITEST || process.env.VITEST_POOL_ID || !process.argv.some(arg => arg === 'run' || arg === '--run')) return;
      if (process.env.MERIDIAN_IN_REMOTE_CONTAINER === '1') return;
      await runElsewhere(portable);
      if (!namesOneFile(process.argv.slice(2))) {
        const release = await acquireCapacity();
        process.once('exit', release);
      }
      const requested = Number(process.env.MERIDIAN_GATE_WORKERS || maxWorkers);
      const budget = Number(process.env.MERIDIAN_TEST_WORKERS || requested);
      return { test: { maxWorkers: Math.min(requested, budget) }, define: {} };
    },
  };
}
