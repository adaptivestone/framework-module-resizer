#!/usr/bin/env node
// `resize-scaffold` — the package bin that vendors the resize module's integration files into a
// host project. It runs BEFORE any host wiring exists (chicken-and-egg: the framework
// discovers models/commands by scanning host folders, so ResizeTask + ResizeWorker must be real
// files in the host's src/). So this generator is STANDALONE: NO framework, NO getApp, NO other
// module imports — only node builtins. Paths resolve from process.cwd() (or --out <dir>).
//
// Templates live beside this file (src/framework/scaffold/templates → dist/framework/scaffold/templates, copied by
// postBuild), so they resolve relative to import.meta.url in BOTH the source and built layouts.
//
// House rule: a CLI procedure is functions, not a class (no stateful driver here). The programmatic
// entry `runScaffold(argv, cwd)` is a legitimate API (returns the exit code) that both the shebang
// auto-run and the tests call directly.
import { realpathSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// The host-relative destinations the generator emits into.
const RESIZER = 'src/resizer.ts';
const MODEL = 'src/models/ResizeTask.ts';
const COMMAND = 'src/commands/ResizeWorker.ts';
const CONFIG = 'src/config/resize.ts';

// Load-bearing substrings `--check` verifies (also documents what each shim MUST reference).
// A construction site builds its Resizer through the framework adapter or the core class.
const RESIZER_MARKERS = ['new FrameworkResizer(', 'new Resizer('];
// The model shim imports the defining file so framework codegen can parse its BaseModel ancestor.
const MODEL_MARKERS = [
  'extends ResizeTaskModel',
  '@adaptivestone/framework-module-resize/framework/ResizeTaskModel.js',
];
// The worker command imports the construction site AND re-exports the module's command, so the
// worker process has the Resizers its tasks name (a bare re-export starts with none).
const COMMAND_MARKERS = [
  '@adaptivestone/framework-module-resize/framework.js',
  'ResizeWorker',
  '../resizer',
];

// --agents pointer: make the shipped AGENTS.md discoverable from the host's own agent file.
// Append-only + marker-idempotent — the scaffold NEVER rewrites host-authored content.
const AGENTS_MODES = ['agents', 'claude', 'print', 'skip'] as const;
type AgentsMode = (typeof AGENTS_MODES)[number];

const AGENTS_START = '<!-- framework-module-resize:agents:start -->';
const AGENTS_END = '<!-- framework-module-resize:agents:end -->';
const AGENTS_SNIPPET = `${AGENTS_START}
## Image resizing

This app uses @adaptivestone/framework-module-resize. BEFORE changing resize-related code,
read the version-matched agent guide shipped with the installed package:
node_modules/@adaptivestone/framework-module-resize/AGENTS.md
${AGENTS_END}
`;

interface FileSpec {
  target: string; // host-relative path
  template: string; // template file name (in ./templates)
  transform?: (content: string) => string | Promise<string>; // optional post-read edit
}

/** Templates resolve relative to THIS file → works in src (tests) and dist (postBuild copy). */
function templatePath(name: string): string {
  return fileURLToPath(new URL(`./templates/${name}`, import.meta.url));
}

async function readTemplate(name: string): Promise<string> {
  return readFile(templatePath(name), 'utf8');
}

async function fileExists(abs: string): Promise<boolean> {
  try {
    await stat(abs);
    return true;
  } catch {
    return false;
  }
}

/**
 * The files a run emits, given the flags. Inline mode drops the model + command shims and the
 * config's `queues` and `worker`, setting `queue: false`. Both modes share a construction site.
 */
function planFiles(inline: boolean): FileSpec[] {
  const resizer: FileSpec = { target: RESIZER, template: 'resizer.ts.tpl' };
  const config: FileSpec = {
    target: CONFIG,
    template: 'resize.config.ts.tpl',
    transform: (content) => renderConfig(content, inline),
  };
  if (inline) {
    return [resizer, config];
  }
  const model: FileSpec = {
    target: MODEL,
    template: 'ResizeTask.model.ts.tpl',
  };
  const command: FileSpec = {
    target: COMMAND,
    template: 'ResizeWorker.command.ts.tpl',
  };
  return [resizer, model, command, config];
}

/** Render the shared config with or without its queue and worker sections. */
async function renderConfig(content: string, inline: boolean): Promise<string> {
  if (!content.includes('{{queueConfig}}')) {
    throw new Error('the config template is missing its queue placeholder');
  }
  const queueConfig = inline
    ? '  // ensure() renders inline when background tasks are disabled.\n  queue: false,\n'
    : await readTemplate('resize.config.queue.ts.tpl');
  return content.replace('{{queueConfig}}', queueConfig);
}

// One column wider than the longest status, `exists (skipped)`, so a space always follows it.
const pad = (s: string): string => s.padEnd(17);

/** Write mode: create missing dirs, write each file only if absent (or with --force). */
async function writeFiles(
  root: string,
  specs: FileSpec[],
  force: boolean,
): Promise<void> {
  for (const spec of specs) {
    const dest = join(root, spec.target);
    const already = await fileExists(dest);
    if (already && !force) {
      console.log(`${pad('exists (skipped)')}${spec.target}`);
      continue;
    }
    let content = await readTemplate(spec.template);
    if (spec.transform) {
      content = await spec.transform(content);
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
    console.log(`${pad(already ? 'overwrote' : 'created')}${spec.target}`);
  }
}

interface CheckItem {
  target: string;
  // Required reference markers; omit for existence-only checks (the host owns its config).
  validate?: (content: string) => boolean;
  hint?: string; // printed after a drift line
}

/** Check mode (CI-gatable): verify the shims exist + reference the module. NEVER writes. */
async function checkFiles(root: string, inline: boolean): Promise<number> {
  console.log(
    'Checking file presence and required shim references only. This does not run or validate TypeScript configs or environment overrides.',
  );
  const items: CheckItem[] = [
    {
      target: RESIZER,
      validate: (c) => RESIZER_MARKERS.some((marker) => c.includes(marker)),
      hint: `must hold ${RESIZER_MARKERS.map((marker) => `\`${marker}\``).join(' or ')}, since the API and the worker import the Resizer from it`,
    },
  ];
  if (!inline) {
    items.push(
      {
        target: MODEL,
        validate: (c) => MODEL_MARKERS.every((marker) => c.includes(marker)),
        hint: 'must extend ResizeTaskModel from @adaptivestone/framework-module-resize/framework/ResizeTaskModel.js — delete the file and re-run npx --no -- resize-scaffold for a fresh shim',
      },
      {
        target: COMMAND,
        validate: (c) => COMMAND_MARKERS.every((marker) => c.includes(marker)),
        hint: 'must import ../resizer.ts and export the module command — delete it and re-run npx --no -- resize-scaffold',
      },
    );
  }
  items.push({ target: CONFIG });

  let failed = false;
  for (const item of items) {
    const dest = join(root, item.target);
    if (!(await stat(dest).catch(() => undefined))?.isFile()) {
      console.log(`${pad('missing')}${item.target}`);
      failed = true;
      continue;
    }
    if (item.validate) {
      const content = await readFile(dest, 'utf8');
      if (!item.validate(content)) {
        console.log(
          `${pad('drift')}${item.target}${item.hint ? ` — ${item.hint}` : ''}`,
        );
        failed = true;
        continue;
      }
    }
    console.log(`${pad('ok')}${item.target}`);
  }
  return failed ? 1 : 0;
}

/** Pointer step (write mode only; --check never calls this). `exists (skipped)` = the marker
 * is already present — to refresh, the host deletes the marked block and re-runs. */
async function writeAgentsPointer(
  root: string,
  mode: AgentsMode,
): Promise<void> {
  if (mode === 'skip') {
    return;
  }
  if (mode === 'print') {
    console.log(
      `\nAdd this to your agent instructions file (AGENTS.md / CLAUDE.md):\n\n${AGENTS_SNIPPET}`,
    );
    return;
  }
  const target = mode === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
  const dest = join(root, target);
  const existing = (await fileExists(dest))
    ? await readFile(dest, 'utf8')
    : null;
  if (existing?.includes(AGENTS_START)) {
    console.log(`${pad('exists (skipped)')}${target}`);
    return;
  }
  const content =
    existing === null
      ? AGENTS_SNIPPET
      : `${existing.trimEnd()}\n\n${AGENTS_SNIPPET}`;
  await writeFile(dest, content);
  console.log(`${pad(existing === null ? 'created' : 'appended')}${target}`);
}

const IGNORE_ENTRY = '/var/';
// Each line is read as git reads it, with only its trailing spaces stripped: a leading space or a
// tab is part of the pattern. A negation, a comment or a deeper path such as src/var does not count.
const IGNORES_VAR = /^\/?var(\/(\*\*?)?)?$/;
const REINCLUDES_VAR = /^!\/?(\*\*\/)?var(\/|$)/;

/**
 * The scaffolded local storage writes under ./var, private originals included, and those must never
 * reach version control, so the run that writes the config also ignores the folder. Append-only,
 * like the agents pointer: a host's lines are never rewritten, and a rule it already has is kept.
 * The appended rule comes last, so it wins over any `!` line above it; a `!` line beside a host's own
 * rule stays, because it is the host's choice, and gets a warning.
 */
async function ignoreLocalStorage(root: string): Promise<void> {
  const dest = join(root, '.gitignore');
  const existing = (await fileExists(dest))
    ? await readFile(dest, 'utf8')
    : null;
  const lines = (existing ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/ +$/, ''));
  if (lines.some((line) => IGNORES_VAR.test(line))) {
    console.log(
      lines.some((line) => REINCLUDES_VAR.test(line))
        ? `${pad('warning')}.gitignore — a ! line can bring var/ back into version control, private originals included: check with git check-ignore var/media-private/x`
        : `${pad('exists (skipped)')}.gitignore`,
    );
    return;
  }
  const block = `# Local resize storage: private originals and previews\n${IGNORE_ENTRY}\n`;
  const kept = existing?.trimEnd();
  // This runs first, so a new --out folder does not exist yet.
  await mkdir(root, { recursive: true });
  await writeFile(dest, kept ? `${kept}\n\n${block}` : block);
  console.log(`${pad(existing === null ? 'created' : 'appended')}.gitignore`);
}

const NEXT_COMMON = `  1. src/config/resize.ts: set mediaModelName to your media model ('File' is a guess) and check storage.
  2. Spread resizeMediaSchemaFragment into that model.
  3. Local storage: the framework serves no static files, so serve var/media at publicBaseUrl
     ("Local files" in the package's AGENTS.md). Serve only that folder, never var/ itself.
     Set RESIZE_PUBLIC_BASE_URL in every deployed environment: unset, previews get localhost URLs.`;

const NEXT_INLINE = `
Done. Next:
${NEXT_COMMON}
  4. Import src/resizer.ts and call await resizer.verify() after server.init().
     Read resizer.url(file, 'card'); await resizer.ensure(String(file.id), 'card') generates inline after saving the original.`;

const QUEUE_WRITTEN = `\`queues\` in src/config/resize.ts defines the 'default' queue: driver 'database' needs no Lock
     model; a queue on driver 'sqs' needs the framework's Lock indexes instead.`;

// A config this run kept may have no queue.
const QUEUE_KEPT = `src/config/resize.ts was kept: if it has no \`queues\`, add queues: { default: { driver: 'database' } }.
     Remove queue: false to use the 'default' queue.
     Driver 'database' needs no Lock model; a queue on driver 'sqs' needs the framework's Lock indexes instead.`;

const nextQueued = (configWritten: boolean): string => `
Done. Next:
${NEXT_COMMON}
  4. Create the ResizeTask indexes through your migrations; the worker refuses to start without them.
     ${configWritten ? QUEUE_WRITTEN : QUEUE_KEPT}
  5. Import src/resizer.ts and call await resizer.verify() after server.init(). The worker imports it too.
     Read resizer.url(file, 'card'); await resizer.ensure(String(file.id), 'card') requests generation.
  6. Run the worker as its own process: npm run cli ResizeWorker`;

const USAGE = `resize-scaffold — vendor the resize module's integration files into a host project.

Usage: npx --no -- resize-scaffold [options]   (after npm i @adaptivestone/framework-module-resize)
       --no refuses to install a package of that name from the registry; -- hands the options to this command

Emits (into process.cwd(), or --out <dir>):
  src/resizer.ts            construction site — new FrameworkResizer({ profiles })
  src/models/ResizeTask.ts  thin shim: class ResizeTask extends ResizeTaskModel {}
  src/commands/ResizeWorker.ts  imports src/resizer.ts and re-exports the module's worker command
  src/config/resize.ts      media model, local storage and \`queues\`
  .gitignore                adds /var/ in the run that writes the config (append-only)

Options:
  --check      check required files and shim reference markers, including the worker's
               src/resizer.ts import; src/config/resize.ts is checked for existence only.
               Does not run or validate TypeScript configs or environment overrides.
               Exit 1 on missing/drift (no writes).
  --inline     emit only src/resizer.ts + src/config/resize.ts (no queue or worker)
  --force      overwrite existing files (default: never overwrite)
  --agents <m> host pointer to the shipped AGENTS.md: agents (default: append to the host
               AGENTS.md, create if missing), claude (CLAUDE.md), print (stdout only), skip.
               Append-only + marker-idempotent — never rewrites host content
  --out <dir>  project root to write into (default: current working directory)
  --help       show this help`;

/**
 * Programmatic entry (also what the shebang calls). Returns the process exit code:
 * 0 on success/clean-check, 1 on a failed --check, a usage error or a file it could not write.
 * Never calls process.exit.
 */
export async function runScaffold(
  argv: string[],
  cwd: string,
): Promise<number> {
  let values: {
    check?: boolean;
    inline?: boolean;
    force?: boolean;
    out?: string;
    help?: boolean;
    agents?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        check: { type: 'boolean', default: false },
        inline: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        out: { type: 'string' },
        help: { type: 'boolean', default: false },
        agents: { type: 'string', default: 'agents' },
      },
    }));
  } catch (err) {
    console.log(USAGE);
    console.error(`\nresize-scaffold: ${(err as Error).message}`);
    return 1;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const agents = values.agents as string;
  if (!(AGENTS_MODES as readonly string[]).includes(agents)) {
    console.log(USAGE);
    console.error(
      `\nresize-scaffold: invalid --agents value '${agents}' (expected ${AGENTS_MODES.join('|')})`,
    );
    return 1;
  }

  // --out may be absolute or relative-to-cwd; resolve() handles both.
  const root = values.out ? resolve(cwd, values.out) : cwd;

  if (values.check) {
    try {
      return await checkFiles(root, Boolean(values.inline));
    } catch (err) {
      console.error(
        `\nresize-scaffold: could not check the integration files: ${(err as Error).message}`,
      );
      return 1;
    }
  }

  const specs = planFiles(Boolean(values.inline));
  // Asked before writeFiles, which would make the config exist either way.
  const writesConfig =
    Boolean(values.force) || !(await fileExists(join(root, CONFIG)));
  // The rule goes first: a config on disk means later runs skip this step, so a failure must leave
  // no config, and the re-run retries. A raw error may not say what failed: reading a directory
  // named .gitignore reports only EISDIR.
  let writing = '.gitignore';
  try {
    if (writesConfig) {
      await ignoreLocalStorage(root);
    }
    writing = 'the integration files';
    await writeFiles(root, specs, Boolean(values.force));
    writing = 'the agents pointer';
    await writeAgentsPointer(root, agents as AgentsMode);
  } catch (err) {
    console.error(
      `\nresize-scaffold: could not write ${writing}: ${(err as Error).message}`,
    );
    return 1;
  }
  console.log(values.inline ? NEXT_INLINE : nextQueued(writesConfig));
  return 0;
}

// Auto-run ONLY when executed directly as the bin (realpath-safe), not when imported by tests.
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runScaffold(process.argv.slice(2), process.cwd()).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
