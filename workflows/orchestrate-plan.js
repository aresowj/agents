export const meta = {
  name: 'orchestrate-plan',
  description: 'Orchestrate any file-scoped fix plan (dag.json + plan.md): isolated worktrees per PR, minimal-context workers, review-gated fix rounds, final status table.',
  phases: ['Bootstrap', 'Setup worktrees', 'Implement PRs', 'Review gate', 'Final report'],
  args: {
    planDir: { type: 'string', description: 'Directory holding dag.json + plan.md, e.g. tasks/my-plan (required)' },
    dagFile: { type: 'string', default: 'dag.json', description: 'DAG filename inside planDir' },
    planFile: { type: 'string', default: 'plan.md', description: 'Plan filename inside planDir' },
    specJson: { type: 'string', description: 'Optional JSON {prs:[{id,title,branch,dependsOn,scope,verify}], invariants:[...]}: creates dag/plan files when they are missing. Empty = never create, fail if missing.' },
    baseBranch: { type: 'string', default: 'main', description: 'Upstream branch: fresh worktrees start from origin/<baseBranch>' },
    concurrency: { type: 'integer', default: 2, description: 'Max PR workers running at once' },
    maxFixRounds: { type: 'integer', default: 3, description: 'Max fresh fix-round agents per PR after CHANGES_REQUESTED' },
    only: { type: 'array', items: 'string', description: 'Run only these PR ids, e.g. ["PR-2"]. Default runs all.' },
    cheapModel: { type: 'string', description: 'Model for mechanical phases (bootstrap/setup/review polling). Empty = session default.' },
    strongModel: { type: 'string', description: 'Model for judgement phases (implement/fix rounds). Empty = session default.' }
  }
};

const planDir = args.planDir || '';
const dagFile = args.dagFile || 'dag.json';
const planFile = args.planFile || 'plan.md';
const DAG = planDir ? planDir + '/' + dagFile : '';
const PLAN = planDir ? planDir + '/' + planFile : '';
const REVIEW_WORKFLOW = 'on-demand-pr-review.yml';

const cheapModel = args.cheapModel || undefined;
const strongModel = args.strongModel || undefined;
const concurrency = args.concurrency || 2;
const maxFixRounds = args.maxFixRounds || 3;
const baseBranch = args.baseBranch || 'main';
const onlyFilter = args.only && args.only.length > 0 ? args.only : null;

// Orchestrator guardrails (plan-specific rules come from the plan's
// "## Shared invariants" section, which workers also read).
const INVARIANTS = [
  'Implement strictly inside your owned file scope; touch nothing else.',
  'Every change: run the verify command green before push. Open/update the PR directly as ready for review (never --draft) — but only once it is really ready: verify green, all scope files committed and pushed, and no more commits expected for the first round before a reviewer comes in; conventional-commit messages.',
  'NEVER run git fetch / worktree add-remove / branch (the orchestrator serializes those), never touch workflow state JSON, never write another PR notes file.'
];

function chunks(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

const BOOT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    slug: { type: 'string' },
    prs: {
      type: 'array', items: {
        type: 'object',
        properties: {
          id: { type: 'string' }, title: { type: 'string' }, branch: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
          scope: { type: 'array', items: { type: 'string' } },
          verify: { type: 'string' }
        },
        required: ['id', 'branch', 'dependsOn', 'scope']
      }
    },
    planCreated: { type: 'boolean' },
    dagCreated: { type: 'boolean' }
  },
  required: ['ok', 'prs']
};

const SETUP_SCHEMA = {
  type: 'object',
  properties: {
    worktrees: { type: 'object', additionalProperties: { type: 'string' } },
    prBase: { type: 'object', additionalProperties: { type: 'string' } },
    stateDir: { type: 'string' },
    baseSha: { type: 'string' }
  },
  required: ['worktrees', 'prBase', 'stateDir']
};

const IMPL_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' }, branch: { type: 'string' },
    prNumber: { type: 'integer' }, prUrl: { type: 'string' },
    headSha: { type: 'string' }, tests: { type: 'string' }
  },
  required: ['id', 'branch']
};

const MONITOR_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' }, prNumber: { type: 'integer' }, prUrl: { type: 'string' },
    headSha: { type: 'string' },
    verdict: { type: 'string', enum: ['APPROVE', 'CHANGES_REQUESTED', 'TIMEOUT', 'NO_RUN'] },
    reviewRounds: { type: 'integer' }, dispatched: { type: 'boolean' }, detail: { type: 'string' }
  },
  required: ['id', 'verdict', 'headSha']
};

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' }, headSha: { type: 'string' },
    pushed: { type: 'boolean' }, failed: { type: 'boolean' }, summary: { type: 'string' }
  },
  required: ['id', 'pushed']
};

function implementPrompt(p, setup, planPath) {
  const lines = [];
  lines.push('You are a FRESH implementation worker for ' + p.id + (p.title ? ' (' + p.title + ')' : '') + '.');
  lines.push('Worktree (already created, checked out on your branch): ' + setup.worktrees[p.id]);
  lines.push('Your branch: ' + p.branch + ' (base for the PR: ' + setup.prBase[p.id] + ').');
  lines.push('Plan context: read ONLY the "## ' + p.id + '" section of ' + planPath + ' (plus "## Shared invariants").');
  const depNotes = (p.dependsOn || []).map(function (d) { return setup.stateDir + '/notes/' + d.toLowerCase() + '.md'; });
  lines.push(depNotes.length > 0 ? 'Read-only dependency notes (READ ONLY, never write): ' + depNotes.join(', ') : 'No dependencies.');
  lines.push('Your ONLY writable handoff file: ' + setup.stateDir + '/notes/' + p.id.toLowerCase() + '.md (max 15 lines).');
  lines.push('OWNED FILE SCOPE (implement strictly inside these; touch nothing else): ' + p.scope.join(', '));
  lines.push('Guardrails: ' + INVARIANTS.join(' | '));
  lines.push('Steps: 1) implement the fix; 2) run: ' + (p.verify || 'npm run typecheck') + '; 3) git add (scope only), commit, git push -u origin ' + p.branch + '; 4) open the PR directly as ready for review with gh pr create (or update the existing PR) and --base ' + setup.prBase[p.id] + ' — never --draft — but only once it is really ready: verify green, everything committed and pushed, no more commits expected for the first round before a reviewer comes in; 5) write the <15-line summary to your handoff file (status, files, tests, PR URL).');
  lines.push('Return the JSON result.');
  return lines.join('\n');
}

function monitorPrompt(p, impl, round) {
  const lines = [];
  lines.push('You are a REVIEW MONITOR (mechanical polling only, no code changes) for ' + p.id + ', PR #' + impl.prNumber + ' on branch ' + p.branch + ' (round ' + round + ').');
  lines.push('Goal: wait until ' + REVIEW_WORKFLOW + ' has completed for the CURRENT head SHA, then report the blocking verdict for that SHA.');
  lines.push('Loop in bash (up to ~90 min, sleep 120 between polls), zero extra reasoning per poll:');
  lines.push('1) REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner); HEAD=$(gh api repos/$REPO/pulls/' + impl.prNumber + ' --jq .head.sha).');
  lines.push('2) RUNS=$(gh run list --workflow ' + REVIEW_WORKFLOW + ' --branch ' + p.branch + ' --limit 10 --json databaseId,headSha,status,conclusion,createdAt).');
  lines.push('3) Debounce rule: if HEAD has no run (started or completed) and the push is older than 15 min and you have NOT dispatched for this SHA yet in this invocation, dispatch exactly once: gh workflow run ' + REVIEW_WORKFLOW + ' --ref ' + p.branch + ' -f pr_number=' + impl.prNumber + '. Track dispatched SHAs in a /tmp file, never in workflow state.');
  lines.push('4) Completion: a run with headSha == HEAD and status == completed. Then read the LATEST submitted (non-COMMENTED, non-dismissed) review for that commit: gh api repos/$REPO/pulls/' + impl.prNumber + '/reviews --paginate. Ignore COMMENTED reviews while the workflow is still running for HEAD.');
  lines.push('5) Verdict mapping: latest blocking review for HEAD is CHANGES_REQUESTED -> CHANGES_REQUESTED; APPROVED or completed run with no blocking findings -> APPROVE; 90 min exceeded -> TIMEOUT; HEAD unobtainable or dispatch impossible -> NO_RUN with detail.');
  lines.push('Return the JSON result. Do not modify any repo files.');
  return lines.join('\n');
}

function fixPrompt(p, impl, round, verdictDetail, stateDir) {
  const lines = [];
  lines.push('You are a FRESH fix-round worker (round ' + round + ' of ' + maxFixRounds + ') for ' + p.id + ', PR #' + impl.prNumber + ' in worktree ' + impl.worktree + ' on branch ' + p.branch + '.');
  lines.push('The review requested changes. Context to fetch with gh (read-only): gh pr diff ' + impl.prNumber + '; the CHANGES_REQUESTED review body via gh api pulls/' + impl.prNumber + '/reviews --paginate; inline comments via pulls/<n>/reviews/<review-id>/comments --paginate --slurp.');
  lines.push('Review detail from monitor: ' + (verdictDetail || 'see gh output above') + '.');
  lines.push('Apply the MINIMAL fix strictly inside your owned scope: ' + p.scope.join(', ') + '. Then run: ' + (p.verify || 'npm run typecheck') + '.');
  lines.push('Commit (conventional message, scope files only), push to ' + p.branch + ', and APPEND a short round-' + round + ' entry to your handoff file ' + stateDir + '/notes/' + p.id.toLowerCase() + '.md (keep the whole file under ~25 lines).');
  lines.push('NEVER run: git fetch, git worktree, git branch, rebase, or touch state JSON / other notes files. If the parent branch moved under you or there is a merge conflict you cannot resolve inside your scope, do NOT force-push: report pushed=false. Return the JSON result.');
  return lines.join('\n');
}

async function reviewGate(p, impl, stateDir) {
  const base = { id: p.id, branch: p.branch, prNumber: impl.prNumber || 0, prUrl: impl.prUrl || '', reviewRounds: 0, status: 'blocked', blocker: '' };
  if (!impl.prNumber) {
    base.blocker = 'no PR was opened by the implementation worker';
    return base;
  }
  let rounds = 0;
  let m = await agent(monitorPrompt(p, impl, rounds), { label: 'monitor-' + p.id + '-r' + rounds, phase: 'Review gate', model: cheapModel, schema: MONITOR_SCHEMA });
  if (!m) {
    base.blocker = 'review monitor agent failed';
    return base;
  }
  while (m.verdict === 'CHANGES_REQUESTED' && rounds < maxFixRounds) {
    rounds += 1;
    const f = await agent(fixPrompt(p, { prNumber: impl.prNumber, worktree: impl.worktree, branch: p.branch }, rounds, m.detail, stateDir), { label: 'fix-' + p.id + '-r' + rounds, phase: 'Review gate', model: strongModel, schema: FIX_SCHEMA });
    if (!f || f.failed || !f.pushed) {
      base.reviewRounds = rounds;
      base.blocker = 'fix round ' + rounds + ' failed to push' + (f && f.summary ? ': ' + f.summary : '');
      return base;
    }
    m = await agent(monitorPrompt(p, { prNumber: impl.prNumber }, rounds), { label: 'monitor-' + p.id + '-r' + rounds, phase: 'Review gate', model: cheapModel, schema: MONITOR_SCHEMA });
    if (!m) {
      base.reviewRounds = rounds;
      base.blocker = 'review monitor failed after fix round ' + rounds;
      return base;
    }
  }
  base.reviewRounds = rounds + (m.reviewRounds || 0);
  base.prUrl = m.prUrl || impl.prUrl || '';
  if (m.verdict === 'CHANGES_REQUESTED') {
    base.blocker = 'fix rounds exhausted (' + maxFixRounds + '); last SHA ' + m.headSha;
    return base;
  }
  if (m.verdict === 'TIMEOUT' || m.verdict === 'NO_RUN') {
    base.blocker = m.detail || m.verdict;
    return base;
  }
  base.status = 'done';
  return base;
}

if (!planDir) return 'Missing required arg: planDir (e.g. tasks/my-plan holding dag.json + plan.md).';

// ---------- Bootstrap: read (or optionally create) <planDir>/dag.json + plan.md ----------
phase('Bootstrap');
log('Bootstrapping plan inputs from ' + planDir);
const specExtra = args.specJson ? '\nOtherwise CREATE the missing file(s) from this spec JSON (never invent extra PRs; keep branches exactly as given):\n' + args.specJson : '\nIf either file is missing, do NOT invent a plan: return ok=false with an error naming the missing file.';
const boot = await agent(
  'Inputs for the generic plan-orchestration workflow.\n' +
  '1) Read ' + DAG + ' and ' + PLAN + '. If BOTH exist, return the DAG PRs as-is.' + specExtra + '\n' +
  'DAG shape: {"slug":string,"baseBranch":string,"prs":[{"id","title","branch","dependsOn":[ids],"scope":[owned paths],"verify":string}]}. ' +
  'Plan shape: "# <title>" then "## Shared invariants" then one "## <id>" section per PR (findings, owned scope, verify command, dependsOn). ' +
  'Stacking rule: a PR with exactly one dependsOn entry branches its worktree from that parent branch and targets it as PR --base; all others use origin/' + baseBranch + '.\n' +
  'Guardrails for plan.md: ' + INVARIANTS.join(' | ') + '\n' +
  'Return the JSON result (prs reflect the final on-disk DAG; ok=false + error when inputs are unusable).',
  { label: 'bootstrap-plan', phase: 'Bootstrap', model: cheapModel, schema: BOOT_SCHEMA }
);
if (!boot || !boot.ok) return 'Bootstrap failed: ' + ((boot && boot.error) || 'the bootstrap agent returned nothing.') + ' Provide ' + DAG + ' + ' + PLAN + ' (or specJson to create them) and run again.';

const checked = await step('validate dag', () => {
  const errors = [];
  const ids = {};
  const branches = {};
  const prs = boot.prs || [];
  for (const p of prs) {
    if (!p.id || !p.branch) { errors.push('PR entry missing id/branch'); continue; }
    if (ids[p.id]) errors.push('duplicate PR id ' + p.id);
    ids[p.id] = true;
    if (branches[p.branch]) errors.push('duplicate branch ' + p.branch);
    branches[p.branch] = true;
    if (!p.scope || p.scope.length === 0) errors.push(p.id + ' has an empty owned scope');
    for (const d of (p.dependsOn || [])) {
      if (!prs.find((q) => q.id === d)) errors.push(p.id + ' depends on unknown ' + d);
      if (d === p.id) errors.push(p.id + ' depends on itself');
    }
  }
  if (prs.length === 0) errors.push('DAG contains no PRs');
  const order = {};
  const visiting = {};
  let cycle = null;
  function visit(id, trail) {
    if (order[id] || cycle) return;
    if (visiting[id]) { cycle = trail.concat(id).join(' -> '); return; }
    visiting[id] = true;
    const node = prs.find((q) => q.id === id);
    for (const d of ((node && node.dependsOn) || [])) visit(d, trail.concat(id));
    visiting[id] = false;
    order[id] = true;
  }
  for (const p of prs) visit(p.id, []);
  if (cycle) errors.push('dependency cycle: ' + cycle);
  return { ok: errors.length === 0, errors: errors, prs: prs };
});
if (!checked.ok) return 'DAG invalid: ' + checked.errors.join('; ');

const waves = await step('compute waves', () => {
  let remaining = checked.prs.filter((p) => !onlyFilter || onlyFilter.indexOf(p.id) !== -1);
  const doneIds = {};
  const out = [];
  while (remaining.length > 0) {
    const ready = remaining.filter((p) => (p.dependsOn || []).every((d) => doneIds[d]));
    if (ready.length === 0) throw new Error('unschedulable PRs: ' + remaining.map((p) => p.id).join(','));
    out.push(ready);
    for (const p of ready) doneIds[p.id] = true;
    remaining = remaining.filter((p) => !doneIds[p.id]);
  }
  return out;
});
log('Waves: ' + waves.map((w) => w.map((p) => p.id).join('+')).join(' | '));

// ---------- Setup: ONE agent does ALL shared-repo git ops sequentially ----------
phase('Setup worktrees');
const setupPlan = waves.flat().map((p) => ({ id: p.id, branch: p.branch, base: (p.dependsOn || []).length === 1 ? p.dependsOn[0] : null }));
const slug = planDir.split('/').pop();
const setup = await agent(
  'Set up isolated worktrees. Resolve REPO=$(git rev-parse --show-toplevel) and NAME=$(basename $REPO) FIRST; run every git command INSIDE $REPO, SEQUENTIALLY in a single shell (never parallelize git: .git/index.lock). No other agent runs git fetch/worktree/branch.\n' +
  'Conventions: SLUG=' + slug + '; STATE=~/.local/state/pr-orchestrator/$NAME/' + slug + '.\n' +
  '1) git fetch origin (once).\n' +
  '2) In dependency order (parents first): ' + JSON.stringify(setupPlan) + '. For each: WT=~/worktrees/$NAME-' + slug + '-<id-lowercased> (expand ~ yourself); BASE=' + 'origin/' + baseBranch + ' unless "base" names a parent PR id, then BASE=<that parent branch name from this same list>. If the branch already exists locally, attach (git worktree add <WT> <branch>); else create (git worktree add <WT> -b <branch> <BASE>). Record the absolute worktree path.\n' +
  '3) mkdir -p $STATE/notes; create notes/<pr-id-lowercase>.md for each PR with a one-line header (do not write workflow state JSON anywhere).\n' +
  '4) BASESHA=$(git rev-parse origin/' + baseBranch + '). Return the JSON result where worktrees maps PR id -> absolute path, prBase maps PR id -> the --base value for gh pr create (' + baseBranch + ' or the parent branch), and stateDir is the absolute $STATE path.',
  { label: 'setup-worktrees', phase: 'Setup worktrees', model: cheapModel, schema: SETUP_SCHEMA }
);
if (!setup) return 'Setup failed: the worktree agent returned nothing. Nothing was implemented.';

// ---------- Implement: waves, batches of `concurrency`, fresh minimal-context workers ----------
phase('Implement PRs');
const enriched = {};
for (const wave of waves) {
  for (const p of wave) {
    enriched[p.id] = { id: p.id, title: p.title || p.id, branch: p.branch, dependsOn: p.dependsOn || [], scope: p.scope || [], verify: p.verify || 'npm run typecheck' };
  }
}
const implById = {};
for (const wave of waves) {
  log('Implementing wave: ' + wave.map((p) => p.id).join(', '));
  for (const batch of chunks(wave, concurrency)) {
    const results = await parallel(batch.map((p) => () => agent(
      implementPrompt(enriched[p.id], setup, PLAN),
      { label: 'implement-' + p.id, phase: 'Implement PRs', model: strongModel, schema: IMPL_SCHEMA }
    )));
    for (let i = 0; i < batch.length; i++) {
      const r = results[i];
      implById[batch[i].id] = r ? Object.assign({}, r, { worktree: setup.worktrees[batch[i].id] }) : null;
    }
  }
}

// ---------- Review gate: monitor each PR, fresh fix rounds on CHANGES_REQUESTED ----------
phase('Review gate');
const gateTargets = waves.flat().filter((p) => implById[p.id] && implById[p.id].prNumber);
const gateResults = await parallel(gateTargets.map((p) => () => reviewGate(enriched[p.id], implById[p.id], setup.stateDir)));
const finalById = {};
for (const p of waves.flat()) {
  const g = gateResults.find((r) => r && r.id === p.id);
  if (g) { finalById[p.id] = g; continue; }
  const impl = implById[p.id];
  finalById[p.id] = {
    id: p.id, branch: p.branch, prNumber: (impl && impl.prNumber) || 0, prUrl: (impl && impl.prUrl) || '',
    reviewRounds: 0, status: 'blocked',
    blocker: !impl ? 'implementation agent returned nothing' : 'no PR opened; skipped review gate'
  };
}

// ---------- Final report ----------
phase('Final report');
const report = await step('assemble report', () => {
  const rows = waves.flat().map((p) => {
    const f = finalById[p.id];
    const pr = f.prNumber > 0 ? '#' + f.prNumber + ' ' + (f.prUrl || '') : 'none';
    return '| ' + f.id + ' | `' + f.branch + '` | ' + pr + ' | ' + f.status + ' | ' + f.reviewRounds + ' | ' + (f.blocker || '—') + ' |';
  });
  return '# Plan report (' + planDir + ')\n\n' +
    '| PR | branch | PR / URL | status | reviewRounds | blocker |\n' +
    '|---|---|---|---|---|---|\n' + rows.join('\n');
});
log(report);
await agent(
  'Write exactly the following markdown to ' + setup.stateDir + '/REPORT.md (create directories as needed) and change nothing else:\n\n' + report,
  { label: 'persist-report', phase: 'Final report', model: cheapModel, schema: { type: 'object', properties: { written: { type: 'boolean' } }, required: [] } }
);
return report;
