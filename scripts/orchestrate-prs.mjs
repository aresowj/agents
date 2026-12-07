#!/usr/bin/env node
/**
 * Local, zero-LLM-overhead PR DAG orchestrator for unattended tmux execution.
 *
 * Acts purely as a deterministic scheduler, git worktree manager, and GitHub
 * review poller—spawning fresh `opencode run` worker sessions for each PR and
 * each review-fix round. Requires only Node.js (>=20), git, gh, and opencode
 * (zero external npm dependencies; portable across macOS and Linux).
 *
 * Usage (plan.md + dag.json default to ~/.local/state/pr-orchestrator/<repo>/<slug>/):
 *   node scripts/orchestrate-prs.mjs \
 *     --slug auth-overhaul \
 *     --model <provider/model>
 *
 *   # Same, with explicit overrides (directory plans also supported):
 *   node scripts/orchestrate-prs.mjs \
 *     --slug auth-overhaul --model <provider/model> \
 *     --plan ./plans/auth-overhaul.md --dag ./dag.json
 *
 *   # Validate DAG, inspect execution waves and generated prompts (no side effects):
 *   node scripts/orchestrate-prs.mjs \
 *     --slug auth-overhaul --model <provider/model> --dry-run
 *
 *   # Inspect current progress for a slug:
 *   node scripts/orchestrate-prs.mjs --slug auth-overhaul --status
 *
 *   # Resume and retry previously blocked PRs:
 *   node scripts/orchestrate-prs.mjs \
 *     --slug auth-overhaul --plan ./plans/auth-overhaul.md --dag ./dag.json --retry-blocked
 *
 * Optional flags:
 *   --repo <path>              Target git repo path (default: cwd)
 *   --concurrency <n>          Max concurrent PR workers (default: 2)
 *   --max-review-rounds <n>    Max REQUEST_CHANGES fix rounds per PR (default: 3)
 *   --max-rebase-rounds <n>    Max conflict-resolver worker rounds per PR (default: 2; 0 disables resolver workers)
 *   --keep-opencode-sessions    Keep worker sessions in the main OpenCode DB (default: off;
 *                              workers otherwise run under an ephemeral per-worker XDG_DATA_HOME)
 *   --poll-interval-sec <n>    GitHub review poll interval in seconds (default: 60)
 *   --max-steps <n>            OpenCode agents.build.steps cap (default: 0 = uncapped;
 *                              omit steps so OpenCode v2 never triggers its forced
 *                              `tool_choice: "none"` wrap-up bug on `auto`-only providers)
 *   --max-fix-steps <n>        Fix-worker steps cap (default: 0 = uncapped, falls back
 *                              to --max-steps when unset)
 *   --timeout-sec <n>          Per-worker child-process timeout in seconds (default: 1800;
 *                              the runaway-loop safety cap when steps are uncapped)
 *   --model <provider/model>   Default model (required unless every DAG entry sets `"model"`)
 *   --effort <level>           Default reasoning effort when a DAG entry omits `effort`
 *   --workflow <file|none>     Review workflow filename (default: on-demand-pr-review.yml;
 *                              auto-disabled if absent in target repo, or pass "none")
 *   --keep-draft               Keep PRs as draft (skip automatic `gh pr ready` before review polling;
 *                              also waives the non-draft gate for `ready_to_merge`)
 *   --until <state>            Completion target per PR: `ready_to_merge` (default) or `merged`
 *   --auto-merge               Merge each PR via `gh pr merge` once it reaches ready_to_merge
 *                              (default: off; implies --until merged unless --until is set)
 *   --merge-method <m>         Merge method for --auto-merge: squash (default), merge, or rebase
 *   --wait-ci / --no-wait-ci   Gate `ready_to_merge` on required CI checks (default: wait)
 *   --state-root <path>        Override ~/.local/state/pr-orchestrator
 *   --worktree-root <path>     Override ~/worktrees
 *
 * Environment variables:
 *   OPENCODE_BIN                 Override opencode executable path (default: opencode).
 *   ORCHESTRATOR_MODEL_OPTIONS   Optional JSON string with per-model OpenRouter
 *                                provider routing overrides merged into
 *                                OPENCODE_CONFIG_CONTENT.
 *   PR_ORCHESTRATOR_STATE_ROOT   Default override for --state-root.
 *   PR_ORCHESTRATOR_WORKTREE_ROOT Default override for --worktree-root.
 *
 * State layout (outside git & worktrees):
 *   ~/.local/state/pr-orchestrator/<repo>/<slug>/
 *     orchestrator.lock          PID lockfile (stale PIDs auto-recovered)
 *     state.json                 Exclusive orchestrator state (atomic writes)
 *     notes/<pr-id>.md           Per-PR handoff note (written only by <pr-id>)
 *     logs/<pr-id>.log           Per-PR OpenCode output log
 *
 * Lifecycle states per PR:
 *   pending -> implementing -> pr_opened -> awaiting_review -> ready_to_merge (-> merged)
 *   awaiting_review -> fixing -> awaiting_review (up to --max-review-rounds)
 *   any active state -> blocked (on unrecoverable failure; --retry-blocked resets to pending)
 * Single-dependency PRs unlock once the parent reaches ready_to_merge (or merged);
 * multi-dependency PRs unlock only once all parents are merged.
 * With --auto-merge, an unmergeable PR (CONFLICTING/BEHIND/DIRTY) is rebased onto its base first
 * (clean rebase is zero-token; conflicts get a capped resolver worker); a ready_to_merge PR is merged
 * via `gh pr merge --<method> --delete-branch`;
 * a failed merge marks the PR blocked (with the gh error) instead of retrying forever.
 */

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_FILE = fileURLToPath(import.meta.url);

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_REVIEW_ROUNDS = 8;
const DEFAULT_MAX_COMMENT_ROUNDS = 1;
const DEFAULT_MAX_REBASE_ROUNDS = 2;
const DEFAULT_POLL_INTERVAL_SEC = 60;
const DEFAULT_MAX_STEPS = 0;
const DEFAULT_MAX_FIX_STEPS = 0;
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_UNTIL = 'ready_to_merge';
const DEFAULT_MERGE_METHOD = 'squash';
const VALID_UNTIL = new Set(['ready_to_merge', 'merged']);
const VALID_MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const DEFAULT_WORKFLOW = 'on-demand-pr-review.yml';
const DEFAULT_DEBOUNCE_GRACE_MS = 20_000;
const MAX_DIFF_CHARS = 120_000;

export class BlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedError';
  }
}

export function formatTimestamp(date = new Date()) {
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
}

export function createLogger(stream = process.stdout) {
  return function log(level, scope, message) {
    const line = `[${formatTimestamp()}] [${level.toUpperCase()}]${scope ? ` [${scope}]` : ''} ${message}\n`;
    stream.write(line);
  };
}

export function sanitizeName(name) {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'repo';
}

export function defaultStateRoot() {
  if (process.env.PR_ORCHESTRATOR_STATE_ROOT) {
    return path.resolve(process.env.PR_ORCHESTRATOR_STATE_ROOT);
  }
  const xdgState = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(xdgState, 'pr-orchestrator');
}

export function defaultWorktreeRoot() {
  if (process.env.PR_ORCHESTRATOR_WORKTREE_ROOT) {
    return path.resolve(process.env.PR_ORCHESTRATOR_WORKTREE_ROOT);
  }
  return path.join(os.homedir(), 'worktrees');
}

function parsePositiveInt(value, flagName) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`Invalid ${flagName}: expected a positive integer, got "${value}"`);
  }
  const n = Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flagName}: must be > 0, got "${value}"`);
  }
  return n;
}

function parseNonNegativeInt(value, flagName) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`Invalid ${flagName}: expected a non-negative integer, got "${value}"`);
  }
  const n = Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid ${flagName}: must be >= 0, got "${value}"`);
  }
  return n;
}

export async function readExitFile(exitFile) {
  if (!exitFile) {
    return null;
  }
  try {
    const raw = await fsp.readFile(exitFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('code' in parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function normalizeExitResult(exit) {
  const e = exit && typeof exit === 'object' ? exit : {};
  return {
    code: typeof e.code === 'number' ? e.code : 1,
    signal: e.signal || null,
    timedOut: !!e.timedOut,
    error: e.error ?? null,
  };
}

export function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Usage: orchestrate-prs.mjs --slug <name> --model <provider/model> [options]',
      '',
      'Required:',
      '  --slug <name>              Plan identifier (safe filename characters)',
      '',
      'Plan inputs (default to <stateDir>/plan.md and <stateDir>/dag.json,',
      '  stateDir = <state-root>/<repo>/<slug>; explicit flags override):',
      '  --plan <path>              Plan directory (overview.md + <pr-id>.md) or single .md file',
      '  --dag <path>               JSON file with array of PR nodes',
      '',
      'Modes:',
      '  --dry-run                  Validate DAG, print waves & prompts without running git/opencode',
      '  --status                   Print compact table of state.json for --slug and exit',
      '  --retry-blocked            Reset blocked PRs back to pending on resume',
      '',
      'Options:',
      `  --concurrency <n>          Max parallel PRs (default: ${DEFAULT_CONCURRENCY})`,
      `  --max-review-rounds <n>    Max review-fix rounds per PR (default: ${DEFAULT_MAX_REVIEW_ROUNDS})`,
      `  --max-comment-rounds <n>   Max non-blocking COMMENT triage rounds per PR (default: ${DEFAULT_MAX_COMMENT_ROUNDS}; 0 disables the extra pass)`,
      `  --max-rebase-rounds <n>    Max conflict-resolver rounds per PR (default: ${DEFAULT_MAX_REBASE_ROUNDS}; 0 disables resolver workers)`,
      '  --keep-opencode-sessions   Keep worker sessions in the main OpenCode DB (default: off; isolated temp XDG_DATA_HOME otherwise)',
      `  --poll-interval-sec <n>    GitHub review poll interval in seconds (default: ${DEFAULT_POLL_INTERVAL_SEC})`,
      `  --max-steps <n>            OpenCode agents.build.steps cap (default: ${DEFAULT_MAX_STEPS} = uncapped; --timeout-sec is the safety cap)`,
      `  --max-fix-steps <n>        Fix-worker steps cap (default: ${DEFAULT_MAX_FIX_STEPS} = uncapped, falls back to --max-steps when unset)`,
      `  --timeout-sec <n>          Per-worker timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})`,
      '  --repo <path>              Target git repository (default: current directory)',
      '  --model <provider/model>   Default model (required unless every DAG node sets model)',
      '  --effort <level>           Default effort when DAG node omits effort',
      `  --workflow <file>          Review workflow filename (default: ${DEFAULT_WORKFLOW})`,
      '  --keep-draft               Keep PRs as draft (skip automatic `gh pr ready`; waives non-draft gate)',
      `  --until <state>            Completion target per PR: ready_to_merge or merged (default: ${DEFAULT_UNTIL})`,
      '  --auto-merge               Merge each PR with gh pr merge once ready_to_merge (implies --until merged unless --until is set)',
      `  --merge-method <m>         Merge method for --auto-merge: squash, merge, or rebase (default: ${DEFAULT_MERGE_METHOD})`,
      '  --wait-ci                  Gate ready_to_merge on required CI checks (default: true; pass --no-wait-ci to skip)',
      '  --state-root <path>        Override ~/.local/state/pr-orchestrator',
      '  --worktree-root <path>     Override ~/worktrees',
      '  -h, --help                 Show this help message',
      '',
    ].join('\n'),
  );
}

export function parseCliArgs(argv) {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      slug: { type: 'string' },
      plan: { type: 'string' },
      dag: { type: 'string' },
      repo: { type: 'string' },
      concurrency: { type: 'string', default: String(DEFAULT_CONCURRENCY) },
      'max-review-rounds': { type: 'string', default: String(DEFAULT_MAX_REVIEW_ROUNDS) },
      'max-comment-rounds': { type: 'string', default: String(DEFAULT_MAX_COMMENT_ROUNDS) },
      'max-rebase-rounds': { type: 'string', default: String(DEFAULT_MAX_REBASE_ROUNDS) },
      'keep-opencode-sessions': { type: 'boolean', default: false },
      'poll-interval-sec': { type: 'string', default: String(DEFAULT_POLL_INTERVAL_SEC) },
      'max-steps': { type: 'string', default: String(DEFAULT_MAX_STEPS) },
      'max-fix-steps': { type: 'string' },
      'timeout-sec': { type: 'string', default: String(DEFAULT_TIMEOUT_SEC) },
      model: { type: 'string' },
      effort: { type: 'string' },
      workflow: { type: 'string', default: DEFAULT_WORKFLOW },
      'state-root': { type: 'string' },
      'worktree-root': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      status: { type: 'boolean', default: false },
      'retry-blocked': { type: 'boolean', default: false },
      'keep-draft': { type: 'boolean', default: false },
      until: { type: 'string' },
      'auto-merge': { type: 'boolean', default: false },
      'merge-method': { type: 'string', default: DEFAULT_MERGE_METHOD },
      'wait-ci': { type: 'boolean', default: true },
      'no-wait-ci': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(', ')}`);
  }

  const maxSteps = parseNonNegativeInt(values['max-steps'], '--max-steps');
  const maxFixSteps =
    values['max-fix-steps'] === undefined
      ? maxSteps
      : parseNonNegativeInt(values['max-fix-steps'], '--max-fix-steps');

  const mergeMethod = String(values['merge-method'] ?? DEFAULT_MERGE_METHOD).trim().toLowerCase();
  if (!VALID_MERGE_METHODS.has(mergeMethod)) {
    throw new Error(`Invalid --merge-method "${values['merge-method']}": must be one of ${[...VALID_MERGE_METHODS].join(', ')}`);
  }

  let until = String(values.until ?? DEFAULT_UNTIL).trim();
  if (!VALID_UNTIL.has(until)) {
    throw new Error(`Invalid --until "${values.until}": must be one of ${[...VALID_UNTIL].join(', ')}`);
  }
  const autoMerge = values['auto-merge'] === true;
  if (autoMerge && values.until === undefined) {
    until = 'merged';
  }

  const opts = {
    help: values.help,
    slug: values.slug || '',
    plan: values.plan ? path.resolve(values.plan) : '',
    dag: values.dag ? path.resolve(values.dag) : '',
    repo: values.repo ? path.resolve(values.repo) : process.cwd(),
    concurrency: parsePositiveInt(values.concurrency, '--concurrency'),
    maxReviewRounds: parsePositiveInt(values['max-review-rounds'], '--max-review-rounds'),
    maxCommentRounds: parseNonNegativeInt(values['max-comment-rounds'], '--max-comment-rounds'),
    maxRebaseRounds: parseNonNegativeInt(values['max-rebase-rounds'], '--max-rebase-rounds'),
    keepOpencodeSessions: values['keep-opencode-sessions'] === true,
    pollIntervalSec: parsePositiveInt(values['poll-interval-sec'], '--poll-interval-sec'),
    maxSteps,
    maxFixSteps,
    timeoutSec: parsePositiveInt(values['timeout-sec'], '--timeout-sec'),
    model: values.model || '',
    effort: values.effort || '',
    workflow: values.workflow || DEFAULT_WORKFLOW,
    stateRoot: values['state-root'] ? path.resolve(values['state-root']) : defaultStateRoot(),
    worktreeRoot: values['worktree-root'] ? path.resolve(values['worktree-root']) : defaultWorktreeRoot(),
    dryRun: values['dry-run'],
    status: values.status,
    retryBlocked: values['retry-blocked'],
    keepDraft: values['keep-draft'],
    until,
    autoMerge,
    mergeMethod,
    waitCi: values['no-wait-ci'] ? false : values['wait-ci'] !== false,
  };

  if (opts.help) {
    return opts;
  }

  if (!opts.slug) {
    throw new Error('Missing required flag: --slug <name>');
  }
  if (!SAFE_ID_RE.test(opts.slug) || opts.slug.includes('..')) {
    throw new Error(`Invalid --slug "${opts.slug}": must match ${SAFE_ID_RE} without ".."`);
  }

  return opts;
}

// ---------------------------------------------------------------------------
export function resolvePrModel(pr, globalModel) {
  return pr.model || globalModel || '';
}

export function assertPrModels(dag, globalModel) {
  const missing = dag.filter((pr) => !resolvePrModel(pr, globalModel)).map((pr) => pr.id);
  if (missing.length > 0) {
    throw new Error(
      `Missing model for PR(s): ${missing.join(', ')}. Pass --model <provider/model> or set "model" on each DAG entry.`,
    );
  }
}

// DAG Validation & Wave Scheduling
// ---------------------------------------------------------------------------

export function validateDag(rawDag) {
  if (!Array.isArray(rawDag) || rawDag.length === 0) {
    throw new Error('DAG must be a non-empty JSON array of PR definitions');
  }

  const seenIds = new Set();
  const seenBranches = new Set();
  const normalized = [];

  for (let i = 0; i < rawDag.length; i += 1) {
    const entry = rawDag[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`DAG entry at index ${i} must be an object`);
    }
    const { id, branch, dependsOn, base, model, effort, prNumber } = entry;

    if (typeof id !== 'string' || !SAFE_ID_RE.test(id) || id.includes('..')) {
      throw new Error(`DAG entry at index ${i} has invalid id "${id}"`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate PR id in DAG: "${id}"`);
    }
    seenIds.add(id);

    if (
      typeof branch !== 'string' ||
      !branch.trim() ||
      /\s/.test(branch) ||
      branch.includes('..') ||
      branch.startsWith('-') ||
      branch.startsWith('/') ||
      branch.endsWith('/')
    ) {
      throw new Error(`PR "${id}" has invalid branch name "${branch}"`);
    }
    if (seenBranches.has(branch)) {
      throw new Error(`Duplicate branch name in DAG: "${branch}" (PR "${id}")`);
    }
    seenBranches.add(branch);

    if (!Array.isArray(dependsOn)) {
      throw new Error(`PR "${id}" must define dependsOn as an array of PR IDs`);
    }
    for (const dep of dependsOn) {
      if (typeof dep !== 'string' || !dep) {
        throw new Error(`PR "${id}" has invalid dependsOn entry: ${JSON.stringify(dep)}`);
      }
      if (dep === id) {
        throw new Error(`PR "${id}" cannot depend on itself`);
      }
    }

    if (base !== undefined && (typeof base !== 'string' || !base.trim() || /\s/.test(base))) {
      throw new Error(`PR "${id}" has invalid base branch "${base}"`);
    }

    if (
      prNumber !== undefined &&
      (typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0)
    ) {
      throw new Error(`PR "${id}" has invalid prNumber "${prNumber}": must be a positive integer`);
    }
    if (model !== undefined && typeof model !== 'string') {
      throw new Error(`PR "${id}" has invalid model: must be a string`);
    }
    if (effort !== undefined && typeof effort !== 'string') {
      throw new Error(`PR "${id}" has invalid effort: must be a string`);
    }

    normalized.push({
      id,
      branch,
      dependsOn: [...new Set(dependsOn)],
      base: base ? base.trim() : undefined,
      model: model ? model.trim() : undefined,
      effort: effort ? effort.trim() : undefined,
      prNumber: prNumber !== undefined ? prNumber : undefined,
    });
  }

  for (const pr of normalized) {
    for (const dep of pr.dependsOn) {
      if (!seenIds.has(dep)) {
        throw new Error(`PR "${pr.id}" depends on unknown PR id "${dep}"`);
      }
    }
  }

  // Verify acyclicity via Kahn's algorithm
  computeExecutionWaves(normalized);

  return normalized;
}

export function computeExecutionWaves(dag) {
  const byId = new Map(dag.map((pr) => [pr.id, pr]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const pr of dag) {
    inDegree.set(pr.id, pr.dependsOn.length);
    dependents.set(pr.id, []);
  }
  for (const pr of dag) {
    for (const dep of pr.dependsOn) {
      dependents.get(dep).push(pr.id);
    }
  }

  const waves = [];
  let remaining = dag.length;
  let ready = dag.filter((pr) => inDegree.get(pr.id) === 0).map((pr) => pr.id);

  while (ready.length > 0) {
    waves.push(ready.map((id) => byId.get(id)));
    remaining -= ready.length;
    const nextReady = [];
    for (const id of ready) {
      for (const childId of dependents.get(id)) {
        const nextDeg = inDegree.get(childId) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          nextReady.push(childId);
        }
      }
    }
    ready = nextReady;
  }

  if (remaining > 0) {
    const cycleNodes = dag.filter((pr) => inDegree.get(pr.id) > 0).map((pr) => pr.id);
    throw new Error(`DAG contains a dependency cycle involving: ${cycleNodes.join(', ')}`);
  }

  return waves;
}

export function reachesUntil(status, until = DEFAULT_UNTIL) {
  if (until === 'merged') {
    return status === 'merged';
  }
  return status === 'ready_to_merge' || status === 'merged';
}

function isDepSatisfiedForUnlock(depStatus, depCount) {
  if (depCount <= 1) {
    return depStatus === 'ready_to_merge' || depStatus === 'merged';
  }
  return depStatus === 'merged';
}

export function getReadyPrs(dag, prsState) {
  return dag.filter((pr) => {
    const st = prsState[pr.id];
    if (!st || st.status !== 'pending') {
      return false;
    }
    return pr.dependsOn.every((depId) => isDepSatisfiedForUnlock(prsState[depId]?.status, pr.dependsOn.length));
  });
}

// ---------------------------------------------------------------------------
// Plan Section Extraction (Directory or Single Markdown File)
// ---------------------------------------------------------------------------

function matchPrHeading(headingText, prIdSet) {
  const trimmed = headingText.trim();
  for (const id of prIdSet) {
    const stripped = trimmed.replace(/^`([^`]+)`/, '$1');
    if (stripped === id) {
      return id;
    }
    if (stripped.startsWith(id)) {
      const nextChar = stripped[id.length];
      if (/[\s:–—\-(\[]/.test(nextChar)) {
        return id;
      }
    }
  }
  return null;
}

export function extractPlanSectionsFromMarkdown(markdown, prIds) {
  const prIdSet = new Set(prIds);
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const sections = [];
  let current = { type: 'overview', id: null, heading: null, lines: [] };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      current.lines.push(line);
      continue;
    }

    if (!inFence) {
      const h2Match = line.match(/^##\s+(.+?)\s*$/);
      if (h2Match) {
        const matchedId = matchPrHeading(h2Match[1], prIdSet);
        if (matchedId) {
          sections.push(current);
          current = { type: 'pr', id: matchedId, heading: line, lines: [line] };
          continue;
        }
        // A non-PR ## heading after a PR section ends that PR section.
        if (current.type === 'pr') {
          sections.push(current);
          current = { type: 'other', id: null, heading: line, lines: [line] };
          continue;
        }
      }
    }

    current.lines.push(line);
  }
  sections.push(current);

  const overviewParts = [];
  const prSections = new Map();

  for (const sec of sections) {
    if (sec.type === 'overview') {
      const text = sec.lines.join('\n').trim();
      if (text) {
        overviewParts.push(text);
      }
    } else if (sec.type === 'pr') {
      if (prSections.has(sec.id)) {
        throw new Error(`Duplicate plan section for PR "${sec.id}"`);
      }
      prSections.set(sec.id, sec.lines.join('\n').trim());
    }
  }

  const missing = prIds.filter((id) => !prSections.has(id));
  if (missing.length > 0) {
    throw new Error(`Plan markdown is missing ## <pr-id> sections for: ${missing.join(', ')}`);
  }

  const overview = overviewParts.join('\n\n');
  const slices = new Map();
  for (const id of prIds) {
    const section = prSections.get(id);
    const combined = overview ? `${overview}\n\n---\n\n${section}` : section;
    slices.set(id, { overview, section, combined });
  }
  return { overview, slices };
}

export async function loadPlanSlices(planPath, prIds) {
  let stat;
  try {
    stat = await fsp.stat(planPath);
  } catch (err) {
    throw new Error(`Plan path not found: ${planPath} (${err.message})`);
  }

  if (stat.isDirectory()) {
    const overviewPath = path.join(planPath, 'overview.md');
    let overview = '';
    try {
      overview = (await fsp.readFile(overviewPath, 'utf8')).trim();
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw err;
      }
    }

    const slices = new Map();
    const missing = [];
    for (const id of prIds) {
      const prFile = path.join(planPath, `${id}.md`);
      try {
        const section = (await fsp.readFile(prFile, 'utf8')).trim();
        const combined = overview ? `${overview}\n\n---\n\n${section}` : section;
        slices.set(id, { overview, section, combined });
      } catch (err) {
        if (err.code === 'ENOENT') {
          missing.push(`${id}.md`);
        } else {
          throw err;
        }
      }
    }
    if (missing.length > 0) {
      throw new Error(`Plan directory "${planPath}" is missing files: ${missing.join(', ')}`);
    }
    return { overview, slices };
  }

  const content = await fsp.readFile(planPath, 'utf8');
  return extractPlanSectionsFromMarkdown(content, prIds);
}

// ---------------------------------------------------------------------------
// Concurrency Primitives: AsyncMutex, Atomic StateStore, PID Lockfile
// ---------------------------------------------------------------------------

export class AsyncMutex {
  constructor() {
    this._tail = Promise.resolve();
  }

  withLock(fn) {
    const run = this._tail.then(() => fn());
    // Keep the chain alive even if `fn` rejects so subsequent callers still run.
    this._tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export class StateStore {
  constructor(statePath, initialState = null) {
    this.statePath = statePath;
    this._state = initialState ? structuredClone(initialState) : null;
    this._queue = Promise.resolve();
    this._seq = 0;
  }

  getSnapshot() {
    return structuredClone(this._state);
  }

  async load() {
    const raw = await fsp.readFile(this.statePath, 'utf8');
    this._state = JSON.parse(raw);
    return this.getSnapshot();
  }

  async saveInitial(state) {
    return this.update(() => structuredClone(state));
  }

  update(mutator) {
    const op = this._queue.then(async () => {
      const draft = this._state ? structuredClone(this._state) : {};
      const returned = await mutator(draft);
      const nextState = returned !== undefined ? returned : draft;
      nextState.updatedAt = new Date().toISOString();
      await this._writeAtomic(nextState);
      this._state = nextState;
      return structuredClone(this._state);
    });
    this._queue = op.then(
      () => undefined,
      () => undefined,
    );
    return op;
  }

  async flush() {
    await this._queue;
  }

  async _writeAtomic(stateObj) {
    await fsp.mkdir(path.dirname(this.statePath), { recursive: true });
    this._seq += 1;
    const tmpPath = `${this.statePath}.${process.pid}.${this._seq}.tmp`;
    const payload = `${JSON.stringify(stateObj, null, 2)}\n`;
    try {
      await fsp.writeFile(tmpPath, payload, 'utf8');
      await fsp.rename(tmpPath, this.statePath);
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export async function acquirePidLock(lockPath, { pid = process.pid, checkAlive = isProcessAlive } = {}) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const payload = `${JSON.stringify({ pid, hostname: os.hostname(), startedAt: new Date().toISOString() }, null, 2)}\n`;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const handle = await fsp.open(lockPath, 'wx');
      try {
        await handle.writeFile(payload, 'utf8');
      } finally {
        await handle.close();
      }
      return { lockPath, pid };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }

      let existingRaw = '';
      try {
        existingRaw = await fsp.readFile(lockPath, 'utf8');
      } catch (readErr) {
        if (readErr.code === 'ENOENT') {
          continue;
        }
        throw readErr;
      }

      let existingPid = null;
      try {
        const parsed = JSON.parse(existingRaw);
        existingPid = parsed?.pid;
      } catch {
        const num = Number.parseInt(existingRaw.trim(), 10);
        if (Number.isInteger(num) && num > 0) {
          existingPid = num;
        }
      }

      if (existingPid && checkAlive(existingPid)) {
        throw new Error(
          `Another orchestrator process (PID ${existingPid}) is already running for this slug (lock: ${lockPath})`,
        );
      }

      // Stale or corrupt lockfile: remove and retry atomic creation.
      await fsp.unlink(lockPath).catch((unlinkErr) => {
        if (unlinkErr.code !== 'ENOENT') {
          throw unlinkErr;
        }
      });
    }
  }

  throw new Error(`Failed to acquire lockfile after retries: ${lockPath}`);
}

export async function releasePidLock(lockPath, pid = process.pid) {
  try {
    const raw = await fsp.readFile(lockPath, 'utf8');
    let ownerPid = null;
    try {
      ownerPid = JSON.parse(raw)?.pid;
    } catch {
      ownerPid = Number.parseInt(raw.trim(), 10);
    }
    if (ownerPid === pid) {
      await fsp.unlink(lockPath);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// State Initialization & Crash Resume
// ---------------------------------------------------------------------------

export function createInitialPrState(pr) {
  return {
    id: pr.id,
    branch: pr.branch,
    dependsOn: [...pr.dependsOn],
    base: pr.base || null,
    status: 'pending',
    prNumber: pr.prNumber ?? null,
    headSha: null,
    worktreePath: null,
    reviewRounds: 0,
    commentRounds: 0,
    rebaseRounds: 0,
    workerPid: null,
    workerKind: null,
    workerExitFile: null,
    workerStartedAt: null,
    workerBaseSha: null,
    triggeredReviewSha: null,
    lastError: null,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    mergeAttempted: false,
  };
}

export function reconcileStateOnResume(existingState, dag, { slug, repo, retryBlocked = false } = {}) {
  const now = new Date().toISOString();
  const baseState = existingState
    ? structuredClone(existingState)
    : {
        version: 1,
        slug,
        repo,
        createdAt: now,
        updatedAt: now,
        prs: {},
      };

  if (!baseState.prs || typeof baseState.prs !== 'object') {
    baseState.prs = {};
  }

  for (const pr of dag) {
    const existing = baseState.prs[pr.id];
    if (!existing) {
      baseState.prs[pr.id] = createInitialPrState(pr);
      continue;
    }

    existing.branch = pr.branch;
    existing.dependsOn = [...pr.dependsOn];
    existing.base = pr.base || null;
    if (pr.prNumber !== undefined) {
      existing.prNumber = pr.prNumber;
    }
    if (typeof existing.rebaseRounds !== 'number') {
      existing.rebaseRounds = 0;
    }
    if (typeof existing.commentRounds !== 'number') {
      existing.commentRounds = 0;
    }
    for (const k of ['workerPid', 'workerKind', 'workerExitFile', 'workerStartedAt', 'workerBaseSha']) {
      if (existing[k] === undefined) {
        existing[k] = null;
      }
    }
    if (
      (existing.workerPid != null || existing.workerExitFile != null) &&
      (existing.status === 'implementing' || existing.status === 'fixing')
    ) {
      // In-flight worker from before a restart: keep the active state so the
      // orchestrator can adopt a live worker or finalize a finished one.
      existing.lastError = 'Resumed with in-flight worker; adopting or finalizing on startup';
      existing.updatedAt = now;
      continue;
    }

    // Backwards-compatible resume: map legacy state names to the new lifecycle.
    if (existing.status === 'running') {
      existing.status = 'pending';
      existing.lastError = 'Resumed after interrupted implementation run';
      existing.updatedAt = now;
    } else if (existing.status === 'reviewing') {
      existing.status = 'awaiting_review';
      existing.lastError = 'Resumed after interrupted review polling; re-checking PR review state';
      existing.updatedAt = now;
    } else if (existing.status === 'done') {
      existing.status = 'ready_to_merge';
      existing.updatedAt = now;
    } else if (existing.status === 'implementing') {
      existing.status = 'pending';
      existing.lastError = 'Resumed after interrupted implementation run';
      existing.updatedAt = now;
    } else if (existing.status === 'pr_opened') {
      if (existing.prNumber) {
        existing.status = 'awaiting_review';
        existing.lastError = 'Resumed after interruption in pr_opened; re-checking draft/review state';
      } else {
        existing.status = 'pending';
        existing.lastError = 'Resumed after interrupted implementation run';
      }
      existing.updatedAt = now;
    } else if (existing.status === 'fixing') {
      if (existing.prNumber && existing.headSha) {
        existing.status = 'awaiting_review';
        existing.lastError = 'Resumed after interrupted fix run; re-checking PR review state';
      } else {
        existing.status = 'pending';
        existing.lastError = 'Resumed after interrupted fix run';
      }
      existing.updatedAt = now;
    } else if (existing.status === 'blocked' && retryBlocked) {
      existing.status = 'pending';
      existing.reviewRounds = 0;
      existing.commentRounds = 0;
      existing.rebaseRounds = 0;
      existing.lastError = null;
      existing.finishedAt = null;
      existing.mergeAttempted = false;
      existing.updatedAt = now;
    }
  }

  return baseState;
}

// ---------------------------------------------------------------------------
// OpenCode v2 Headless Config & Invocation
// ---------------------------------------------------------------------------

function splitProviderModel(modelStr) {
  if (!modelStr || typeof modelStr !== 'string') {
    return null;
  }
  const clean = modelStr.split('#')[0].trim();
  const slashIdx = clean.indexOf('/');
  if (slashIdx <= 0 || slashIdx === clean.length - 1) {
    return null;
  }
  return {
    providerId: clean.slice(0, slashIdx),
    modelId: clean.slice(slashIdx + 1),
  };
}

function normalizeModelConfig(optionsObj) {
  if (!optionsObj || typeof optionsObj !== 'object' || Array.isArray(optionsObj)) {
    return {};
  }
  const hasExplicit =
    Object.hasOwn(optionsObj, 'settings') ||
    Object.hasOwn(optionsObj, 'headers') ||
    Object.hasOwn(optionsObj, 'body');
  if (hasExplicit) {
    const out = {};
    if (optionsObj.settings !== undefined) {
      out.settings = structuredClone(optionsObj.settings);
    }
    if (optionsObj.headers !== undefined) {
      out.headers = structuredClone(optionsObj.headers);
    }
    if (optionsObj.body !== undefined) {
      out.body = structuredClone(optionsObj.body);
    }
    return out;
  }
  return { body: structuredClone(optionsObj) };
}

function setProviderModelOptions(config, providerId, modelId, optionsObj) {
  if (!config.providers) {
    config.providers = {};
  }
  if (!config.providers[providerId]) {
    config.providers[providerId] = { models: {} };
  }
  if (!config.providers[providerId].models) {
    config.providers[providerId].models = {};
  }
  if (!config.providers[providerId].models[modelId]) {
    config.providers[providerId].models[modelId] = {};
  }
  const normalized = normalizeModelConfig(optionsObj);
  const target = config.providers[providerId].models[modelId];
  for (const key of ['settings', 'headers', 'body']) {
    if (normalized[key] !== undefined) {
      target[key] =
        target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
          ? { ...target[key], ...normalized[key] }
          : normalized[key];
    }
  }
}

export function buildOpenCodeConfig({ maxSteps = DEFAULT_MAX_STEPS, model = '', modelOptionsEnv = '' } = {}) {
  const buildAgent = {
    permissions: [{ action: 'question', resource: '*', effect: 'deny' }],
  };
  // Omit `steps` entirely when uncapped (0) so OpenCode v2 never triggers its
  // forced `tool_choice: "none"` wrap-up summary turn on `auto`-only providers.
  if (Number(maxSteps) > 0) {
    buildAgent.steps = Number(maxSteps);
  }
  const config = {
    websearch: {
      provider: 'exa',
    },
    permissions: [
      { action: 'question', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'allow' },
      { action: 'read', resource: '.env', effect: 'deny' },
      { action: 'read', resource: '.env.*', effect: 'deny' },
      { action: 'read', resource: '*.env', effect: 'deny' },
      { action: 'read', resource: '*.env.*', effect: 'deny' },
      { action: 'read', resource: '**/.env', effect: 'deny' },
      { action: 'read', resource: '**/.env.*', effect: 'deny' },
      { action: 'read', resource: '**/*.env', effect: 'deny' },
      { action: 'read', resource: '**/*.env.*', effect: 'deny' },
      { action: 'read', resource: '.env.example', effect: 'allow' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'read', resource: '**/.env.example', effect: 'allow' },
      { action: 'read', resource: '**/*.env.example', effect: 'allow' },
    ],
    agents: {
      build: buildAgent,
    },
  };

  if (modelOptionsEnv && String(modelOptionsEnv).trim()) {
    let parsed;
    try {
      parsed =
        typeof modelOptionsEnv === 'string' ? JSON.parse(modelOptionsEnv) : modelOptionsEnv;
    } catch (err) {
      throw new Error(`Invalid ORCHESTRATOR_MODEL_OPTIONS JSON: ${err.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ORCHESTRATOR_MODEL_OPTIONS must be a JSON object');
    }

    if (parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)) {
      config.providers = structuredClone(parsed.providers);
    } else {
      const keys = Object.keys(parsed);
      const hasSlashKeys = keys.some((k) => k.includes('/'));
      if (hasSlashKeys) {
        for (const [key, value] of Object.entries(parsed)) {
          const split = splitProviderModel(key);
          if (split && value && typeof value === 'object' && !Array.isArray(value)) {
            setProviderModelOptions(config, split.providerId, split.modelId, value);
          }
        }
      } else {
        const split = splitProviderModel(model);
        if (split) {
          setProviderModelOptions(config, split.providerId, split.modelId, parsed);
        }
      }
    }
  }

  return config;
}

export function buildOpenCodeArgs({ slug, prId, model = '', effort = '', prompt }) {
  const args = [
    'run',
    '--standalone',
    '--print-logs',
    '--archived',
    '--title',
    `${slug} ${prId}`,
  ];
  if (model) {
    const modelArg = effort && !model.includes('#') ? `${model}#${effort}` : model;
    args.push('--model', modelArg);
  }
  args.push(prompt);
  return args;
}

// ---------------------------------------------------------------------------
// Prompt Builders (Minimal Context)
// ---------------------------------------------------------------------------

export function buildImplementPrompt({
  pr,
  planSlice,
  depNotePaths = [],
  ownNotePath,
  baseBranch,
}) {
  const lines = [
    `You are implementing PR "${pr.id}" on branch "${pr.branch}" (target base branch: "${baseBranch}").`,
    '',
    '## Plan',
    planSlice.combined,
    '',
    '## Context Boundaries',
  ];

  if (depNotePaths.length > 0) {
    lines.push('Direct upstream dependency handoff notes (READ-ONLY — do not edit these files):');
    for (const notePath of depNotePaths) {
      lines.push(`- ${notePath}`);
    }
  } else {
    lines.push('This PR has no upstream dependencies.');
  }

  lines.push(
    '',
    '## Required Deliverables',
    '1. Implement the changes described in the plan above inside this git worktree.',
    '2. Run the relevant build/lint/test commands and fix any failures before committing.',
    `3. Commit all changes cleanly on branch "${pr.branch}" and push to origin (\`git push -u origin ${pr.branch}\`).`,
    `4. Open or update the GitHub pull request targeting "${baseBranch}" using \`gh pr create\` (or \`gh pr edit\` if a PR already exists for this branch) as ready for review (NOT draft — never use \`--draft\`). The orchestrator runs \`gh pr ready\` as a deterministic fallback, but the PR you leave behind must already be ready for review so the review workflow fires.`,
    `5. Write a concise (<15 lines) contract/handoff summary for downstream PRs to: ${ownNotePath}`,
    '   - Include only exported interfaces, file paths, schema/API contracts, or follow-up caveats downstream PRs need.',
    '   - Do NOT create or modify any files outside this worktree except that single handoff note.',
  );

  return lines.join('\n');
}

export function buildFixPrompt({ pr, prNumber, reviewBody, prDiff, ownNotePath, round, maxRounds }) {
  let diffSection = prDiff || '(empty diff)';
  if (diffSection.length > MAX_DIFF_CHARS) {
    diffSection = `${diffSection.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars; run \`gh pr diff ${prNumber}\` locally for the full diff]`;
  }

  return [
    `You are addressing blocking PR review feedback for PR #${prNumber} ("${pr.id}", branch "${pr.branch}", fix round ${round}/${maxRounds}).`,
    '',
    '## Blocking Review Feedback',
    reviewBody.trim() || '(no review body text)',
    '',
    '## Current PR Diff',
    '```diff',
    diffSection,
    '```',
    '',
    '## Instructions',
    '1. Address every blocking issue raised in the review feedback above.',
    '2. Run the relevant tests/checks and ensure everything passes.',
    `3. Commit your fixes cleanly on branch "${pr.branch}" and push to origin.`,
    `4. If public interfaces or contracts changed, update your brief (<15 lines) handoff note at: ${ownNotePath}`,
  ].join('\n');
}

export function buildCommentTriagePrompt({ pr, prNumber, reviewBody, prDiff, ownNotePath, round, maxRounds }) {
  let diffSection = prDiff || '(empty diff)';
  if (diffSection.length > MAX_DIFF_CHARS) {
    diffSection = `${diffSection.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars; run \`gh pr diff ${prNumber}\` locally for the full diff]`;
  }

  return [
    `You are triaging non-blocking PR review feedback for PR #${prNumber} ("${pr.id}", branch "${pr.branch}", comment-triage round ${round}/${maxRounds}).`,
    '',
    '## Non-Blocking Review Feedback',
    reviewBody.trim() || '(no review body text)',
    '',
    '## Current PR Diff',
    '```diff',
    diffSection,
    '```',
    '',
    '## Instructions',
    '1. Review each non-blocking finding objectively on its own merits.',
    '2. Fix any valid bug, edge case, correctness/security issue, or missing test you find; run the targeted tests and ensure everything passes.',
    `3. Commit any fixes cleanly on branch "${pr.branch}" and push to origin.`,
    '4. If all remaining comments are pure nits, stylistic preferences, or false positives, make NO code changes and exit 0 cleanly.',
    `5. If public interfaces or contracts changed, update your brief (<15 lines) handoff note at: ${ownNotePath}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Review Verdict & Debounce State Machine (Zero-Token Polling)
// ---------------------------------------------------------------------------

function isAutomatedReview(review) {
  const actor = String(review.user?.login || review.author?.login || '').toLowerCase();
  const body = String(review.body || '');
  if (actor === 'github-actions[bot]') {
    return true;
  }
  if (/review verdict:\s*(approve|comment|request_changes)/i.test(body)) {
    return true;
  }
  if (/<!--\s*pr-review\b/i.test(body)) {
    return true;
  }
  return false;
}

export function normalizeInlineCommentsForDecision(inlineComments) {
  if (!inlineComments) {
    return [];
  }
  if (inlineComments instanceof Map) {
    const out = [];
    for (const list of inlineComments.values()) {
      if (Array.isArray(list)) {
        out.push(...list);
      }
    }
    return out;
  }
  if (Array.isArray(inlineComments)) {
    return inlineComments;
  }
  return [];
}

export function evaluateReviewState({
  headSha,
  reviews = [],
  workflowRuns = [],
  workflowEnabled = true,
  triggeredReviewSha = null,
  nowMs = Date.now(),
  sincePushMs = Infinity,
  debounceGraceMs = DEFAULT_DEBOUNCE_GRACE_MS,
  commentRounds = 0,
  maxCommentRounds = DEFAULT_MAX_COMMENT_ROUNDS,
  inlineComments = [],
}) {
  const effectiveCommentRounds = typeof commentRounds === 'number' ? commentRounds : 0;
  const effectiveMaxCommentRounds =
    typeof maxCommentRounds === 'number' ? maxCommentRounds : DEFAULT_MAX_COMMENT_ROUNDS;
  const flatInline = normalizeInlineCommentsForDecision(inlineComments);
  const hasInlineContent = flatInline.some((c) => String(c?.body || '').trim());

  const decideComment = (commentReviews, baseReason) => {
    const hasBodyContent = (commentReviews || []).some((r) => String(r?.body || '').trim());
    const hasContent = hasBodyContent || hasInlineContent;
    if (!hasContent) {
      return {
        action: 'ready_to_merge',
        verdict: 'COMMENT',
        reason: `${baseReason} (no comment findings on ${headSha.slice(0, 7)})`,
      };
    }
    if (effectiveCommentRounds < effectiveMaxCommentRounds) {
      return {
        action: 'comment_triage',
        reason: `${baseReason} (${(commentReviews || []).length} non-blocking review(s) on ${headSha.slice(0, 7)})`,
        commentReviews: [...(commentReviews || [])],
        inlineComments: [...flatInline],
      };
    }
    return {
      action: 'ready_to_merge',
      verdict: 'COMMENT',
      reason: `${baseReason} (comment rounds exhausted ${effectiveCommentRounds}/${effectiveMaxCommentRounds} on ${headSha.slice(0, 7)})`,
    };
  };

  if (!headSha) {
    return { action: 'wait', reason: 'missing headSha' };
  }

  // Filter reviews for current headSha, ignoring pending/dismissed reviews.
  const shaReviews = reviews
    .filter((r) => {
      const commitId = r.commit_id || r.commit?.oid;
      const state = String(r.state || '').toUpperCase();
      return commitId === headSha && state !== 'PENDING' && state !== 'DISMISSED';
    })
    .sort((a, b) => {
      const ta = Date.parse(a.submitted_at || a.submittedAt || 0) || 0;
      const tb = Date.parse(b.submitted_at || b.submittedAt || 0) || 0;
      return ta - tb;
    });

  // Latest review per reviewer on this headSha wins.
  const latestByReviewer = new Map();
  for (const r of shaReviews) {
    const reviewer = r.user?.login || r.author?.login || 'unknown';
    latestByReviewer.set(reviewer, r);
  }
  const latestReviews = [...latestByReviewer.values()];

  const activeStatuses = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
  const shaRuns = workflowEnabled
    ? workflowRuns.filter((run) => (run.head_sha || run.headSha) === headSha)
    : [];
  const activeRun = shaRuns.find((run) => activeStatuses.has(String(run.status || '').toLowerCase()));
  const completedRuns = shaRuns.filter((run) => String(run.status || '').toLowerCase() === 'completed');
  const succeededRun = completedRuns.find(
    (run) => String(run.conclusion || '').toLowerCase() === 'success',
  );

  if (activeRun) {
    return {
      action: 'wait',
      reason: `review workflow ${activeRun.status} (run ${activeRun.databaseId || activeRun.id || '?'})`,
    };
  }

  // Check submitted reviews for this headSha.
  if (latestReviews.length > 0) {
    const blockingReviews = latestReviews.filter(
      (r) => String(r.state || '').toUpperCase() === 'CHANGES_REQUESTED',
    );
    if (blockingReviews.length > 0) {
      return {
        action: 'request_changes',
        reason: `${blockingReviews.length} blocking review(s) on ${headSha.slice(0, 7)}`,
        blockingReviews,
      };
    }

    const hasApprove = latestReviews.some(
      (r) => String(r.state || '').toUpperCase() === 'APPROVED',
    );
    if (hasApprove) {
      // Explicit APPROVE wins immediately — never run the extra comment-triage worker.
      return {
        action: 'ready_to_merge',
        verdict: 'APPROVE',
        reason: `review verdict APPROVE on ${headSha.slice(0, 7)}`,
      };
    }

    // Bare COMMENTED reviews: triage once when no review workflow is enabled,
    // or when workflow succeeded / review matches automated review marker or actor.
    const commentReviews = latestReviews.filter((r) =>
      ['COMMENTED', 'COMMENT'].includes(String(r.state || '').toUpperCase()),
    );
    const hasAutomatedComment = latestReviews.some((r) => isAutomatedReview(r));
    if (commentReviews.length > 0 && (!workflowEnabled || succeededRun || hasAutomatedComment)) {
      return decideComment(commentReviews, `review verdict COMMENT on ${headSha.slice(0, 7)}`);
    }
  }

  if (!workflowEnabled) {
    return { action: 'wait', reason: `waiting for PR review on ${headSha.slice(0, 7)}` };
  }

  // No decisive submitted reviews yet and no active workflow run.
  const hasSkippedRun = completedRuns.some(
    (run) => String(run.conclusion || '').toLowerCase() === 'skipped',
  );
  const failedRun = completedRuns.find((run) =>
    ['failure', 'timed_out', 'cancelled', 'action_required'].includes(
      String(run.conclusion || '').toLowerCase(),
    ),
  );

  if (succeededRun) {
    // Workflow succeeded without submitting a REQUEST_CHANGES review.
    const completedAt = Date.parse(succeededRun.updatedAt || succeededRun.updated_at || 0) || 0;
    if (!completedAt || nowMs - completedAt >= debounceGraceMs) {
      // Workflow succeeded cleanly: triage any inline findings once, else merge-ready.
      const commentReviews = latestReviews.filter((r) =>
        ['COMMENTED', 'COMMENT'].includes(String(r.state || '').toUpperCase()),
      );
      return decideComment(
        commentReviews,
        `review workflow succeeded with no blocking reviews on ${headSha.slice(0, 7)}`,
      );
    }
    return { action: 'wait', reason: 'review workflow just finished; waiting for review record' };
  }

  if (hasSkippedRun) {
    if (triggeredReviewSha !== headSha) {
      return {
        action: 'trigger_workflow',
        reason: `review run for ${headSha.slice(0, 7)} was skipped (debounce); triggering manual dispatch`,
      };
    }
    return { action: 'wait', reason: 'waiting for manually dispatched review run to start' };
  }

  if (failedRun) {
    return {
      action: 'blocked',
      reason: `review workflow ended with conclusion "${failedRun.conclusion}" for ${headSha.slice(0, 7)}`,
    };
  }

  // No workflow runs at all for headSha: either GitHub hasn't registered the push yet,
  // or synchronize debounce prevented a run from starting.
  if (shaRuns.length === 0 && sincePushMs >= debounceGraceMs && triggeredReviewSha !== headSha) {
    return {
      action: 'trigger_workflow',
      reason: `no review workflow run started for ${headSha.slice(0, 7)}; triggering manual dispatch`,
    };
  }

  return { action: 'wait', reason: `waiting for review workflow on ${headSha.slice(0, 7)}` };
}

// ---------------------------------------------------------------------------
// Shell / Git / GitHub / OpenCode Runners
// ---------------------------------------------------------------------------

async function runCmd(cmd, args, { cwd, env } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      env: env || process.env,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || '',
    };
  }
}

async function ensureCommandAvailable(cmd) {
  const res = await runCmd(process.platform === 'win32' ? 'where' : 'which', [cmd]);
  if (res.code !== 0) {
    throw new Error(`Required command not found on PATH: ${cmd}`);
  }
}

export async function resolveRepoInfo(repoPath) {
  const res = await runCmd('git', ['-C', repoPath, 'rev-parse', '--show-toplevel']);
  if (res.code === 0 && res.stdout.trim()) {
    const root = res.stdout.trim();
    // Canonical repo name from the common git dir so every worktree of the
    // same repo shares one state directory (root stays per-checkout).
    let name = sanitizeName(path.basename(root));
    const absCommon = await runCmd('git', [
      '-C',
      repoPath,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    let commonDir = absCommon.code === 0 ? absCommon.stdout.trim() : '';
    if (!commonDir) {
      const relCommon = await runCmd('git', ['-C', repoPath, 'rev-parse', '--git-common-dir']);
      if (relCommon.code === 0 && relCommon.stdout.trim()) {
        commonDir = path.resolve(root, relCommon.stdout.trim());
      }
    }
    if (commonDir) {
      const normalized = commonDir.replace(/\\/g, '/');
      if (normalized.endsWith('/.git')) {
        name = sanitizeName(path.basename(path.dirname(normalized)));
      } else {
        name = sanitizeName(path.basename(normalized).replace(/\.git$/, ''));
      }
    }
    return { root, name, isGitRepo: true };
  }
  const abs = path.resolve(repoPath);
  return { root: abs, name: sanitizeName(path.basename(abs)), isGitRepo: false };
}

export function resolveReviewWorkflow(repoRoot, workflowFlag) {
  const wf = String(workflowFlag || '').trim();
  if (!wf || wf.toLowerCase() === 'none') {
    return { enabled: false, workflow: null, reason: 'disabled via --workflow none' };
  }
  const candidate = path.join(repoRoot, '.github', 'workflows', wf);
  if (fs.existsSync(candidate)) {
    return { enabled: true, workflow: wf, reason: `found .github/workflows/${wf}` };
  }
  return {
    enabled: false,
    workflow: null,
    reason: `workflow ".github/workflows/${wf}" not present in target repo; polling PR reviews only`,
  };
}

async function getDefaultMainBranch(repoRoot) {
  const res = await runCmd('git', ['-C', repoRoot, 'symbolic-ref', 'refs/remotes/origin/HEAD']);
  if (res.code === 0 && res.stdout.trim()) {
    return res.stdout.trim().replace(/^refs\/remotes\/origin\//, '');
  }
  for (const candidate of ['main', 'master']) {
    const check = await runCmd('git', [
      '-C',
      repoRoot,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/origin/${candidate}`,
    ]);
    if (check.code === 0) {
      return candidate;
    }
  }
  return 'main';
}

async function hasWorktreeConflicts(worktreePath) {
  const status = await runCmd('git', ['-C', worktreePath, 'status', '--porcelain']);
  if (status.code !== 0) {
    return false;
  }
  const lines = status.stdout.split('\n');
  for (const line of lines) {
    if (/^(DD|AU|UD|UA|DU|AA|UU)\s/.test(line)) {
      return true;
    }
  }
  const mergeHead = await runCmd('git', ['-C', worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (mergeHead.code === 0) {
    return true;
  }
  return false;
}

async function isBranchMergedIntoMain(repoRoot, branch, mainBranch) {
  const remoteRef = `origin/${branch}`;
  const mainRef = `origin/${mainBranch}`;
  const exists = await runCmd('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', remoteRef]);
  if (exists.code !== 0) {
    // Remote branch does not exist; check if a merged PR exists for this branch.
    const prRes = await runCmd(
      'gh',
      ['pr', 'list', '--head', branch, '--state', 'merged', '--json', 'number', '--limit', '1'],
      { cwd: repoRoot },
    );
    if (prRes.code === 0) {
      try {
        const list = JSON.parse(prRes.stdout || '[]');
        if (Array.isArray(list) && list.length > 0) {
          return true;
        }
      } catch {
        // fall through
      }
    }
    return false;
  }

  const anc = await runCmd('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', remoteRef, mainRef]);
  return anc.code === 0;
}

async function prepareWorktree({
  repoRoot,
  repoName,
  slug,
  pr,
  dagById,
  worktreeRoot,
  gitMutex,
}) {
  return gitMutex.withLock(async () => {
    const fetchRes = await runCmd('git', ['-C', repoRoot, 'fetch', 'origin', '--prune']);
    if (fetchRes.code !== 0) {
      throw new BlockedError(`git fetch origin failed: ${fetchRes.stderr.trim()}`);
    }

    const mainBranch = pr.base || (await getDefaultMainBranch(repoRoot));
    let baseBranch = mainBranch;
    let baseRef = `origin/${mainBranch}`;

    if (pr.dependsOn.length === 1) {
      const dep = dagById.get(pr.dependsOn[0]);
      const merged = await isBranchMergedIntoMain(repoRoot, dep.branch, mainBranch);
      if (merged) {
        baseBranch = mainBranch;
        baseRef = `origin/${mainBranch}`;
      } else {
        const depRemote = `origin/${dep.branch}`;
        const depExists = await runCmd('git', [
          '-C',
          repoRoot,
          'rev-parse',
          '--verify',
          '--quiet',
          depRemote,
        ]);
        if (depExists.code !== 0) {
          throw new BlockedError(
            `Upstream dependency "${dep.id}" branch "${dep.branch}" not found on origin and not merged into ${mainBranch}`,
          );
        }
        baseBranch = dep.branch;
        baseRef = depRemote;
      }
    } else if (pr.dependsOn.length > 1) {
      const unmerged = [];
      for (const depId of pr.dependsOn) {
        const dep = dagById.get(depId);
        const merged = await isBranchMergedIntoMain(repoRoot, dep.branch, mainBranch);
        if (!merged) {
          unmerged.push(`${dep.id} (${dep.branch})`);
        }
      }
      if (unmerged.length > 0) {
        throw new BlockedError(
          `Multiple dependencies must be merged into origin/${mainBranch} before starting "${pr.id}"; unmerged: ${unmerged.join(', ')}`,
        );
      }
      baseBranch = mainBranch;
      baseRef = `origin/${mainBranch}`;
    }

    const worktreePath = path.join(worktreeRoot, `${repoName}-${slug}-${pr.id}`);
    await fsp.mkdir(worktreeRoot, { recursive: true });

    if (fs.existsSync(worktreePath)) {
      const checkWt = await runCmd('git', ['-C', worktreePath, 'rev-parse', '--is-inside-work-tree']);
      if (checkWt.code === 0) {
        if (await hasWorktreeConflicts(worktreePath)) {
          throw new BlockedError(`Existing worktree has unresolved git conflicts: ${worktreePath}`);
        }
        return { worktreePath, baseBranch, baseRef, existed: true };
      }
      throw new BlockedError(`Worktree path exists but is not a git worktree: ${worktreePath}`);
    }

    const localBranchExists =
      (await runCmd('git', ['-C', repoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${pr.branch}`]))
        .code === 0;
    const remoteBranchExists =
      (
        await runCmd('git', [
          '-C',
          repoRoot,
          'show-ref',
          '--verify',
          '--quiet',
          `refs/remotes/origin/${pr.branch}`,
        ])
      ).code === 0;

    let addRes;
    if (localBranchExists) {
      addRes = await runCmd('git', ['-C', repoRoot, 'worktree', 'add', worktreePath, pr.branch]);
    } else if (remoteBranchExists) {
      addRes = await runCmd('git', [
        '-C',
        repoRoot,
        'worktree',
        'add',
        '-b',
        pr.branch,
        worktreePath,
        `origin/${pr.branch}`,
      ]);
    } else {
      addRes = await runCmd('git', [
        '-C',
        repoRoot,
        'worktree',
        'add',
        '-b',
        pr.branch,
        worktreePath,
        baseRef,
      ]);
    }

    if (addRes.code !== 0) {
      throw new BlockedError(`git worktree add failed for "${pr.id}": ${addRes.stderr.trim()}`);
    }

    return { worktreePath, baseBranch, baseRef, existed: false };
  });
}

async function runOpenCodeWorker({
  worktreePath,
  logPath,
  slug,
  prId,
  model = '',
  effort = '',
  maxSteps,
  timeoutSec,
  prompt,
  modelOptionsEnv,
  activeChildren,
  runsDir,
  onLaunched,
  signal,
  keepOpencodeSessions,
}) {
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  const config = buildOpenCodeConfig({ maxSteps, model, modelOptionsEnv });
  const args = buildOpenCodeArgs({ slug, prId, model, effort, prompt });
  const opencodeBin = process.env.OPENCODE_BIN || 'opencode';

  const runs = runsDir || path.join(path.dirname(path.dirname(logPath)), 'runs');
  const specPath = path.join(runs, `${prId}.spec.json`);
  const exitFile = path.join(runs, `${prId}.exit.json`);

  const logHandle = await fsp.open(logPath, 'a');
  const header = `\n===== [${formatTimestamp()}] opencode run (${slug} ${prId}) model=${model || 'default'}${effort ? `#${effort}` : ''} =====\n`;
  await logHandle.write(header);
  await logHandle.close().catch(() => {});

  const spec = {
    command: opencodeBin,
    args,
    cwd: worktreePath,
    logPath,
    timeoutSec,
    configContent: JSON.stringify(config),
    exitFile,
    keepSessions: keepOpencodeSessions === true,
  };
  await fsp.mkdir(runs, { recursive: true });
  await fsp.unlink(exitFile).catch(() => {});
  await fsp.writeFile(specPath, JSON.stringify(spec, null, 2), 'utf8');

  const startTime = Date.now();
  const child = spawn(process.execPath, [SCRIPT_FILE, '--internal-worker-wrapper', specPath], {
    cwd: worktreePath,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  if (onLaunched) {
    try {
      await onLaunched({ pid: child.pid ?? null, exitFile });
    } catch {}
  }

  const stale = async () => {
    await fsp.unlink(exitFile).catch(() => {});
  };
  for (;;) {
    const exit = await readExitFile(exitFile);
    if (exit) {
      const ts = Date.parse(exit.finishedAt || '');
      if (!Number.isNaN(ts) && ts < startTime - 1000) {
        await stale();
      } else {
        return { ...normalizeExitResult(exit), workerPid: child.pid ?? null, workerExitFile: exitFile };
      }
    }
    if (signal?.aborted) {
      return {
        code: 1,
        signal: null,
        timedOut: false,
        error: 'orchestrator shutting down',
        workerPid: child.pid ?? null,
        workerExitFile: exitFile,
      };
    }
    if (child.pid && !isProcessAlive(child.pid)) {
      await sleepAbortable(5000, signal);
      const late = await readExitFile(exitFile);
      if (late) {
        const ts = Date.parse(late.finishedAt || '');
        if (Number.isNaN(ts) || ts >= startTime - 1000) {
          return { ...normalizeExitResult(late), workerPid: child.pid ?? null, workerExitFile: exitFile };
        }
        await stale();
      }
      return {
        code: 1,
        signal: null,
        timedOut: false,
        error: `worker wrapper (pid ${child.pid}) died without writing ${exitFile}`,
        workerPid: child.pid ?? null,
        workerExitFile: exitFile,
      };
    }
    await sleepAbortable(1000, signal);
  }
}

async function fetchPrInfo(repoRoot, branch) {
  const res = await runCmd(
    'gh',
    ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,headRefOid,isDraft,state', '--limit', '1'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh pr list failed: ${res.stderr.trim()}`);
  }
  const list = JSON.parse(res.stdout || '[]');
  return Array.isArray(list) && list.length > 0 ? list[0] : null;
}

export async function markPrReady(repoRoot, prNumber) {
  const res = await runCmd('gh', ['pr', 'ready', String(prNumber)], { cwd: repoRoot });
  if (res.code !== 0) {
    throw new Error(`gh pr ready ${prNumber} failed: ${res.stderr.trim()}`);
  }
}

export async function mergePr(repoRoot, prNumber, mergeMethod = DEFAULT_MERGE_METHOD) {
  const method = String(mergeMethod || DEFAULT_MERGE_METHOD).trim() || DEFAULT_MERGE_METHOD;
  const res = await runCmd('gh', ['pr', 'merge', String(prNumber), `--${method}`, '--delete-branch'], {
    cwd: repoRoot,
  });
  if (res.code !== 0) {
    throw new Error(`gh pr merge ${prNumber} failed: ${res.stderr.trim()}`);
  }
  return res.stdout;
}

export async function fetchPrMergeState(repoRoot, prNumber) {
  const res = await runCmd('gh', ['pr', 'view', String(prNumber), '--json', 'state'], {
    cwd: repoRoot,
  });
  if (res.code !== 0) {
    throw new Error(`gh pr view ${prNumber} failed: ${res.stderr.trim()}`);
  }
  const parsed = JSON.parse(res.stdout || '{}');
  return String(parsed.state || '').toUpperCase() || null;
}

export async function fetchAnyPrForBranch(repoRoot, branch) {
  const res = await runCmd(
    'gh',
    ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url,state,headRefOid,isDraft', '--limit', '5'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh pr list --state all failed: ${res.stderr.trim()}`);
  }
  let list;
  try {
    list = JSON.parse(res.stdout || '[]');
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length === 0) {
    return null;
  }
  const open = list.find((pr) => String(pr.state || '').toUpperCase() === 'OPEN');
  if (open) {
    return open;
  }
  // gh lists newest first, so the first MERGED entry is the latest one.
  // CLOSED-but-unmerged PRs are ignored (a fresh implementation is still needed).
  return list.find((pr) => String(pr.state || '').toUpperCase() === 'MERGED') || null;
}

export async function fetchPrByNumber(repoRoot, prNumber) {
  const res = await runCmd(
    'gh',
    ['pr', 'view', String(prNumber), '--json', 'number,url,state,headRefOid,isDraft,headRefName'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh pr view ${prNumber} failed: ${res.stderr.trim()}`);
  }
  try {
    return JSON.parse(res.stdout || 'null');
  } catch {
    return null;
  }
}

export async function fetchPrChecks(repoRoot, prNumber) {
  const res = await runCmd(
    'gh',
    ['pr', 'checks', String(prNumber), '--json', 'bucket,name,state'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(res.stdout || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const CI_FAIL_STATES = new Set([
  'fail', 'failed', 'failure', 'error', 'timed_out', 'timedout', 'cancelled',
  'canceled', 'action_required', 'stale',
]);
const CI_PENDING_STATES = new Set([
  'pending', 'queued', 'in_progress', 'inprogress', 'waiting', 'requested', 'expected', 'running',
]);

export function evaluateCiChecks(checks) {
  if (!checks || checks.length === 0) {
    return { passing: true, pending: false, failing: [], reason: 'no required checks reported' };
  }
  const failing = [];
  let pending = false;
  for (const c of checks) {
    const bucket = String(c.bucket || '').toLowerCase();
    const state = String(c.state || c.status || '').toLowerCase();
    const conclusion = String(c.conclusion || '').toLowerCase();
    const name = c.name || 'unknown check';
    if (bucket === 'fail' || CI_FAIL_STATES.has(state) || CI_FAIL_STATES.has(conclusion)) {
      failing.push({ name, state: c.state || c.status || c.conclusion || 'failed' });
    } else if (bucket === 'pending' || CI_PENDING_STATES.has(state) || CI_PENDING_STATES.has(conclusion)) {
      pending = true;
    }
  }
  if (failing.length > 0) {
    return {
      passing: false,
      pending,
      failing,
      reason: `failing checks: ${failing.map((f) => `${f.name} (${f.state})`).join(', ')}`,
    };
  }
  if (pending) {
    return { passing: false, pending: true, failing: [], reason: 'required checks still pending' };
  }
  return { passing: true, pending: false, failing: [], reason: 'all required checks passed' };
}

export function formatCiFailureFeedback(prNumber, ci) {
  const lines = [`CI checks are failing for PR #${prNumber}:`];
  for (const f of ci.failing) {
    lines.push(`- ${f.name}: ${f.state}`);
  }
  if (ci.pending) {
    lines.push('- (other checks still pending)');
  }
  lines.push('Fix the failures above and push a new commit.');
  return lines.join('\n');
}

export function parseSlurpedJsonArray(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    return [];
  }
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed.flat() : [];
}

export function formatBlockingReviewFeedback(blockingReviews, commentsByReviewId = new Map()) {
  return blockingReviews
    .map((r) => {
      const author = r.user?.login || r.author?.login || 'reviewer';
      const parts = [`### Review by @${author} (${r.state})`, r.body || '(no body)'];
      const comments = r.id != null ? commentsByReviewId.get(r.id) || [] : [];
      if (comments.length > 0) {
        parts.push('', '#### Inline Comments');
        for (const c of comments) {
          const filePath = c.path || '(unknown file)';
          const line = c.line ?? c.original_line ?? '?';
          parts.push(`- \`${filePath}:${line}\`: ${c.body || ''}`);
        }
      }
      return parts.join('\n');
    })
    .join('\n\n');
}

export async function fetchPrMergeability(repoRoot, prNumber) {
  const res = await runCmd(
    'gh',
    ['pr', 'view', String(prNumber), '--json', 'mergeable,mergeStateStatus'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh pr view ${prNumber} mergeability failed: ${res.stderr.trim()}`);
  }
  try {
    return JSON.parse(res.stdout || 'null');
  } catch {
    return null;
  }
}

const RECOVERABLE_MERGE_PATTERNS = [
  /not mergeable/i,
  /merge conflict/i,
  /conflicting/i,
  /out[ -]?of[ -]?date/i,
  /\bbehind\b/i,
  /\bdirty\b/i,
];

export function isRecoverableMergeError(err) {
  const msg = String(err?.message ?? err ?? '');
  return RECOVERABLE_MERGE_PATTERNS.some((re) => re.test(msg));
}

export function classifyUnmergeable(info) {
  if (!info || typeof info !== 'object') {
    return null;
  }
  if (String(info.mergeable || '').toUpperCase() === 'CONFLICTING') {
    return 'conflict';
  }
  const state = String(info.mergeStateStatus || '').toUpperCase();
  if (state === 'BEHIND' || state === 'DIRTY') {
    return 'behind';
  }
  return null;
}

export function buildRebasePrompt({ pr, prNumber, baseBranch, ownNotePath, round, maxRounds }) {
  return [
    `You are resolving merge conflicts for PR #${prNumber} ("${pr.id}", branch "${pr.branch}") so it can rebase onto "origin/${baseBranch}" (conflict-resolution round ${round}/${maxRounds}).`,
    '',
    '## Instructions',
    `1. Run \`git fetch origin && git rebase origin/${baseBranch}\` and resolve ALL merge conflicts, preserving both the \`origin/${baseBranch}\` changes and this PR's intent. Do not drop either side's changes; do not rename or move files outside this PR's scope.`,
    "2. Re-run the PR's targeted tests/typecheck and ensure everything passes.",
    `3. Push the rebased branch with \`git push --force-with-lease origin ${pr.branch}\`.`,
    `4. If the PR's public interfaces changed, update the brief (<15 lines) handoff note at: ${ownNotePath}`,
  ].join('\n');
}


export function buildWorkflowDispatchArgs(workflow, branch, prNumber) {
  const args = ['workflow', 'run', workflow];
  if (branch) {
    args.push('--ref', branch);
  }
  args.push('-f', `pr_number=${prNumber}`);
  return args;
}

async function fetchPrReviews(repoRoot, prNumber) {
  const res = await runCmd(
    'gh',
    ['api', `repos/{owner}/{repo}/pulls/${prNumber}/reviews`, '--paginate', '--slurp'],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh api pulls/${prNumber}/reviews failed: ${res.stderr.trim()}`);
  }
  return parseSlurpedJsonArray(res.stdout);
}

async function fetchPrReviewComments(repoRoot, prNumber, reviewId) {
  const res = await runCmd(
    'gh',
    [
      'api',
      `repos/{owner}/{repo}/pulls/${prNumber}/reviews/${reviewId}/comments`,
      '--paginate',
      '--slurp',
    ],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(
      `gh api pulls/${prNumber}/reviews/${reviewId}/comments failed: ${res.stderr.trim()}`,
    );
  }
  return parseSlurpedJsonArray(res.stdout);
}

async function fetchWorkflowRuns(repoRoot, workflow, branch) {
  const res = await runCmd(
    'gh',
    [
      'run',
      'list',
      '--workflow',
      workflow,
      '--branch',
      branch,
      '--limit',
      '20',
      '--json',
      'databaseId,headSha,status,conclusion,updatedAt',
    ],
    { cwd: repoRoot },
  );
  if (res.code !== 0) {
    throw new Error(`gh run list failed: ${res.stderr.trim()}`);
  }
  return JSON.parse(res.stdout || '[]');
}

async function triggerReviewWorkflow(repoRoot, workflow, prNumber, branch) {
  const res = await runCmd('gh', buildWorkflowDispatchArgs(workflow, branch, prNumber), {
    cwd: repoRoot,
  });
  if (res.code !== 0) {
    throw new Error(`gh workflow run ${workflow} failed: ${res.stderr.trim()}`);
  }
}

async function fetchPrDiff(repoRoot, prNumber) {
  const res = await runCmd('gh', ['pr', 'diff', String(prNumber)], { cwd: repoRoot });
  if (res.code !== 0) {
    throw new Error(`gh pr diff ${prNumber} failed: ${res.stderr.trim()}`);
  }
  return res.stdout;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Detached Worker Wrapper (`--internal-worker-wrapper <specPath>`)
// ---------------------------------------------------------------------------

async function runInternalWorkerWrapper(specPath) {
  const spec = JSON.parse(await fsp.readFile(specPath, 'utf8'));
  const { command, args, cwd, logPath, timeoutSec, configContent, exitFile, keepSessions } = spec;
  await fsp.mkdir(path.dirname(logPath), { recursive: true });
  const logHandle = await fsp.open(logPath, 'a');

  // Ephemeral per-worker XDG_DATA_HOME so automated runs never flood the
  // user's main OpenCode session list. Saved provider credentials keep working
  // via a symlinked auth.json; XDG_CONFIG_HOME is untouched so global config
  // still loads. Opt out with --keep-opencode-sessions for debugging.
  let tmpDataHome = null;
  let childEnv = { ...process.env, OPENCODE_CONFIG_CONTENT: String(configContent || '{}') };
  if (!keepSessions) {
    tmpDataHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-worker-'));
    await fsp.mkdir(path.join(tmpDataHome, 'opencode'), { recursive: true });
    const realDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    try {
      await fsp.stat(path.join(realDataHome, 'opencode', 'auth.json'));
      await fsp.symlink(
        path.join(realDataHome, 'opencode', 'auth.json'),
        path.join(tmpDataHome, 'opencode', 'auth.json'),
      );
    } catch {
      // No saved credentials to link (or link failed); the worker still runs
      // isolated and can authenticate via env-provided credentials.
    }
    childEnv = { ...childEnv, XDG_DATA_HOME: tmpDataHome };
  }
  const cleanupTmpDataHome = async () => {
    if (tmpDataHome) {
      const dir = tmpDataHome;
      tmpDataHome = null;
      try {
        await fsp.rm(dir, { recursive: true, force: true });
      } catch {}
    }
  };

  let child = null;
  let timedOut = false;
  let finished = false;
  let killTimer = null;
  let safetyTimer = null;

  const writeExitFile = async (result) => {
    const payload =
      `${JSON.stringify({ pid: child?.pid ?? null, ...result, finishedAt: new Date().toISOString() })}\n`;
    await fsp.mkdir(path.dirname(exitFile), { recursive: true });
    const tmpPath = `${exitFile}.${process.pid}.tmp`;
    await fsp.writeFile(tmpPath, payload, 'utf8');
    await fsp.rename(tmpPath, exitFile);
  };

  const finish = async (result) => {
    if (finished) {
      return;
    }
    finished = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    if (killTimer) {
      clearTimeout(killTimer);
    }
    if (safetyTimer) {
      clearTimeout(safetyTimer);
    }
    try {
      await writeExitFile(result);
    } catch {}
    try {
      await cleanupTmpDataHome();
    } catch {}
    try {
      await logHandle.close();
    } catch {}
    process.exit(0);
  };

  const timeoutTimer = setTimeout(
    () => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 5000);
    },
    Math.max(1, Number(timeoutSec) || 0) * 1000,
  );

  child = spawn(command, args || [], {
    cwd,
    stdio: ['ignore', logHandle.fd, logHandle.fd],
    env: childEnv,
  });

  child.on('error', async (err) => {
    try {
      await logHandle.write(
        `\n!!!!! [${formatTimestamp()}] opencode spawn failed: ${err.message} (code=${err.code} bin=${command} cwd=${cwd})\n`,
      );
    } catch {}
    await finish({ code: 1, signal: null, timedOut: false, error: err.message });
  });

  child.on('close', async (code, signal) => {
    await finish({
      code: typeof code === 'number' ? code : 1,
      signal: signal || null,
      timedOut,
      error: timedOut ? `opencode run timed out after ${timeoutSec}s` : null,
    });
  });

  const terminateChild = () => {
    try {
      child.kill('SIGTERM');
    } catch {}
    killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, 5000);
    safetyTimer = setTimeout(
      () => {
        finish({ code: null, signal: 'SIGTERM', timedOut: false, error: 'wrapper terminated before child exited' });
      },
      15000,
    );
  };
  process.on('SIGTERM', terminateChild);
  process.on('SIGINT', terminateChild);
}

// Status & Dry-Run Formatting
// ---------------------------------------------------------------------------

export function formatStatusTable(state) {
  const prs = Object.values(state.prs || {});
  const headers = ['ID', 'STATUS', 'PR', 'ROUNDS', 'BRANCH', 'HEAD', 'WORKER', 'LAST ERROR'];
  const rows = prs.map((p) => [
    p.id,
    p.status,
    p.prNumber ? `#${p.prNumber}` : '-',
    String(p.reviewRounds ?? 0),
    p.branch,
    p.headSha ? p.headSha.slice(0, 7) : '-',
    p.workerPid ? `${p.workerKind || '?'}:${p.workerPid}` : '-',
    p.lastError ? p.lastError.replace(/\s+/g, ' ').slice(0, 60) : '-',
  ]);

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length)),
  );
  const fmtRow = (cols) => cols.map((c, i) => c.padEnd(widths[i])).join('  ');

  const counts = {};
  for (const p of prs) {
    counts[p.status] = (counts[p.status] || 0) + 1;
  }
  const summary = Object.entries(counts)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');

  return [
    `Slug: ${state.slug}  Repo: ${state.repo}  Updated: ${state.updatedAt || '-'}`,
    fmtRow(headers),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows.map(fmtRow),
    '',
    `Summary (${prs.length} total): ${summary || 'none'}`,
  ].join('\n');
}

function formatDryRunOutput({ opts, repoInfo, stateDir, dag, waves, planSlices }) {
  const maxFixSteps = opts.maxFixSteps ?? opts.maxSteps;
  const lines = [
    `=== DRY RUN: ${opts.slug} ===`,
    `Repo:          ${repoInfo.root} (${repoInfo.name})`,
    `State dir:     ${stateDir}`,
    `Worktree root: ${opts.worktreeRoot}`,
    `Settings:      concurrency=${opts.concurrency} maxReviewRounds=${opts.maxReviewRounds} maxCommentRounds=${opts.maxCommentRounds ?? DEFAULT_MAX_COMMENT_ROUNDS} pollIntervalSec=${opts.pollIntervalSec} maxSteps=${opts.maxSteps} maxFixSteps=${maxFixSteps} maxRebaseRounds=${opts.maxRebaseRounds ?? DEFAULT_MAX_REBASE_ROUNDS} keepOpencodeSessions=${opts.keepOpencodeSessions === true} timeoutSec=${opts.timeoutSec} until=${opts.until} autoMerge=${opts.autoMerge === true} mergeMethod=${opts.mergeMethod || DEFAULT_MERGE_METHOD} waitCi=${opts.waitCi !== false} keepDraft=${opts.keepDraft} (maxSteps 0 = uncapped; --timeout-sec is the safety cap)`,
    '',
    'Execution Waves:',
  ];

  waves.forEach((wave, idx) => {
    lines.push(
      `  Wave ${idx + 1}: ${wave
        .map((pr) => `${pr.id} [${pr.branch}]${pr.dependsOn.length ? ` <- (${pr.dependsOn.join(', ')})` : ''}`)
        .join(', ')}`,
    );
  });

  lines.push('', 'Prompts & Worker Configs:');
  for (const pr of dag) {
    const model = pr.model || opts.model || '';
    const effort = pr.effort || opts.effort || '';
    const baseBranch = pr.dependsOn.length === 1 ? `<${pr.dependsOn[0]} branch or main>` : pr.base || 'main';
    const depNotePaths = pr.dependsOn.map((depId) => path.join(stateDir, 'notes', `${depId}.md`));
    const ownNotePath = path.join(stateDir, 'notes', `${pr.id}.md`);
    const prompt = buildImplementPrompt({
      pr,
      planSlice: planSlices.get(pr.id),
      depNotePaths,
      ownNotePath,
      baseBranch,
    });
    const config = buildOpenCodeConfig({
      maxSteps: opts.maxSteps,
      model,
      modelOptionsEnv: process.env.ORCHESTRATOR_MODEL_OPTIONS || '',
    });

    lines.push(
      '',
      `--- PR: ${pr.id} (branch: ${pr.branch}, model: ${model || 'default'}${effort ? `#${effort}` : ''}) ---`,
      `OPENCODE_CONFIG_CONTENT=${JSON.stringify(config)}`,
      'Prompt:',
      prompt,
    );
  }

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Sleep Helper with AbortSignal
// ---------------------------------------------------------------------------

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Orchestrator Loop
// ---------------------------------------------------------------------------

export async function runOrchestrator({
  opts,
  dag,
  planSlices,
  repoInfo,
  stateDir,
  stateStore,
  gitMutex,
  log = createLogger(),
  deps = {},
}) {
  const dagById = new Map(dag.map((pr) => [pr.id, pr]));
  const notesDir = path.join(stateDir, 'notes');
  const logsDir = path.join(stateDir, 'logs');
  await fsp.mkdir(notesDir, { recursive: true });
  await fsp.mkdir(logsDir, { recursive: true });

  const activeChildren = deps.activeChildren || new Set();
  const activeWorkers = new Map(); // prId -> Promise
  const abortController = new AbortController();
  let shuttingDown = false;
  let shutdownSignal = null;

  const prepareWt = deps.prepareWorktree || prepareWorktree;
  const runWorker = deps.runOpenCodeWorker || runOpenCodeWorker;
  const getPrInfo = deps.fetchPrInfo || fetchPrInfo;
  const getPrReviews = deps.fetchPrReviews || fetchPrReviews;
  const getPrReviewComments = deps.fetchPrReviewComments || fetchPrReviewComments;
  const getWorkflowRuns = deps.fetchWorkflowRuns || fetchWorkflowRuns;
  const dispatchWorkflow = deps.triggerReviewWorkflow || triggerReviewWorkflow;
  const getPrDiff = deps.fetchPrDiff || fetchPrDiff;
  const checkConflicts = deps.hasWorktreeConflicts || hasWorktreeConflicts;
  const markReady = deps.markPrReady || markPrReady;
  const getPrMergeState = deps.fetchPrMergeState || fetchPrMergeState;
  const doMerge = deps.mergePr || mergePr;
  const findPrForBranch = deps.fetchAnyPrForBranch || fetchAnyPrForBranch;
  const getPrByNumber = deps.fetchPrByNumber || fetchPrByNumber;
  const getPrMergeability = deps.fetchPrMergeability || fetchPrMergeability;
  const execGit = deps.execGit || ((gitArgs, cwd) => runCmd('git', gitArgs, { cwd }));
  const getPrChecks = deps.fetchPrChecks || fetchPrChecks;
  const hasCommitsAhead =
    deps.hasCommitsAhead ||
    (async (wtPath, baseRef) => {
      const res = await runCmd('git', ['-C', wtPath, 'rev-list', '--count', `${baseRef}..HEAD`]);
      if (res.code !== 0) {
        return false;
      }
      return Number.parseInt(res.stdout.trim(), 10) > 0;
    });
  const getWorktreeHead =
    deps.getWorktreeHead ||
    (async (wtPath) => {
      const res = await runCmd('git', ['-C', wtPath, 'rev-parse', 'HEAD']);
      if (res.code !== 0) {
        throw new Error(`git rev-parse HEAD failed: ${res.stderr.trim()}`);
      }
      return res.stdout.trim();
    });

  function clearWorkerState(p) {
    p.workerPid = null;
    p.workerKind = null;
    p.workerExitFile = null;
    p.workerStartedAt = null;
    p.workerBaseSha = null;
  }

  async function markBlocked(prId, reason) {
    log('error', prId, `BLOCKED: ${reason}`);
    await stateStore.update((s) => {
      const p = s.prs[prId];
      p.status = 'blocked';
      p.lastError = reason;
      p.updatedAt = new Date().toISOString();
      p.finishedAt = p.updatedAt;
      clearWorkerState(p);
    });
  }

  // pr_opened -> awaiting_review: mark drafts ready via `gh pr ready`, refresh
  // headSha, and enter awaiting_review. Returns the refreshed headSha, or null
  // when shutting down. Throws on failure (caller marks the PR blocked).
  async function promotePrOpenedToAwaitingReview(pr, worktreePath) {
    const snap = stateStore.getSnapshot().prs[pr.id];
    const prNumber = snap?.prNumber;
    if (!prNumber) {
      throw new Error(`Cannot promote "${pr.id}" to awaiting_review without a PR number`);
    }
    let headSha = snap?.headSha || null;
    const freshInfo = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
    if (freshInfo?.headRefOid) {
      headSha = freshInfo.headRefOid;
    }
    const isDraft = freshInfo ? Boolean(freshInfo.isDraft) : null;
    if (isDraft && !opts.keepDraft) {
      log('info', pr.id, `Marking draft PR #${prNumber} ready for review`);
      await markReady(repoInfo.root, prNumber);
      const refreshed = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
      if (refreshed?.headRefOid) {
        headSha = refreshed.headRefOid;
      }
    }
    if (!headSha) {
      headSha = await getWorktreeHead(worktreePath);
    }
    if (shuttingDown) {
      return null;
    }
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = 'awaiting_review';
      p.prNumber = prNumber;
      p.headSha = headSha;
      p.triggeredReviewSha = null;
      p.lastError = null;
      p.updatedAt = new Date().toISOString();
    });
    return headSha;
  }

  // Shared post-worker finalizers. Each reads fresh state (adoption may
  // finalize long after launch), clears worker tracking on completion, and
  // treats a Unix signal (no exit code) as an interruption: reset to the
  // pre-worker state instead of blocking.
  async function finalizeImplementFlow(pr, res, worktreePath) {
    if (res.timedOut) {
      await markBlocked(pr.id, `Implementation worker timed out after ${opts.timeoutSec}s`);
      return;
    }
    if (res.code !== 0 && !res.signal) {
      await markBlocked(
        pr.id,
        `Implementation worker exited with code ${res.code}${res.error ? ` (${res.error})` : ''}`,
      );
      return;
    }
    if (res.signal) {
      log('warn', pr.id, `Implementation worker interrupted (${res.signal}); resetting to pending`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'pending';
        clearWorkerState(p);
        p.lastError = `Implementation worker interrupted (${res.signal}); will re-run`;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }

    if (await checkConflicts(worktreePath)) {
      await markBlocked(pr.id, 'Git merge/rebase conflict detected in worktree after implementation');
      return;
    }

    const prInfo = await getPrInfo(repoInfo.root, pr.branch);
    if (!prInfo || !prInfo.number) {
      await markBlocked(
        pr.id,
        `Worker exited 0 but no open PR found on GitHub for branch "${pr.branch}"`,
      );
      return;
    }

    // implementing -> pr_opened: worker exited 0 and the PR exists.
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = 'pr_opened';
      p.prNumber = prInfo.number;
      p.headSha = prInfo.headRefOid || p.headSha || null;
      p.triggeredReviewSha = null;
      p.lastError = null;
      p.updatedAt = new Date().toISOString();
      clearWorkerState(p);
    });
    const headSha = await promotePrOpenedToAwaitingReview(pr, worktreePath);
    if (!headSha) {
      return;
    }
    log('info', pr.id, `PR #${prInfo.number} awaiting review at ${headSha.slice(0, 7)}`);
  }

  async function finalizeFixFlow(pr, res, worktreePath) {
    const cur = stateStore.getSnapshot().prs[pr.id];
    if (res.timedOut) {
      await markBlocked(pr.id, `Fix worker round ${cur?.reviewRounds || 0} timed out after ${opts.timeoutSec}s`);
      return;
    }
    if (res.code !== 0 && !res.signal) {
      await markBlocked(
        pr.id,
        `Fix worker round ${cur?.reviewRounds || 0} exited with code ${res.code}${res.error ? ` (${res.error})` : ''}`,
      );
      return;
    }
    if (res.signal) {
      log('warn', pr.id, `Fix worker interrupted (${res.signal}); resuming review polling`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'awaiting_review';
        clearWorkerState(p);
        p.lastError = `Fix worker interrupted (${res.signal}); re-polling review state`;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }

    if (await checkConflicts(worktreePath)) {
      await markBlocked(pr.id, `Git conflict detected in worktree after fix round ${cur?.reviewRounds || 0}`);
      return;
    }

    const fresh = stateStore.getSnapshot().prs[pr.id];
    const prInfo = await getPrInfo(repoInfo.root, pr.branch);
    const newSha = prInfo?.headRefOid || (await getWorktreeHead(worktreePath));
    if (!newSha || newSha === fresh.headSha) {
      await markBlocked(
        pr.id,
        `Fix worker round ${fresh.reviewRounds || 0} exited 0 without pushing a new commit (head still ${fresh.headSha?.slice(0, 7)})`,
      );
      return;
    }

    log('info', pr.id, `Fix round ${fresh.reviewRounds || 0} pushed ${newSha.slice(0, 7)}; resuming review polling`);
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = 'awaiting_review';
      p.headSha = newSha;
      p.triggeredReviewSha = null;
      p.lastError = null;
      p.finishedAt = null;
      p.updatedAt = new Date().toISOString();
      clearWorkerState(p);
    });
  }

  async function finalizeCommentTriageFlow(pr, res, worktreePath) {
    const cur = stateStore.getSnapshot().prs[pr.id];
    const round = cur?.commentRounds || 0;
    if (res.timedOut) {
      await markBlocked(pr.id, `Comment-triage worker round ${round} timed out after ${opts.timeoutSec}s`);
      return;
    }
    if (res.code !== 0 && !res.signal) {
      await markBlocked(
        pr.id,
        `Comment-triage worker round ${round} exited with code ${res.code}${res.error ? ` (${res.error})` : ''}`,
      );
      return;
    }
    if (res.signal) {
      log('warn', pr.id, `Comment-triage worker interrupted (${res.signal}); resuming review polling`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'awaiting_review';
        clearWorkerState(p);
        p.lastError = `Comment-triage worker interrupted (${res.signal}); re-polling review state`;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }

    if (await checkConflicts(worktreePath)) {
      await markBlocked(pr.id, `Git conflict detected in worktree after comment-triage round ${round}`);
      return;
    }

    const fresh = stateStore.getSnapshot().prs[pr.id];
    const prInfo = await getPrInfo(repoInfo.root, pr.branch);
    const newSha = prInfo?.headRefOid || (await getWorktreeHead(worktreePath));
    if (!newSha) {
      await markBlocked(pr.id, `Comment-triage worker round ${round} left HEAD unreadable`);
      return;
    }
    if (newSha !== fresh.headSha) {
      log('info', pr.id, `Comment-triage round ${round} pushed ${newSha.slice(0, 7)}; resuming review polling`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'awaiting_review';
        p.headSha = newSha;
        p.triggeredReviewSha = null;
        p.lastError = null;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
        clearWorkerState(p);
      });
      return;
    }

    // Worker made no changes (no valid findings remained): advance straight to
    // ready_to_merge — never mark blocked for a clean no-op triage.
    log('info', pr.id, `Comment-triage round ${round} made no changes; advancing to ready_to_merge`);
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = 'ready_to_merge';
      p.lastError = null;
      p.updatedAt = new Date().toISOString();
      p.finishedAt = p.updatedAt;
      clearWorkerState(p);
    });
  }

  async function finalizeRebaseFlow(pr, res, worktreePath) {
    const cur = stateStore.getSnapshot().prs[pr.id];
    if (res.timedOut) {
      await markBlocked(pr.id, `Conflict-resolver worker round ${cur?.rebaseRounds || 0} timed out after ${opts.timeoutSec}s`);
      return;
    }
    if (res.code !== 0 && !res.signal) {
      await markBlocked(
        pr.id,
        `Conflict-resolver worker round ${cur?.rebaseRounds || 0} exited with code ${res.code}${res.error ? ` (${res.error})` : ''}`,
      );
      return;
    }
    if (res.signal) {
      log('warn', pr.id, `Conflict-resolver worker interrupted (${res.signal}); will retry merge recovery`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'ready_to_merge';
        p.mergeAttempted = false;
        clearWorkerState(p);
        p.lastError = `Conflict-resolver worker interrupted (${res.signal}); will retry merge recovery`;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }

    if (await checkConflicts(worktreePath)) {
      await markBlocked(pr.id, `Git conflict still present in worktree after rebase round ${cur?.rebaseRounds || 0}`);
      return;
    }

    const fresh = stateStore.getSnapshot().prs[pr.id];
    let newSha = '';
    try {
      const headRes = await execGit(['rev-parse', 'HEAD'], worktreePath);
      if (headRes.code === 0) {
        newSha = (headRes.stdout || '').trim();
      }
    } catch {
      newSha = '';
    }
    if (!newSha || newSha === fresh.headSha) {
      await markBlocked(
        pr.id,
        `Conflict-resolver worker round ${fresh.rebaseRounds || 0} exited 0 without pushing a new commit (head still ${fresh.headSha?.slice(0, 7)})`,
      );
      return;
    }

    log('info', pr.id, `Rebase round ${fresh.rebaseRounds || 0} pushed ${newSha.slice(0, 7)}; resuming review polling`);
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = 'awaiting_review';
      p.headSha = newSha;
      p.triggeredReviewSha = null;
      p.mergeAttempted = false;
      p.lastError = null;
      p.finishedAt = null;
      p.updatedAt = new Date().toISOString();
      clearWorkerState(p);
    });
  }

  // Dispatch an exit-file result to the finalizer matching the recorded kind.
  async function finalizeWorkerResult(pr, rawExit) {
    const res = normalizeExitResult(rawExit);
    try {
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st) {
        return;
      }
      const kind = st.workerKind || (st.status === 'implementing' ? 'implement' : 'fix');
      const worktreePath = st.worktreePath || path.join(opts.worktreeRoot, `${repoInfo.name}-${opts.slug}-${pr.id}`);
      if (kind === 'implement') {
        await finalizeImplementFlow(pr, res, worktreePath);
      } else if (kind === 'rebase') {
        await finalizeRebaseFlow(pr, res, worktreePath);
      } else if (kind === 'comment_triage') {
        await finalizeCommentTriageFlow(pr, res, worktreePath);
      } else {
        await finalizeFixFlow(pr, res, worktreePath);
      }
    } catch (err) {
      if (!shuttingDown) {
        await markBlocked(pr.id, err.message || String(err));
      }
    }
  }

  // Fallback when a tracked worker is gone with no exit file: re-check GitHub
  // for a landed PR, else reset to the pre-worker state so work resumes.
  async function resetInterruptedWorker(pr, reason) {
    const st = stateStore.getSnapshot().prs[pr.id];
    if (!st) {
      return;
    }
    const kind = st.workerKind || (st.status === 'implementing' ? 'implement' : 'fix');
    if (kind === 'implement') {
      let promoted = false;
      try {
        const info = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
        if (info && info.number) {
          const wt = st.worktreePath && fs.existsSync(st.worktreePath) ? st.worktreePath : null;
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = 'pr_opened';
            p.prNumber = info.number;
            p.headSha = info.headRefOid || p.headSha || null;
            p.triggeredReviewSha = null;
            p.lastError = null;
            p.updatedAt = new Date().toISOString();
          });
          if (wt) {
            const sha = await promotePrOpenedToAwaitingReview(pr, wt).catch(() => null);
            promoted = !!sha;
          }
        }
      } catch {
        promoted = false;
      }
      if (!promoted) {
        log('warn', pr.id, `Resetting interrupted implement worker: ${reason}`);
        await stateStore.update((s) => {
          const p = s.prs[pr.id];
          p.status = 'pending';
          clearWorkerState(p);
          p.lastError = reason;
          p.finishedAt = null;
          p.updatedAt = new Date().toISOString();
        });
      }
      return;
    }
    log('warn', pr.id, `Resetting interrupted ${kind} worker: ${reason}`);
    await stateStore.update((s) => {
      const p = s.prs[pr.id];
      p.status = kind === 'rebase' ? 'ready_to_merge' : 'awaiting_review';
      if (kind === 'rebase') {
        p.mergeAttempted = false;
      }
      clearWorkerState(p);
      p.lastError = reason;
      p.finishedAt = null;
      p.updatedAt = new Date().toISOString();
    });
  }

  // Adopt in-flight workers from a previous run: live ones join activeWorkers
  // (holding a concurrency slot) and finalize when their exit file lands;
  // finished ones finalize immediately; gone ones without an exit file reset.
  async function adoptInFlightWorkers() {
    const snap = stateStore.getSnapshot();
    const candidates = dag.filter((pr) => {
      const st = snap.prs[pr.id];
      if (!st) {
        return false;
      }
      if (st.status === 'implementing' || st.status === 'fixing') {
        return true;
      }
      return st.workerPid != null;
    });
    for (const pr of candidates) {
      if (shuttingDown) {
        return;
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st || (st.status !== 'implementing' && st.status !== 'fixing' && st.workerPid == null)) {
        continue;
      }
      const exitFile = st.workerExitFile || path.join(stateDir, 'runs', `${pr.id}.exit.json`);
      if (st.workerPid != null && isProcessAlive(st.workerPid)) {
        log('info', pr.id, `Adopting live ${st.workerKind || 'unknown'} worker (pid ${st.workerPid})`);
        const promise = watchWorkerExit(pr, exitFile, st.workerPid).finally(() => {
          activeWorkers.delete(pr.id);
        });
        activeWorkers.set(pr.id, promise);
        continue;
      }
      const exit = await readExitFile(exitFile);
      if (exit) {
        log('info', pr.id, `Finalizing finished worker from ${exitFile}`);
        await finalizeWorkerResult(pr, exit);
        continue;
      }
      await resetInterruptedWorker(pr, `tracked worker (pid ${st.workerPid ?? 'unknown'}) is gone with no exit file`);
    }
  }

  async function watchWorkerExit(pr, exitFile, pid) {
    for (;;) {
      if (shuttingDown) {
        return;
      }
      const exit = await readExitFile(exitFile);
      if (exit) {
        await finalizeWorkerResult(pr, exit);
        return;
      }
      if (!isProcessAlive(pid)) {
        await resetInterruptedWorker(pr, `adopted worker (pid ${pid}) exited without an exit file`);
        return;
      }
      await sleepAbortable(5000, abortController.signal);
    }
  }

  async function runImplementFlow(pr) {

    const ownNotePath = path.join(notesDir, `${pr.id}.md`);
    const logPath = path.join(logsDir, `${pr.id}.log`);
    const depNotePaths = pr.dependsOn.map((depId) => path.join(notesDir, `${depId}.md`));
    const workerKind = 'implement';
    const priorWorktreePath = stateStore.getSnapshot().prs[pr.id]?.worktreePath;

    try {
      const { worktreePath, baseBranch, baseRef, existed } = await prepareWt({
        repoRoot: repoInfo.root,
        repoName: repoInfo.name,
        slug: opts.slug,
        pr,
        dagById,
        worktreeRoot: opts.worktreeRoot,
        gitMutex,
      });

      // If resuming an interrupted run with an existing worktree and an open PR
      // that already has commits ahead of baseRef, skip re-running implementation.
      if (existed || Boolean(priorWorktreePath)) {
        const existingPr = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
        if (existingPr && existingPr.number && (await hasCommitsAhead(worktreePath, baseRef))) {
          const headSha = existingPr.headRefOid || (await getWorktreeHead(worktreePath));
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = 'pr_opened';
            p.worktreePath = worktreePath;
            p.prNumber = existingPr.number;
            p.headSha = headSha;
            p.triggeredReviewSha = null;
            p.lastError = null;
            p.startedAt = p.startedAt || new Date().toISOString();
            p.updatedAt = new Date().toISOString();
          });
          const refreshedSha = await promotePrOpenedToAwaitingReview(pr, worktreePath);
          if (!refreshedSha) {
            return;
          }
          log(
            'info',
            pr.id,
            `Found existing open PR #${existingPr.number} at ${refreshedSha.slice(0, 7)}; resuming directly in awaiting_review state`,
          );
          return;
        }
      }

      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'implementing';
        p.worktreePath = worktreePath;
        p.startedAt = p.startedAt || new Date().toISOString();
        p.updatedAt = new Date().toISOString();
        p.lastError = null;
      });

      const prompt = buildImplementPrompt({
        pr,
        planSlice: planSlices.get(pr.id),
        depNotePaths,
        ownNotePath,
        baseBranch,
      });

      log('info', pr.id, `Starting implementation worker in ${worktreePath} (log: ${logPath})`);
      const res = await runWorker({
        worktreePath,
        logPath,
        slug: opts.slug,
        prId: pr.id,
        model: pr.model || opts.model || '',
        effort: pr.effort || opts.effort || '',
        maxSteps: opts.maxSteps,
        timeoutSec: opts.timeoutSec,
        prompt,
        modelOptionsEnv: process.env.ORCHESTRATOR_MODEL_OPTIONS || '',
        activeChildren,
        runsDir: path.join(stateDir, 'runs'),
        signal: abortController.signal,
        keepOpencodeSessions: opts.keepOpencodeSessions === true,
        onLaunched: async ({ pid, exitFile }) => {
          const fresh = stateStore.getSnapshot().prs[pr.id];
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.workerPid = pid;
            p.workerKind = workerKind;
            p.workerExitFile = exitFile;
            p.workerStartedAt = new Date().toISOString();
            p.workerBaseSha = fresh?.headSha ?? null;
            p.updatedAt = new Date().toISOString();
          });
        },
      });

      if (shuttingDown) {
        return;
      }

      await finalizeImplementFlow(pr, res, worktreePath);
    } catch (err) {
      if (!shuttingDown) {
        await markBlocked(pr.id, err.message || String(err));
      }
    }
  }

  async function runFixFlow(pr, blockingReviews) {
    const snap = stateStore.getSnapshot();
    const prState = snap.prs[pr.id];
    const nextRound = (prState.reviewRounds || 0) + 1;
    const workerKind = 'fix';

    if (nextRound > opts.maxReviewRounds) {
      await markBlocked(
        pr.id,
        `Exhausted max review rounds (${opts.maxReviewRounds}) on PR #${prState.prNumber}`,
      );
      return;
    }

    const ownNotePath = path.join(notesDir, `${pr.id}.md`);
    const logPath = path.join(logsDir, `${pr.id}.log`);
    let worktreePath =
      prState.worktreePath || path.join(opts.worktreeRoot, `${repoInfo.name}-${opts.slug}-${pr.id}`);

    try {
      // The worktree may have been removed between runs (or never created on
      // this machine): re-create it before spawning the fix worker so
      // `opencode run` never fails with ENOENT on a missing cwd.
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        log('info', pr.id, `Worktree missing at ${worktreePath || '(unset)'}; re-creating before fix round ${nextRound}`);
        const prepared = await prepareWt({
          repoRoot: repoInfo.root,
          repoName: repoInfo.name,
          slug: opts.slug,
          pr,
          dagById,
          worktreeRoot: opts.worktreeRoot,
          gitMutex,
        });
        worktreePath = prepared.worktreePath;
        await stateStore.update((s) => {
          const p = s.prs[pr.id];
          p.worktreePath = worktreePath;
          p.updatedAt = new Date().toISOString();
        });
      }

      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'fixing';
        p.reviewRounds = nextRound;
        p.updatedAt = new Date().toISOString();
        p.lastError = null;
      });

      const commentsByReviewId = new Map();
      for (const r of blockingReviews) {
        if (r.id != null) {
          try {
            const inlineComments = await getPrReviewComments(repoInfo.root, prState.prNumber, r.id);
            if (Array.isArray(inlineComments) && inlineComments.length > 0) {
              commentsByReviewId.set(r.id, inlineComments);
            }
          } catch (err) {
            log('warn', pr.id, `Could not fetch inline comments for review ${r.id}: ${err.message}`);
          }
        }
      }

      const reviewBody = formatBlockingReviewFeedback(blockingReviews, commentsByReviewId);

      const prDiff = await getPrDiff(repoInfo.root, prState.prNumber);
      const prompt = buildFixPrompt({
        pr,
        prNumber: prState.prNumber,
        reviewBody,
        prDiff,
        ownNotePath,
        round: nextRound,
        maxRounds: opts.maxReviewRounds,
      });

      log(
        'info',
        pr.id,
        `Starting fresh fix worker (round ${nextRound}/${opts.maxReviewRounds}) for PR #${prState.prNumber}`,
      );
      const res = await runWorker({
        worktreePath,
        logPath,
        slug: opts.slug,
        prId: pr.id,
        model: pr.model || opts.model || '',
        effort: pr.effort || opts.effort || '',
        maxSteps: opts.maxFixSteps ?? opts.maxSteps,
        timeoutSec: opts.timeoutSec,
        prompt,
        modelOptionsEnv: process.env.ORCHESTRATOR_MODEL_OPTIONS || '',
        activeChildren,
        runsDir: path.join(stateDir, 'runs'),
        signal: abortController.signal,
        keepOpencodeSessions: opts.keepOpencodeSessions === true,
        onLaunched: async ({ pid, exitFile }) => {
          const fresh = stateStore.getSnapshot().prs[pr.id];
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.workerPid = pid;
            p.workerKind = workerKind;
            p.workerExitFile = exitFile;
            p.workerStartedAt = new Date().toISOString();
            p.workerBaseSha = fresh?.headSha ?? null;
            p.updatedAt = new Date().toISOString();
          });
        },
      });

      if (shuttingDown) {
        return;
      }

      await finalizeFixFlow(pr, res, worktreePath);
    } catch (err) {
      if (!shuttingDown) {
        await markBlocked(pr.id, err.message || String(err));
      }
    }
  }

  async function runCommentTriageFlow(pr, commentReviews) {
    const maxCommentRounds = opts.maxCommentRounds ?? DEFAULT_MAX_COMMENT_ROUNDS;
    const snap = stateStore.getSnapshot();
    const prState = snap.prs[pr.id];
    const nextRound = (prState.commentRounds || 0) + 1;
    const workerKind = 'comment_triage';

    if ((prState.commentRounds || 0) >= maxCommentRounds) {
      return;
    }

    const ownNotePath = path.join(notesDir, `${pr.id}.md`);
    const logPath = path.join(logsDir, `${pr.id}.log`);
    let worktreePath =
      prState.worktreePath || path.join(opts.worktreeRoot, `${repoInfo.name}-${opts.slug}-${pr.id}`);

    try {
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        log('info', pr.id, `Worktree missing at ${worktreePath || '(unset)'}; re-creating before comment-triage round ${nextRound}`);
        const prepared = await prepareWt({
          repoRoot: repoInfo.root,
          repoName: repoInfo.name,
          slug: opts.slug,
          pr,
          dagById,
          worktreeRoot: opts.worktreeRoot,
          gitMutex,
        });
        worktreePath = prepared.worktreePath;
        await stateStore.update((s) => {
          const p = s.prs[pr.id];
          p.worktreePath = worktreePath;
          p.updatedAt = new Date().toISOString();
        });
      }

      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'fixing';
        p.commentRounds = nextRound;
        p.updatedAt = new Date().toISOString();
        p.lastError = null;
      });

      const commentsByReviewId = new Map();
      for (const r of commentReviews || []) {
        if (r.id != null) {
          try {
            const inlineComments = await getPrReviewComments(repoInfo.root, prState.prNumber, r.id);
            if (Array.isArray(inlineComments) && inlineComments.length > 0) {
              commentsByReviewId.set(r.id, inlineComments);
            }
          } catch (err) {
            log('warn', pr.id, `Could not fetch inline comments for review ${r.id}: ${err.message}`);
          }
        }
      }

      const reviewBody = formatBlockingReviewFeedback(commentReviews || [], commentsByReviewId);

      const prDiff = await getPrDiff(repoInfo.root, prState.prNumber);
      const prompt = buildCommentTriagePrompt({
        pr,
        prNumber: prState.prNumber,
        reviewBody,
        prDiff,
        ownNotePath,
        round: nextRound,
        maxRounds: maxCommentRounds,
      });

      log(
        'info',
        pr.id,
        `Starting comment-triage worker (round ${nextRound}/${maxCommentRounds}) for PR #${prState.prNumber}`,
      );
      const res = await runWorker({
        worktreePath,
        logPath,
        slug: opts.slug,
        prId: pr.id,
        model: pr.model || opts.model || '',
        effort: pr.effort || opts.effort || '',
        maxSteps: opts.maxFixSteps ?? opts.maxSteps,
        timeoutSec: opts.timeoutSec,
        prompt,
        modelOptionsEnv: process.env.ORCHESTRATOR_MODEL_OPTIONS || '',
        activeChildren,
        runsDir: path.join(stateDir, 'runs'),
        signal: abortController.signal,
        keepOpencodeSessions: opts.keepOpencodeSessions === true,
        onLaunched: async ({ pid, exitFile }) => {
          const fresh = stateStore.getSnapshot().prs[pr.id];
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.workerPid = pid;
            p.workerKind = workerKind;
            p.workerExitFile = exitFile;
            p.workerStartedAt = new Date().toISOString();
            p.workerBaseSha = fresh?.headSha ?? null;
            p.updatedAt = new Date().toISOString();
          });
        },
      });

      if (shuttingDown) {
        return;
      }

      await finalizeCommentTriageFlow(pr, res, worktreePath);
    } catch (err) {
      if (!shuttingDown) {
        await markBlocked(pr.id, err.message || String(err));
      }
    }
  }

  const workflowConfig =
    deps.fetchWorkflowRuns && opts.workflow && String(opts.workflow).toLowerCase() !== 'none'
      ? { enabled: true, workflow: opts.workflow, reason: 'injected' }
      : resolveReviewWorkflow(repoInfo.root, opts.workflow);
  let workflowEnabled = workflowConfig.enabled;
  if (!workflowEnabled) {
    log('info', 'orchestrator', `Review workflow polling skipped: ${workflowConfig.reason}`);
  }

  function startFixFlow(pr, blockingReviews) {
    const st = stateStore.getSnapshot().prs[pr.id];
    if ((st?.reviewRounds || 0) >= opts.maxReviewRounds) {
      return markBlocked(
        pr.id,
        `Exhausted max review rounds (${opts.maxReviewRounds}) on PR #${st?.prNumber}`,
      );
    }
    if (activeWorkers.size >= opts.concurrency) {
      return Promise.resolve();
    }
    const promise = runFixFlow(pr, blockingReviews).finally(() => {
      activeWorkers.delete(pr.id);
    });
    activeWorkers.set(pr.id, promise);
    // Fire-and-forget: do not return the promise, so pollAwaitingReviewPrs()
    // moves on to other PRs instead of awaiting this fix worker (mirrors
    // dispatchReadyPrs for implement workers; runFixFlow already records its
    // own failures via markBlocked).
  }

  function startCommentTriageFlow(pr, commentReviews) {
    const maxCommentRounds = opts.maxCommentRounds ?? DEFAULT_MAX_COMMENT_ROUNDS;
    const st = stateStore.getSnapshot().prs[pr.id];
    if ((st?.commentRounds || 0) >= maxCommentRounds) {
      return Promise.resolve();
    }
    if (activeWorkers.size >= opts.concurrency) {
      return Promise.resolve();
    }
    const promise = runCommentTriageFlow(pr, commentReviews).finally(() => {
      activeWorkers.delete(pr.id);
    });
    activeWorkers.set(pr.id, promise);
    // Fire-and-forget like startFixFlow: the poll loop keeps polling other PRs
    // while this non-blocking triage worker runs.
  }

  async function pollAwaitingReviewPrs() {
    const snap = stateStore.getSnapshot();
    const awaiting = dag.filter(
      (pr) => snap.prs[pr.id]?.status === 'awaiting_review' && !activeWorkers.has(pr.id),
    );

    for (const pr of awaiting) {
      if (shuttingDown) {
        return;
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st || st.status !== 'awaiting_review' || !st.prNumber) {
        continue;
      }

      try {
        // An `awaiting_review` PR that is somehow still a draft cannot trigger
        // review workflows — mark it ready first so `ready_for_review` fires.
        let freshIsDraft = null;
        try {
          const freshInfo = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
          if (freshInfo) {
            freshIsDraft = Boolean(freshInfo.isDraft);
            if (freshInfo.headRefOid && freshInfo.headRefOid !== st.headSha) {
              await stateStore.update((s) => {
                const p = s.prs[pr.id];
                p.headSha = freshInfo.headRefOid;
                p.triggeredReviewSha = null;
                p.updatedAt = new Date().toISOString();
              });
            }
          }
          if (freshIsDraft && !opts.keepDraft) {
            log('info', pr.id, `Marking draft PR #${st.prNumber} ready for review`);
            await markReady(repoInfo.root, st.prNumber);
            freshIsDraft = false;
            const refreshed = await getPrInfo(repoInfo.root, pr.branch).catch(() => null);
            if (refreshed?.headRefOid) {
              await stateStore.update((s) => {
                const p = s.prs[pr.id];
                p.headSha = refreshed.headRefOid;
                p.triggeredReviewSha = null;
                p.updatedAt = new Date().toISOString();
              });
            }
          }
        } catch (err) {
          log('warn', pr.id, `Could not mark draft PR ready (will retry next cycle): ${err.message}`);
        }
        const reviewsPromise = getPrReviews(repoInfo.root, st.prNumber);
        const runsPromise = workflowEnabled
          ? getWorkflowRuns(repoInfo.root, workflowConfig.workflow, pr.branch).catch((err) => {
              if (/could not find any workflows|not found|404/i.test(err.message || '')) {
                workflowEnabled = false;
                log(
                  'info',
                  'orchestrator',
                  `Review workflow "${workflowConfig.workflow}" not found on GitHub; switching to PR-review-only polling`,
                );
                return [];
              }
              throw err;
            })
          : Promise.resolve([]);
        const [reviews, runs] = await Promise.all([reviewsPromise, runsPromise]);

        const cur = stateStore.getSnapshot().prs[pr.id];
        const updatedMs = Date.parse(cur?.updatedAt || st.updatedAt || 0) || 0;
        const sincePushMs = updatedMs ? Date.now() - updatedMs : Infinity;
        const maxCommentRounds = opts.maxCommentRounds ?? DEFAULT_MAX_COMMENT_ROUNDS;
        let decision = evaluateReviewState({
          headSha: cur?.headSha || st.headSha,
          reviews,
          workflowRuns: runs,
          workflowEnabled,
          triggeredReviewSha: cur?.triggeredReviewSha ?? st.triggeredReviewSha,
          sincePushMs,
          commentRounds: cur?.commentRounds || 0,
          maxCommentRounds,
          inlineComments: [],
        });

        // Inline-only findings: a COMMENTED review with an empty body can still
        // carry inline comments. When the body-only decision is merge-ready for
        // lack of findings, fetch inline comments once and re-evaluate.
        if (
          decision.action === 'ready_to_merge' &&
          decision.verdict === 'COMMENT' &&
          /no comment findings/i.test(decision.reason || '') &&
          (cur?.commentRounds || 0) < maxCommentRounds
        ) {
          try {
            const headForInline = cur?.headSha || st.headSha;
            const shaCommentReviews = (reviews || []).filter((r) => {
              const commitId = r.commit_id || r.commit?.oid;
              const stateUpper = String(r.state || '').toUpperCase();
              return (
                commitId === headForInline &&
                (stateUpper === 'COMMENTED' || stateUpper === 'COMMENT')
              );
            });
            if (shaCommentReviews.length > 0) {
              const flatInline = [];
              for (const r of shaCommentReviews) {
                if (r.id == null) {
                  continue;
                }
                try {
                  const inline = await getPrReviewComments(repoInfo.root, st.prNumber, r.id);
                  if (Array.isArray(inline) && inline.length > 0) {
                    flatInline.push(...inline);
                  }
                } catch {
                  // Ignore per-review inline fetch failures; body-only decision stands.
                }
              }
              if (flatInline.some((c) => String(c?.body || '').trim())) {
                decision = evaluateReviewState({
                  headSha: cur?.headSha || st.headSha,
                  reviews,
                  workflowRuns: runs,
                  workflowEnabled,
                  triggeredReviewSha: cur?.triggeredReviewSha ?? st.triggeredReviewSha,
                  sincePushMs,
                  commentRounds: cur?.commentRounds || 0,
                  maxCommentRounds,
                  inlineComments: flatInline,
                });
              }
            }
          } catch {
            // Keep the body-only decision on inline fetch failure.
          }
        }

        if (decision.action === 'done' || decision.action === 'ready_to_merge') {
          // awaiting_review -> ready_to_merge requires: non-draft (unless
          // --keep-draft), completed AI review with no CHANGES_REQUESTED, and
          // required CI checks passing (when --wait-ci).
          if (freshIsDraft && !opts.keepDraft) {
            log('info', pr.id, `Polling PR #${st.prNumber}: still draft; waiting for ready_for_review`);
            continue;
          }
          if (opts.waitCi !== false) {
            const ci = evaluateCiChecks(await getPrChecks(repoInfo.root, st.prNumber));
            if (!ci.passing) {
              if (ci.failing.length > 0) {
                log('warn', pr.id, `CI failing on PR #${st.prNumber}: ${ci.reason}`);
                const ciReviews = ci.failing.map((f) => ({
                  state: 'FAILURE',
                  body: `CI check "${f.name}" reported ${f.state}`,
                  user: { login: 'ci' },
                }));
                await startFixFlow(pr, ciReviews);
              } else {
                log('info', pr.id, `Polling PR #${st.prNumber}: ${ci.reason}`);
              }
              continue;
            }
          }
          log('info', pr.id, `READY_TO_MERGE (${decision.verdict}): ${decision.reason}`);
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = 'ready_to_merge';
            p.lastError = null;
            p.updatedAt = new Date().toISOString();
            p.finishedAt = p.updatedAt;
          });
        } else if (decision.action === 'trigger_workflow' && workflowEnabled) {
          log('info', pr.id, `${decision.reason}`);
          await dispatchWorkflow(repoInfo.root, workflowConfig.workflow, st.prNumber, pr.branch);
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.triggeredReviewSha = cur?.headSha || st.headSha;
            p.updatedAt = new Date().toISOString();
          });
        } else if (decision.action === 'request_changes') {
          log('warn', pr.id, `Changes requested on PR #${st.prNumber}: ${decision.reason}`);
          await startFixFlow(pr, decision.blockingReviews);
        } else if (decision.action === 'comment_triage') {
          log('info', pr.id, `Non-blocking comments on PR #${st.prNumber}: ${decision.reason}`);
          await startCommentTriageFlow(pr, decision.commentReviews || []);
        } else if (decision.action === 'blocked') {
          await markBlocked(pr.id, decision.reason);
        } else {
          log('info', pr.id, `Polling PR #${st.prNumber}: ${decision.reason}`);
        }
      } catch (err) {
        log('warn', pr.id, `Poll error (will retry next cycle): ${err.message}`);
      }
    }
  }

  // Ensure the PR has a worktree on disk for git recovery, re-creating it
  // via prepareWorktree when missing (same as the fix flow).
  async function ensurePrWorktree(pr) {
    const snap = stateStore.getSnapshot();
    let worktreePath = snap.prs[pr.id]?.worktreePath;
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      log('info', pr.id, `Worktree missing at ${worktreePath || '(unset)'}; re-creating for rebase recovery`);
      const prepared = await prepareWt({
        repoRoot: repoInfo.root,
        repoName: repoInfo.name,
        slug: opts.slug,
        pr,
        dagById,
        worktreeRoot: opts.worktreeRoot,
        gitMutex,
      });
      worktreePath = prepared.worktreePath;
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.worktreePath = worktreePath;
        p.updatedAt = new Date().toISOString();
      });
    }
    return worktreePath;
  }

  async function fetchOriginUnderLock() {
    const res = await gitMutex.withLock(async () => execGit(['fetch', 'origin', '--prune'], repoInfo.root));
    if (res.code !== 0) {
      throw new BlockedError(`git fetch origin failed: ${(res.stderr || '').trim()}`);
    }
  }

  // Recoverable path for CONFLICTING/BEHIND/DIRTY (or a matching merge
  // failure): zero-token clean rebase first, else a capped resolver worker.
  // Updates state (awaiting_review / fixing / blocked) and never throws past
  // markBlocked. Always clears mergeAttempted on non-blocked outcomes so the
  // merge is retried once the PR is ready again.
  async function recoverUnmergeablePr(pr) {
    const baseBranch = pr.base || (await getDefaultMainBranch(repoInfo.root));
    const baseRef = `origin/${baseBranch}`;
    let worktreePath;
    try {
      worktreePath = await ensurePrWorktree(pr);
      await fetchOriginUnderLock();
    } catch (err) {
      await markBlocked(pr.id, err.message || String(err));
      return;
    }

    let rebaseRes;
    try {
      rebaseRes = await execGit(['rebase', baseRef], worktreePath);
    } catch (err) {
      await markBlocked(pr.id, `git rebase ${baseRef} failed to run: ${err.message || err}`);
      return;
    }

    if (rebaseRes.code === 0) {
      const pushRes = await execGit(['push', '--force-with-lease', 'origin', pr.branch], worktreePath).catch(
        (err) => ({ code: 1, stdout: '', stderr: String(err?.message || err) }),
      );
      if (pushRes.code !== 0) {
        await markBlocked(pr.id, `git push --force-with-lease origin ${pr.branch} failed: ${(pushRes.stderr || '').trim()}`);
        return;
      }
      let newHead = '';
      try {
        const headRes = await execGit(['rev-parse', 'HEAD'], worktreePath);
        if (headRes.code === 0) {
          newHead = (headRes.stdout || '').trim();
        }
      } catch {
        newHead = '';
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!newHead) {
        await markBlocked(pr.id, `Clean rebase onto ${baseRef} pushed but HEAD is unreadable`);
        return;
      }
      if (newHead === st.headSha) {
        await markBlocked(
          pr.id,
          `Auto-merge still failing after no-op rebase onto ${baseRef} (head still ${st.headSha?.slice(0, 7)}); manual intervention needed`,
        );
        return;
      }
      log('info', pr.id, `Clean rebase onto ${baseRef} pushed ${newHead.slice(0, 7)}; resuming review polling`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'awaiting_review';
        p.headSha = newHead;
        p.triggeredReviewSha = null;
        p.mergeAttempted = false;
        p.lastError = null;
        p.finishedAt = null;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }

    // Conflicts: abort immediately so the worktree is left clean.
    await execGit(['rebase', '--abort'], worktreePath).catch(() => {});
    const cur = stateStore.getSnapshot().prs[pr.id];
    if (opts.maxRebaseRounds <= 0) {
      await markBlocked(
        pr.id,
        `Rebase conflict on PR #${cur?.prNumber} onto ${baseRef} (automatic conflict resolution disabled: --max-rebase-rounds 0)`,
      );
      return;
    }
    if ((cur?.rebaseRounds || 0) >= opts.maxRebaseRounds) {
      await markBlocked(pr.id, `Exhausted max rebase rounds (${opts.maxRebaseRounds}) on PR #${cur?.prNumber}`);
      return;
    }
    if (activeWorkers.size >= opts.concurrency) {
      log('info', pr.id, `Rebase conflict on PR #${cur?.prNumber}; at concurrency limit, will retry next cycle`);
      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.mergeAttempted = false;
        p.updatedAt = new Date().toISOString();
      });
      return;
    }
    const promise = runRebaseFixFlow(pr, baseBranch).finally(() => {
      activeWorkers.delete(pr.id);
    });
    activeWorkers.set(pr.id, promise);
    // Fire-and-forget (mirrors startFixFlow): the poll loop must keep polling
    // other PRs instead of awaiting this resolver worker.
  }

  async function runRebaseFixFlow(pr, baseBranch) {
    const snap = stateStore.getSnapshot();
    const prState = snap.prs[pr.id];
    const nextRound = (prState.rebaseRounds || 0) + 1;
    const workerKind = 'rebase';

    const ownNotePath = path.join(notesDir, `${pr.id}.md`);
    const logPath = path.join(logsDir, `${pr.id}.log`);
    let worktreePath =
      prState.worktreePath || path.join(opts.worktreeRoot, `${repoInfo.name}-${opts.slug}-${pr.id}`);

    try {
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        worktreePath = await ensurePrWorktree(pr);
      }

      await stateStore.update((s) => {
        const p = s.prs[pr.id];
        p.status = 'fixing';
        p.rebaseRounds = nextRound;
        p.mergeAttempted = false;
        p.updatedAt = new Date().toISOString();
        p.lastError = null;
      });

      const prompt = buildRebasePrompt({
        pr,
        prNumber: prState.prNumber,
        baseBranch,
        ownNotePath,
        round: nextRound,
        maxRounds: opts.maxRebaseRounds,
      });

      log(
        'info',
        pr.id,
        `Starting conflict-resolver worker (round ${nextRound}/${opts.maxRebaseRounds}) for PR #${prState.prNumber}`,
      );
      const res = await runWorker({
        worktreePath,
        logPath,
        slug: opts.slug,
        prId: pr.id,
        model: pr.model || opts.model || '',
        effort: pr.effort || opts.effort || '',
        maxSteps: opts.maxSteps,
        timeoutSec: opts.timeoutSec,
        prompt,
        modelOptionsEnv: process.env.ORCHESTRATOR_MODEL_OPTIONS || '',
        activeChildren,
        runsDir: path.join(stateDir, 'runs'),
        signal: abortController.signal,
        keepOpencodeSessions: opts.keepOpencodeSessions === true,
        onLaunched: async ({ pid, exitFile }) => {
          const fresh = stateStore.getSnapshot().prs[pr.id];
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.workerPid = pid;
            p.workerKind = workerKind;
            p.workerExitFile = exitFile;
            p.workerStartedAt = new Date().toISOString();
            p.workerBaseSha = fresh?.headSha ?? null;
            p.updatedAt = new Date().toISOString();
          });
        },
      });

      if (shuttingDown) {
        return;
      }

      await finalizeRebaseFlow(pr, res, worktreePath);
    } catch (err) {
      if (!shuttingDown) {
        await markBlocked(pr.id, err.message || String(err));
      }
    }
  }

  async function pollMergedPrs() {
    const snap = stateStore.getSnapshot();
    const candidates = dag.filter((pr) => snap.prs[pr.id]?.status === 'ready_to_merge');
    for (const pr of candidates) {
      if (shuttingDown) {
        return;
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st || st.status !== 'ready_to_merge' || !st.prNumber) {
        continue;
      }
      try {
        const mergeState = await getPrMergeState(repoInfo.root, st.prNumber).catch(() => null);
        if (mergeState === 'MERGED') {
          log('info', pr.id, `PR #${st.prNumber} merged`);
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = 'merged';
            p.lastError = null;
            p.updatedAt = new Date().toISOString();
            p.finishedAt = p.updatedAt;
          });
          continue;
        }
        // Opt-in auto-merge: recover from CONFLICTING/BEHIND/DIRTY before merging,
        // and classify merge failures so only non-recoverable ones block immediately.
        if (opts.autoMerge === true && !st.mergeAttempted) {
          const mergeability = await getPrMergeability(repoInfo.root, st.prNumber).catch(() => null);
          if (classifyUnmergeable(mergeability)) {
            log(
              'info',
              pr.id,
              `PR #${st.prNumber} is ${mergeability.mergeable}/${mergeability.mergeStateStatus}; rebasing before merge`,
            );
            await recoverUnmergeablePr(pr);
            continue;
          }
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.mergeAttempted = true;
            p.updatedAt = new Date().toISOString();
          });
          const method = opts.mergeMethod || DEFAULT_MERGE_METHOD;
          log('info', pr.id, `Auto-merging PR #${st.prNumber} (gh pr merge --${method} --delete-branch)`);
          try {
            await doMerge(repoInfo.root, st.prNumber, method);
          } catch (mergeErr) {
            if (isRecoverableMergeError(mergeErr)) {
              log('info', pr.id, `Auto-merge hit a recoverable error; rebasing before retry`);
              await recoverUnmergeablePr(pr);
            } else {
              await markBlocked(pr.id, `Auto-merge failed for PR #${st.prNumber}: ${mergeErr.message || mergeErr}`);
            }
            continue;
          }
          const afterMergeState = await getPrMergeState(repoInfo.root, st.prNumber).catch(() => null);
          if (afterMergeState === 'MERGED') {
            log('info', pr.id, `PR #${st.prNumber} auto-merged`);
            await stateStore.update((s) => {
              const p = s.prs[pr.id];
              p.status = 'merged';
              p.lastError = null;
              p.updatedAt = new Date().toISOString();
              p.finishedAt = p.updatedAt;
            });
          } else {
            log('info', pr.id, `PR #${st.prNumber} merge accepted; waiting for MERGED state`);
          }
        }
      } catch (err) {
        log('warn', pr.id, `Poll error (will retry next cycle): ${err.message}`);
      }
    }
  }

  // Startup reconciliation: a pending PR that already exists on GitHub skips
  // implementation entirely (MERGED -> merged; OPEN -> awaiting_review, or
  // pr_opened for drafts so the draft-ready promotion still runs).
  async function reconcilePendingPrsWithGitHub() {
    for (const pr of dag) {
      if (shuttingDown) {
        return;
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st || st.status !== 'pending') {
        continue;
      }
      try {
        let info = null;
        if (st.prNumber) {
          const byNumber = await getPrByNumber(repoInfo.root, st.prNumber).catch(() => null);
          if (byNumber && ['OPEN', 'MERGED'].includes(String(byNumber.state || '').toUpperCase())) {
            const headRef = byNumber.headRefName || null;
            if (!headRef || headRef === pr.branch) {
              info = byNumber;
            } else {
              log('warn', pr.id, `Ignoring dag prNumber ${st.prNumber}: PR targets "${headRef}", not "${pr.branch}"`);
            }
          }
        }
        if (!info) {
          info = await findPrForBranch(repoInfo.root, pr.branch).catch(() => null);
        }
        if (!info) {
          continue;
        }
        const prState = String(info.state || '').toUpperCase();
        if (prState === 'MERGED') {
          log('info', pr.id, `PR #${info.number} already merged on GitHub; skipping implementation`);
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = 'merged';
            p.prNumber = info.number;
            p.headSha = info.headRefOid || p.headSha;
            p.lastError = null;
            p.updatedAt = new Date().toISOString();
            p.finishedAt = p.updatedAt;
          });
        } else if (prState === 'OPEN') {
          const next = info.isDraft ? 'pr_opened' : 'awaiting_review';
          log('info', pr.id, `Found existing ${info.isDraft ? 'draft ' : ''}PR #${info.number} on GitHub; skipping implementation`);
          await stateStore.update((s) => {
            const p = s.prs[pr.id];
            p.status = next;
            p.prNumber = info.number;
            p.headSha = info.headRefOid || p.headSha;
            p.triggeredReviewSha = null;
            p.lastError = null;
            p.updatedAt = new Date().toISOString();
          });
        }
        // CLOSED-unmerged (or anything else): leave pending so a worker implements it.
      } catch (err) {
        log('warn', pr.id, `GitHub reconciliation failed (will implement normally): ${err.message}`);
      }
    }
  }

  // Advance reconciled draft PRs (pr_opened with no implement run) into review polling.
  async function promotePrOpenedPrs() {
    const snap = stateStore.getSnapshot();
    const candidates = dag.filter(
      (pr) => snap.prs[pr.id]?.status === 'pr_opened' && !activeWorkers.has(pr.id),
    );
    for (const pr of candidates) {
      if (shuttingDown) {
        return;
      }
      const st = stateStore.getSnapshot().prs[pr.id];
      if (!st || st.status !== 'pr_opened' || !st.prNumber) {
        continue;
      }
      try {
        const worktreePath =
          st.worktreePath || path.join(opts.worktreeRoot, `${repoInfo.name}-${opts.slug}-${pr.id}`);
        const headSha = await promotePrOpenedToAwaitingReview(pr, worktreePath);
        if (headSha) {
          log('info', pr.id, `Existing PR #${st.prNumber} entering review polling at ${headSha.slice(0, 7)}`);
        }
      } catch (err) {
        if (!shuttingDown) {
          await markBlocked(pr.id, err.message || String(err));
        }
      }
    }
  }


  function dispatchReadyPrs() {
    if (shuttingDown) {
      return;
    }
    const snap = stateStore.getSnapshot();
    const ready = getReadyPrs(dag, snap.prs).filter((pr) => !activeWorkers.has(pr.id));
    for (const pr of ready) {
      if (activeWorkers.size >= opts.concurrency) {
        break;
      }
      const promise = runImplementFlow(pr).finally(() => {
        activeWorkers.delete(pr.id);
      });
      activeWorkers.set(pr.id, promise);
    }
  }

  let detachRequested = false;
  let detachedWorkerCount = 0;
  const killWorkerTree = (pid, signal) => {
    try {
      // Negative pid targets the detached wrapper's process group.
      process.kill(-pid, signal);
    } catch {
      try {
        if (pid) {
          process.kill(pid, signal);
        }
      } catch {
        // already gone
      }
    }
  };
  const killTrackedWorkers = (signal) => {
    const snapNow = stateStore.getSnapshot();
    for (const prId of activeWorkers.keys()) {
      const pid = snapNow.prs[prId]?.workerPid;
      if (pid) {
        killWorkerTree(pid, signal);
      }
    }
  };

  const handleSignal = (sig) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    shutdownSignal = sig;
    abortController.abort();
    if (sig === 'SIGUSR1') {
      detachRequested = true;
      detachedWorkerCount = activeWorkers.size;
      log(
        'warn',
        'orchestrator',
        `Received SIGUSR1; detaching with ${detachedWorkerCount} active worker(s) (workers keep running)`,
      );
      return;
    }
    log('warn', 'orchestrator', `Received ${sig}; stopping new dispatches and terminating active workers...`);
    for (const child of activeChildren) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    killTrackedWorkers('SIGTERM');
    const forceKill = setTimeout(() => {
      for (const child of activeChildren) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      killTrackedWorkers('SIGKILL');
    }, 5000);
    forceKill.unref();
  };

  if (!deps.disableSignalHandlers) {
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);
    process.on('SIGUSR1', handleSignal);
  }

  try {
    // Skip implementation for PRs GitHub already knows about.
    await reconcilePendingPrsWithGitHub();

    // Adopt workers left running by a previous orchestrator process.
    await adoptInFlightWorkers();

    while (!shuttingDown) {
      dispatchReadyPrs();
      await promotePrOpenedPrs();
      await pollAwaitingReviewPrs();
      await pollMergedPrs();
      // Re-dispatch immediately in case a PR just reached its target and unlocked dependents.
      dispatchReadyPrs();

      const snap = stateStore.getSnapshot();
      const allStates = Object.values(snap.prs);
      const pendingWork = allStates.some((p) =>
        ['implementing', 'pr_opened', 'fixing', 'awaiting_review'].includes(p.status) ||
        (opts.until === 'merged' && p.status === 'ready_to_merge'),
      );
      const readyNow = getReadyPrs(dag, snap.prs).filter((pr) => !activeWorkers.has(pr.id));

      if (activeWorkers.size === 0 && !pendingWork && readyNow.length === 0) {
        break;
      }

      await Promise.race([
        ...activeWorkers.values(),
        sleepAbortable(opts.pollIntervalSec * 1000, abortController.signal),
      ]);
    }

    if (activeWorkers.size > 0) {
      await Promise.allSettled([...activeWorkers.values()]);
    }
    await stateStore.flush();
  } finally {
    if (!deps.disableSignalHandlers) {
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      process.off('SIGUSR1', handleSignal);
    }
  }

  const finalState = stateStore.getSnapshot();
  if (detachRequested) {
    log('warn', 'orchestrator', `Detached with ${detachedWorkerCount} active worker(s)`);
    return { state: finalState, shutdownSignal, detached: true, detachedWorkers: detachedWorkerCount };
  }
  return { state: finalState, shutdownSignal };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

async function main(argv = process.argv.slice(2)) {
  const wrapperIdx = argv.indexOf('--internal-worker-wrapper');
  if (wrapperIdx >= 0) {
    await runInternalWorkerWrapper(argv[wrapperIdx + 1]);
    return 0;
  }
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage(process.stdout);
    return 0;
  }

  const repoInfo = await resolveRepoInfo(opts.repo);
  const stateDir = path.join(opts.stateRoot, repoInfo.name, opts.slug);
  const statePath = path.join(stateDir, 'state.json');
  const lockPath = path.join(stateDir, 'orchestrator.lock');

  if (!opts.plan) {
    opts.plan = path.join(stateDir, 'plan.md');
  }
  if (!opts.dag) {
    opts.dag = path.join(stateDir, 'dag.json');
  }

  if (opts.status) {
    if (!fs.existsSync(statePath)) {
      process.stderr.write(`No state found for slug "${opts.slug}" at ${statePath}\n`);
      return 1;
    }
    const store = new StateStore(statePath);
    const snap = await store.load();
    process.stdout.write(`${formatStatusTable(snap)}\n`);
    return 0;
  }

  let rawDag;
  try {
    rawDag = JSON.parse(await fsp.readFile(opts.dag, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read DAG file "${opts.dag}": ${err.message}`);
  }
  const dag = validateDag(rawDag);
  const waves = computeExecutionWaves(dag);
  const { slices: planSlices } = await loadPlanSlices(
    opts.plan,
    dag.map((pr) => pr.id),
  );

  assertPrModels(dag, opts.model);

  if (opts.dryRun) {
    process.stdout.write(formatDryRunOutput({ opts, repoInfo, stateDir, dag, waves, planSlices }));
    return 0;
  }

  if (!repoInfo.isGitRepo) {
    throw new Error(`Target path is not a git repository: ${opts.repo}`);
  }

  await ensureCommandAvailable('git');
  await ensureCommandAvailable('gh');
  await ensureCommandAvailable(process.env.OPENCODE_BIN || 'opencode');

  const log = createLogger(process.stdout);
  await acquirePidLock(lockPath);
  try {
    const store = new StateStore(statePath);
    let existing = null;
    if (fs.existsSync(statePath)) {
      existing = await store.load();
      log('info', 'orchestrator', `Resuming existing state from ${statePath}`);
    }
    const initialState = reconcileStateOnResume(existing, dag, {
      slug: opts.slug,
      repo: repoInfo.name,
      retryBlocked: opts.retryBlocked,
    });
    await store.saveInitial(initialState);

    log(
      'info',
      'orchestrator',
      `Starting slug="${opts.slug}" repo="${repoInfo.name}" prs=${dag.length} concurrency=${opts.concurrency} until=${opts.until}`,
    );

    const gitMutex = new AsyncMutex();
    const { state, shutdownSignal, detached } = await runOrchestrator({
      opts,
      dag,
      planSlices,
      repoInfo,
      stateDir,
      stateStore: store,
      gitMutex,
      log,
    });

    process.stdout.write(`\n${formatStatusTable(state)}\n`);

    if (detached) {
      return 0;
    }
    if (shutdownSignal === 'SIGINT') {
      return 130;
    }
    if (shutdownSignal === 'SIGTERM') {
      return 143;
    }

    const allReached = Object.values(state.prs).every((p) => reachesUntil(p.status, opts.until));
    return allReached ? 0 : 1;
  } finally {
    await releasePidLock(lockPath);
  }
}

const isDirectExecution = (() => {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`[${formatTimestamp()}] [ERROR] ${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
