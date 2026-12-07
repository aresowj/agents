import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  AsyncMutex,
  StateStore,
  acquirePidLock,
  buildCommentTriagePrompt,
  buildFixPrompt,
  buildImplementPrompt,
  buildOpenCodeArgs,
  buildOpenCodeConfig,
  buildWorkflowDispatchArgs,
  computeExecutionWaves,
  evaluateCiChecks,
  evaluateReviewState,
  extractPlanSectionsFromMarkdown,
  formatBlockingReviewFeedback,
  formatCiFailureFeedback,
  fetchAnyPrForBranch,
  fetchPrByNumber,
  isRecoverableMergeError,
  assertPrModels,
  formatStatusTable,
  getReadyPrs,
  isProcessAlive,
  normalizeExitResult,
  normalizeInlineCommentsForDecision,
  readExitFile,
  resolvePrModel,
  loadPlanSlices,
  markPrReady,
  mergePr,
  parseCliArgs,
  parseSlurpedJsonArray,
  reachesUntil,
  reconcileStateOnResume,
  releasePidLock,
  resolveRepoInfo,
  resolveReviewWorkflow,
  runOrchestrator,
  validateDag,
} from './orchestrate-prs.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(SCRIPT_DIR, 'orchestrate-prs.mjs');
const EXAMPLE_DAG_PATH = path.join(SCRIPT_DIR, 'orchestrate-prs.dag.example.json');

async function makeTempDir(prefix = 'orchestrate-prs-test-') {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('DAG validation & wave scheduling', () => {
  it('computes parallel waves for a valid multi-level DAG', () => {
    const dag = validateDag([
      { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
      { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
      { id: 'pr-3', branch: 'feat/3', dependsOn: ['pr-1'] },
      { id: 'pr-4', branch: 'feat/4', dependsOn: ['pr-2', 'pr-3'] },
    ]);

    const waves = computeExecutionWaves(dag);
    assert.deepEqual(
      waves.map((w) => w.map((p) => p.id)),
      [['pr-1', 'pr-2'], ['pr-3'], ['pr-4']],
    );
  });

  it('rejects dependency cycles', () => {
    assert.throws(
      () =>
        validateDag([
          { id: 'pr-a', branch: 'feat/a', dependsOn: ['pr-c'] },
          { id: 'pr-b', branch: 'feat/b', dependsOn: ['pr-a'] },
          { id: 'pr-c', branch: 'feat/c', dependsOn: ['pr-b'] },
        ]),
      /dependency cycle/i,
    );
  });

  it('rejects self-dependency, missing dependsOn, duplicate IDs, and duplicate branches', () => {
    assert.throws(
      () => validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: ['pr-1'] }]),
      /cannot depend on itself/i,
    );
    assert.throws(
      () => validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: ['pr-missing'] }]),
      /unknown PR id/i,
    );
    assert.throws(
      () =>
        validateDag([
          { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
          { id: 'pr-1', branch: 'feat/2', dependsOn: [] },
        ]),
      /Duplicate PR id/i,
    );
    assert.throws(
      () =>
        validateDag([
          { id: 'pr-1', branch: 'feat/same', dependsOn: [] },
          { id: 'pr-2', branch: 'feat/same', dependsOn: [] },
        ]),
      /Duplicate branch name/i,
    );
    assert.throws(() => validateDag([]), /non-empty JSON array/i);
  });

  it('selects only pending PRs whose dependencies have reached their unlock milestones', () => {
    const dag = validateDag([
      { id: 'pr-1', branch: 'b1', dependsOn: [] },
      { id: 'pr-2', branch: 'b2', dependsOn: [] },
      { id: 'pr-3', branch: 'b3', dependsOn: ['pr-1'] },
      { id: 'pr-4', branch: 'b4', dependsOn: ['pr-1', 'pr-2'] },
    ]);

    const ready = getReadyPrs(dag, {
      'pr-1': { status: 'ready_to_merge' },
      'pr-2': { status: 'implementing' },
      'pr-3': { status: 'pending' },
      'pr-4': { status: 'pending' },
    });
    assert.deepEqual(
      ready.map((p) => p.id),
      ['pr-3'],
    );
  });

  it('unlocks single-dependency PRs at ready_to_merge but holds multi-dependency PRs until merged', () => {
    const dag = validateDag([
      { id: 'pr-1', branch: 'b1', dependsOn: [] },
      { id: 'pr-2', branch: 'b2', dependsOn: [] },
      { id: 'pr-3', branch: 'b3', dependsOn: ['pr-1'] },
      { id: 'pr-4', branch: 'b4', dependsOn: ['pr-1', 'pr-2'] },
    ]);

    // Single-dep child unlocks once the parent is ready_to_merge ...
    let ready = getReadyPrs(dag, {
      'pr-1': { status: 'ready_to_merge' },
      'pr-2': { status: 'ready_to_merge' },
      'pr-3': { status: 'pending' },
      'pr-4': { status: 'pending' },
    });
    assert.deepEqual(
      ready.map((p) => p.id),
      ['pr-3'],
    );

    // ... and the multi-dep child unlocks only once every parent is merged.
    ready = getReadyPrs(dag, {
      'pr-1': { status: 'merged' },
      'pr-2': { status: 'merged' },
      'pr-3': { status: 'pending' },
      'pr-4': { status: 'pending' },
    });
    assert.deepEqual(
      ready.map((p) => p.id).sort(),
      ['pr-3', 'pr-4'],
    );
  });

  it('evaluates the --until completion target', () => {
    assert.equal(reachesUntil('ready_to_merge', 'ready_to_merge'), true);
    assert.equal(reachesUntil('merged', 'ready_to_merge'), true);
    assert.equal(reachesUntil('awaiting_review', 'ready_to_merge'), false);
    assert.equal(reachesUntil('blocked', 'ready_to_merge'), false);
    assert.equal(reachesUntil('merged', 'merged'), true);
    assert.equal(reachesUntil('ready_to_merge', 'merged'), false);
    assert.equal(reachesUntil('ready_to_merge', undefined), true);
  });

  it('evaluates CI check states', () => {
    assert.equal(evaluateCiChecks([]).passing, true);
    assert.equal(evaluateCiChecks([{ name: 'lint', bucket: 'pass', state: 'pass' }]).passing, true);
    const failing = evaluateCiChecks([{ name: 'tests', bucket: 'fail', state: 'fail' }]);
    assert.equal(failing.passing, false);
    assert.equal(failing.failing.length, 1);
    assert.match(formatCiFailureFeedback(7, failing), /tests/);
    const pending = evaluateCiChecks([{ name: 'e2e', bucket: 'pending', state: 'pending' }]);
    assert.equal(pending.passing, false);
    assert.equal(pending.pending, true);
    assert.deepEqual(pending.failing, []);
  });
});

describe('Concurrent atomic state.json writes', () => {
  it('serializes concurrent mutations without lost updates or leftover tmp files', async () => {
    const dir = await makeTempDir();
    try {
      const statePath = path.join(dir, 'state.json');
      const store = new StateStore(statePath);
      await store.saveInitial({ version: 1, count: 0, touched: [] });

      const updates = Array.from({ length: 25 }, (_, i) =>
        store.update(async (draft) => {
          // Interleave async ticks to surface any race if serialization were broken.
          await new Promise((r) => setTimeout(r, (25 - i) % 4));
          draft.count += 1;
          draft.touched.push(i);
        }),
      );
      await Promise.all(updates);

      const disk = JSON.parse(await fsp.readFile(statePath, 'utf8'));
      assert.equal(disk.count, 25);
      assert.equal(disk.touched.length, 25);
      assert.deepEqual(
        [...disk.touched].sort((a, b) => a - b),
        Array.from({ length: 25 }, (_, i) => i),
      );

      const entries = await fsp.readdir(dir);
      assert.deepEqual(entries, ['state.json']);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Git metadata mutex serialization', () => {
  it('ensures mutual exclusion and recovers after a rejected task', async () => {
    const mutex = new AsyncMutex();
    let active = 0;
    let maxActive = 0;
    const order = [];

    const task = (name, delayMs, shouldFail = false) =>
      mutex.withLock(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${name}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${name}`);
        active -= 1;
        if (shouldFail) {
          throw new Error(`boom:${name}`);
        }
        return name;
      });

    const results = await Promise.allSettled([
      task('a', 15, false),
      task('b', 10, true),
      task('c', 5, false),
    ]);

    assert.equal(maxActive, 1);
    assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.equal(results[2].status, 'fulfilled');
  });
});

describe('PID lockfile & stale-PID recovery', () => {
  it('blocks when an active PID holds the lock and recovers when PID is stale', async () => {
    const dir = await makeTempDir();
    try {
      const lockPath = path.join(dir, 'orchestrator.lock');

      // Acquire lock as PID 1111
      await acquirePidLock(lockPath, { pid: 1111, checkAlive: () => true });

      // Another process should be rejected while PID 1111 is alive
      await assert.rejects(
        () => acquirePidLock(lockPath, { pid: 2222, checkAlive: (p) => p === 1111 }),
        /PID 1111.*already running/i,
      );

      // Once PID 1111 is dead, PID 2222 recovers the stale lock
      await acquirePidLock(lockPath, { pid: 2222, checkAlive: () => false });
      const content = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
      assert.equal(content.pid, 2222);

      // Releasing with wrong PID does not delete the lock
      await releasePidLock(lockPath, 1111);
      assert.equal(fs.existsSync(lockPath), true);

      // Releasing with owner PID deletes the lock
      await releasePidLock(lockPath, 2222);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Crash resume & --retry-blocked reconciliation', () => {
  it('resumes interrupted implementing/fixing PRs cleanly and honors retryBlocked', () => {
    const dag = validateDag([
      { id: 'pr-1', branch: 'b1', dependsOn: [] },
      { id: 'pr-2', branch: 'b2', dependsOn: [] },
      { id: 'pr-3', branch: 'b3', dependsOn: ['pr-1'] },
      { id: 'pr-4', branch: 'b4', dependsOn: [] },
      { id: 'pr-5', branch: 'b5', dependsOn: [] },
    ]);

    const crashedState = {
      version: 1,
      slug: 's1',
      repo: 'demo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T01:00:00.000Z',
      prs: {
        'pr-1': { id: 'pr-1', branch: 'b1', dependsOn: [], status: 'ready_to_merge', prNumber: 10, headSha: 'aaa' },
        'pr-2': { id: 'pr-2', branch: 'b2', dependsOn: [], status: 'implementing', prNumber: null, headSha: null },
        'pr-3': { id: 'pr-3', branch: 'b3', dependsOn: ['pr-1'], status: 'fixing', prNumber: 12, headSha: 'bbb', reviewRounds: 1 },
        'pr-4': { id: 'pr-4', branch: 'b4', dependsOn: [], status: 'blocked', prNumber: 13, headSha: 'ccc', reviewRounds: 3, lastError: 'exhausted' },
      },
    };

    const resumed = reconcileStateOnResume(crashedState, dag, { slug: 's1', repo: 'demo', retryBlocked: false });
    assert.equal(resumed.prs['pr-1'].status, 'ready_to_merge');
    assert.equal(resumed.prs['pr-2'].status, 'pending');
    assert.equal(resumed.prs['pr-3'].status, 'awaiting_review');
    assert.equal(resumed.prs['pr-4'].status, 'blocked');
    assert.equal(resumed.prs['pr-5'].status, 'pending');

    const retried = reconcileStateOnResume(crashedState, dag, { slug: 's1', repo: 'demo', retryBlocked: true });
    assert.equal(retried.prs['pr-4'].status, 'pending');
    assert.equal(retried.prs['pr-4'].reviewRounds, 0);
    assert.equal(retried.prs['pr-4'].lastError, null);
  });

  it('maps legacy state.json statuses (running/reviewing/done) to the new lifecycle', () => {
    const dag = validateDag([
      { id: 'pr-1', branch: 'b1', dependsOn: [] },
      { id: 'pr-2', branch: 'b2', dependsOn: [] },
      { id: 'pr-3', branch: 'b3', dependsOn: [] },
      { id: 'pr-4', branch: 'b4', dependsOn: [] },
    ]);

    const legacyState = {
      version: 1,
      slug: 's1',
      repo: 'demo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T01:00:00.000Z',
      prs: {
        'pr-1': { id: 'pr-1', branch: 'b1', dependsOn: [], status: 'running', prNumber: null, headSha: null },
        'pr-2': { id: 'pr-2', branch: 'b2', dependsOn: [], status: 'reviewing', prNumber: 20, headSha: 'ddd' },
        'pr-3': { id: 'pr-3', branch: 'b3', dependsOn: [], status: 'done', prNumber: 21, headSha: 'eee' },
        'pr-4': { id: 'pr-4', branch: 'b4', dependsOn: [], status: 'fixing', prNumber: null, headSha: null },
      },
    };

    const resumed = reconcileStateOnResume(legacyState, dag, { slug: 's1', repo: 'demo' });
    assert.equal(resumed.prs['pr-1'].status, 'pending');
    assert.equal(resumed.prs['pr-2'].status, 'awaiting_review');
    assert.equal(resumed.prs['pr-3'].status, 'ready_to_merge');
    assert.equal(resumed.prs['pr-4'].status, 'pending');
  });
});

describe('Plan section extraction', () => {
  it('extracts overview + ## <pr-id> sections from a single markdown file and ignores fenced headings', () => {
    const md = [
      '# Feature Plan',
      'Shared context for all PRs.',
      '',
      '## Architecture Notes',
      'Shared architecture detail.',
      '',
      '## pr-1: Schema',
      'Implement schema changes.',
      '### Sub-task',
      '```markdown',
      '## pr-2',
      'Not a real heading inside code fence',
      '```',
      '',
      '## `pr-2` — API Layer',
      'Implement API endpoints.',
    ].join('\n');

    const { overview, slices } = extractPlanSectionsFromMarkdown(md, ['pr-1', 'pr-2']);
    assert.match(overview, /Shared context for all PRs/);
    assert.match(overview, /Shared architecture detail/);

    assert.match(slices.get('pr-1').section, /Implement schema changes/);
    assert.match(slices.get('pr-1').section, /Not a real heading inside code fence/);
    assert.doesNotMatch(slices.get('pr-1').section, /Implement API endpoints/);

    assert.match(slices.get('pr-2').section, /Implement API endpoints/);
    assert.doesNotMatch(slices.get('pr-2').section, /Implement schema changes/);
  });

  it('loads overview.md + <pr-id>.md from a plan directory', async () => {
    const dir = await makeTempDir();
    try {
      await fsp.writeFile(path.join(dir, 'overview.md'), '# Shared Overview\nKeep it clean.\n');
      await fsp.writeFile(path.join(dir, 'pr-1.md'), '## pr-1\nDo part 1.\n');
      await fsp.writeFile(path.join(dir, 'pr-2.md'), '## pr-2\nDo part 2.\n');

      const { overview, slices } = await loadPlanSlices(dir, ['pr-1', 'pr-2']);
      assert.match(overview, /Keep it clean/);
      assert.match(slices.get('pr-1').combined, /Keep it clean/);
      assert.match(slices.get('pr-1').combined, /Do part 1/);
      assert.doesNotMatch(slices.get('pr-1').combined, /Do part 2/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('throws when a PR section is missing', () => {
    assert.throws(
      () => extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nOnly pr-1\n', ['pr-1', 'pr-2']),
      /missing ## <pr-id> sections for: pr-2/i,
    );
  });
});

describe('OPENCODE_CONFIG_CONTENT & CLI args generation', () => {
  it('builds OpenCode v2 config with exa websearch, steps, denied question/.env, allowed .env.example/external_directory, and direct body/settings/headers model config', () => {
    const config = buildOpenCodeConfig({
      maxSteps: 55,
      model: 'openrouter/anthropic/claude-sonnet-4',
      modelOptionsEnv: JSON.stringify({
        'openrouter/anthropic/claude-sonnet-4': {
          body: { provider: { order: ['Anthropic'], allow_fallbacks: false } },
          headers: { 'X-Title': 'pr-orchestrator' },
          settings: { temperature: 0.2 },
        },
        'openrouter/z-ai/glm-5': {
          provider: { order: ['Z.AI'] },
        },
      }),
    });

    assert.deepEqual(config.websearch, { provider: 'exa' });
    assert.equal(config.agents.build.steps, 55);
    assert.ok(
      config.permissions.some((p) => p.action === 'question' && p.effect === 'deny'),
      'global question deny missing',
    );
    assert.ok(
      config.agents.build.permissions.some((p) => p.action === 'question' && p.effect === 'deny'),
      'agents.build.permissions question deny missing',
    );
    assert.ok(
      config.permissions.some((p) => p.action === 'external_directory' && p.effect === 'allow'),
      'external_directory allow missing',
    );

    const envDenyIdx = config.permissions.findIndex(
      (p) => p.action === 'read' && p.resource === '*.env.*' && p.effect === 'deny',
    );
    const envExampleAllowIdx = config.permissions.findIndex(
      (p) => p.action === 'read' && p.resource === '*.env.example' && p.effect === 'allow',
    );
    assert.ok(envDenyIdx >= 0 && envExampleAllowIdx > envDenyIdx, '*.env.example allow must follow *.env.* deny');

    // Explicit body/headers/settings live directly on models[modelId], never under .options
    const sonnetModel = config.providers.openrouter.models['anthropic/claude-sonnet-4'];
    assert.equal(sonnetModel.options, undefined);
    assert.deepEqual(sonnetModel.body, { provider: { order: ['Anthropic'], allow_fallbacks: false } });
    assert.deepEqual(sonnetModel.headers, { 'X-Title': 'pr-orchestrator' });
    assert.deepEqual(sonnetModel.settings, { temperature: 0.2 });

    // Bare objects without body/settings/headers are wrapped under body
    const glmModel = config.providers.openrouter.models['z-ai/glm-5'];
    assert.equal(glmModel.options, undefined);
    assert.deepEqual(glmModel.body, { provider: { order: ['Z.AI'] } });
  });

  it('omits agents.build.steps when maxSteps is 0 (default uncapped) to avoid the tool_choice none wrap-up bug', () => {
    const uncapped = buildOpenCodeConfig({ maxSteps: 0 });
    assert.equal('steps' in uncapped.agents.build, false);
    assert.ok(
      uncapped.agents.build.permissions.some((p) => p.action === 'question' && p.effect === 'deny'),
      'agents.build.permissions question deny missing',
    );

    const defaulted = buildOpenCodeConfig({});
    assert.equal('steps' in defaulted.agents.build, false);

    const capped = buildOpenCodeConfig({ maxSteps: 150 });
    assert.equal(capped.agents.build.steps, 150);
  });

  it('parses --max-steps 0/150, defaults to 0 uncapped, falls back --max-fix-steps, and rejects invalid values', () => {
    const base = ['--slug', 's', '--plan', './plan.md', '--dag', './dag.json'];
    const defaults = parseCliArgs(base);
    assert.equal(defaults.maxSteps, 0);
    assert.equal(defaults.maxFixSteps, 0);

    const zero = parseCliArgs([...base, '--max-steps', '0']);
    assert.equal(zero.maxSteps, 0);
    assert.equal(zero.maxFixSteps, 0);
    assert.equal('steps' in buildOpenCodeConfig({ maxSteps: zero.maxSteps }).agents.build, false);

    const capped = parseCliArgs([...base, '--max-steps', '150']);
    assert.equal(capped.maxSteps, 150);
    assert.equal(capped.maxFixSteps, 150);
    assert.equal(buildOpenCodeConfig({ maxSteps: capped.maxSteps }).agents.build.steps, 150);

    const explicitFix = parseCliArgs([...base, '--max-steps', '150', '--max-fix-steps', '20']);
    assert.equal(explicitFix.maxSteps, 150);
    assert.equal(explicitFix.maxFixSteps, 20);

    assert.throws(() => parseCliArgs([...base, '--max-steps=-1']), /Invalid --max-steps/i);
    assert.throws(() => parseCliArgs([...base, '--max-steps', 'abc']), /Invalid --max-steps/i);
    assert.throws(() => parseCliArgs([...base, '--max-fix-steps=-5']), /Invalid --max-fix-steps/i);
    assert.throws(() => parseCliArgs([...base, '--max-fix-steps', '1.5']), /Invalid --max-fix-steps/i);
  });

  it('builds opencode run args with and without effort and avoids duplicate #effort', () => {
    const withEffort = buildOpenCodeArgs({
      slug: 'my-plan',
      prId: 'pr-1',
      model: 'openrouter/anthropic/claude-sonnet-4',
      effort: 'high',
      prompt: 'do work',
    });
    assert.deepEqual(withEffort, [
      'run',
      '--standalone',
      '--print-logs',
      '--archived',
      '--title',
      'my-plan pr-1',
      '--model',
      'openrouter/anthropic/claude-sonnet-4#high',
      'do work',
    ]);

    const withoutEffort = buildOpenCodeArgs({
      slug: 'my-plan',
      prId: 'pr-2',
      model: 'openrouter/anthropic/claude-sonnet-4',
      effort: '',
      prompt: 'do work',
    });
    assert.deepEqual(withoutEffort, [
      'run',
      '--standalone',
      '--print-logs',
      '--archived',
      '--title',
      'my-plan pr-2',
      '--model',
      'openrouter/anthropic/claude-sonnet-4',
      'do work',
    ]);

    const alreadyHasEffort = buildOpenCodeArgs({
      slug: 'my-plan',
      prId: 'pr-3',
      model: 'openrouter/anthropic/claude-sonnet-4#medium',
      effort: 'high',
      prompt: 'do work',
    });
    assert.equal(alreadyHasEffort[7], 'openrouter/anthropic/claude-sonnet-4#medium');
  });
});

describe('Review verdict & debounce handling', () => {
  it('marks PR ready_to_merge on APPROVE or exhausted COMMENT, and ignores premature unrelated COMMENTED while workflowEnabled', () => {
    const approved = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'APPROVED', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [],
    });
    assert.equal(approved.action, 'ready_to_merge');
    assert.equal(approved.verdict, 'APPROVE');

    // Unrelated human COMMENTED review while workflowEnabled & no completed run -> must NOT mark ready
    const prematureComment = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'COMMENTED', user: { login: 'teammate' }, body: 'nit: typo?', submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [],
      workflowEnabled: true,
      sincePushMs: 5_000,
    });
    assert.equal(prematureComment.action, 'wait');

    // Same COMMENTED review once review workflow completed with success -> comment_triage (one extra pass)
    const afterSuccess = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'COMMENTED', user: { login: 'teammate' }, body: 'nit', submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [{ headSha: 'abc1234', status: 'completed', conclusion: 'success' }],
      workflowEnabled: true,
    });
    assert.equal(afterSuccess.action, 'comment_triage');
    assert.ok(Array.isArray(afterSuccess.commentReviews));
    assert.equal(afterSuccess.commentReviews.length, 1);

    // Same COMMENTED review once rounds are exhausted -> ready_to_merge COMMENT
    const afterSuccessExhausted = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'COMMENTED', user: { login: 'teammate' }, body: 'nit', submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [{ headSha: 'abc1234', status: 'completed', conclusion: 'success' }],
      workflowEnabled: true,
      commentRounds: 1,
      maxCommentRounds: 1,
    });
    assert.equal(afterSuccessExhausted.action, 'ready_to_merge');
    assert.equal(afterSuccessExhausted.verdict, 'COMMENT');

    // Automated review marker/actor COMMENTED review -> comment_triage when rounds remain
    const automatedComment = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'COMMENTED', user: { login: 'github-actions[bot]' }, body: 'Review verdict: COMMENT', submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [],
      workflowEnabled: true,
    });
    assert.equal(automatedComment.action, 'comment_triage');

    // Automated COMMENT with exhausted rounds -> ready_to_merge COMMENT
    const automatedExhausted = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [{ commit_id: 'abc1234', state: 'COMMENTED', user: { login: 'github-actions[bot]' }, body: 'Review verdict: COMMENT', submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [],
      workflowEnabled: true,
      commentRounds: 1,
      maxCommentRounds: 1,
    });
    assert.equal(automatedExhausted.action, 'ready_to_merge');
    assert.equal(automatedExhausted.verdict, 'COMMENT');
  });

  it('parses multi-page --paginate --slurp JSON and builds --ref workflow dispatch args', () => {
    const slurped = JSON.stringify([
      [{ id: 1, state: 'COMMENTED' }, { id: 2, state: 'CHANGES_REQUESTED' }],
      [{ id: 3, state: 'APPROVED' }],
    ]);
    assert.deepEqual(
      parseSlurpedJsonArray(slurped).map((r) => r.id),
      [1, 2, 3],
    );
    assert.deepEqual(parseSlurpedJsonArray(''), []);

    assert.deepEqual(
      buildWorkflowDispatchArgs('on-demand-pr-review.yml', 'feat/auth-1', 42),
      ['workflow', 'run', 'on-demand-pr-review.yml', '--ref', 'feat/auth-1', '-f', 'pr_number=42'],
    );
  });

  it('formats inline review comments with path:line into blocking review feedback', () => {
    const feedback = formatBlockingReviewFeedback(
      [{ id: 99, state: 'CHANGES_REQUESTED', body: 'Please fix null handling', user: { login: 'reviewer-bot' } }],
      new Map([[99, [{ path: 'src/auth.js', line: 42, body: 'Guard against undefined token' }]]]),
    );
    assert.match(feedback, /Please fix null handling/);
    assert.match(feedback, /`src\/auth\.js:42`: Guard against undefined token/);
  });

  it('returns request_changes on CHANGES_REQUESTED unless superseded by newer APPROVED from same reviewer', () => {
    const blocked = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [
        { commit_id: 'abc1234', state: 'CHANGES_REQUESTED', body: 'Fix null check', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
    });
    assert.equal(blocked.action, 'request_changes');
    assert.equal(blocked.blockingReviews.length, 1);

    const superseded = evaluateReviewState({
      headSha: 'abc1234',
      reviews: [
        { commit_id: 'abc1234', state: 'CHANGES_REQUESTED', body: 'Fix null check', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
        { commit_id: 'abc1234', state: 'APPROVED', body: 'LGTM', user: { login: 'bot' }, submitted_at: '2026-01-01T00:02:00Z' },
      ],
    });
    assert.equal(superseded.action, 'ready_to_merge');
    assert.equal(superseded.verdict, 'APPROVE');
  });

  it('triggers manual workflow dispatch once when debounced/skipped or absent after grace period', () => {
    const skipped = evaluateReviewState({
      headSha: 'sha-new',
      reviews: [],
      workflowRuns: [{ headSha: 'sha-new', status: 'completed', conclusion: 'skipped' }],
      triggeredReviewSha: null,
    });
    assert.equal(skipped.action, 'trigger_workflow');

    // Already triggered once for this SHA -> wait instead of re-triggering
    const alreadyTriggered = evaluateReviewState({
      headSha: 'sha-new',
      reviews: [],
      workflowRuns: [{ headSha: 'sha-new', status: 'completed', conclusion: 'skipped' }],
      triggeredReviewSha: 'sha-new',
    });
    assert.equal(alreadyTriggered.action, 'wait');

    // No workflow runs after grace period -> trigger once
    const missingRun = evaluateReviewState({
      headSha: 'sha-new',
      reviews: [],
      workflowRuns: [],
      triggeredReviewSha: null,
      sincePushMs: 30_000,
      debounceGraceMs: 20_000,
    });
    assert.equal(missingRun.action, 'trigger_workflow');
  });

  it('waits while a review workflow is active and blocks on failed workflow', () => {
    const running = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [],
      workflowRuns: [{ headSha: 'sha-1', status: 'in_progress', databaseId: 99 }],
    });
    assert.equal(running.action, 'wait');

    const failed = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [],
      workflowRuns: [{ headSha: 'sha-1', status: 'completed', conclusion: 'failure' }],
    });
    assert.equal(failed.action, 'blocked');
  });

  it('supports repos without a review workflow (workflowEnabled=false) without triggering dispatch', async () => {
    const waiting = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [],
      workflowRuns: [],
      workflowEnabled: false,
      sincePushMs: 60_000,
    });
    assert.equal(waiting.action, 'wait');

    const approved = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [{ commit_id: 'sha-1', state: 'APPROVED', user: { login: 'human' }, submitted_at: '2026-01-01T00:01:00Z' }],
      workflowRuns: [],
      workflowEnabled: false,
    });
    assert.equal(approved.action, 'ready_to_merge');

    const dir = await makeTempDir();
    try {
      assert.equal(resolveReviewWorkflow(dir, 'on-demand-pr-review.yml').enabled, false);
      assert.equal(resolveReviewWorkflow(dir, 'none').enabled, false);

      const wfDir = path.join(dir, '.github', 'workflows');
      await fsp.mkdir(wfDir, { recursive: true });
      await fsp.writeFile(path.join(wfDir, 'on-demand-pr-review.yml'), 'name: review\n');
      assert.equal(resolveReviewWorkflow(dir, 'on-demand-pr-review.yml').enabled, true);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('End-to-end orchestrator scheduling, review-fix loop, and failure isolation', () => {
  it('runs parallel waves, handles REQUEST_CHANGES -> fresh fix -> APPROVE, unlocks dependents, and isolates blocked branches', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
        { id: 'pr-3', branch: 'feat/3', dependsOn: ['pr-1'] },
      ]);

      const { slices } = extractPlanSectionsFromMarkdown(
        '# Overview\nShared.\n\n## pr-1\nFirst.\n\n## pr-2\nSecond.\n\n## pr-3\nThird.\n',
        ['pr-1', 'pr-2', 'pr-3'],
      );

      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'e2e', repo: 'demo' }),
      );

      const shaByBranch = new Map();
      const workerCalls = [];
      const dispatchedBranches = [];

      const { state } = await runOrchestrator({
        opts: {
          slug: 'e2e',
          concurrency: 2,
          maxReviewRounds: 1,
          pollIntervalSec: 0.01,
          maxSteps: 10,
          timeoutSec: 30,
          workflow: 'on-demand-pr-review.yml',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async ({ pr }) => ({
            worktreePath: path.join(dir, 'wt', pr.id),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prId, prompt }) => {
            workerCalls.push({ prId, isFix: prompt.includes('Blocking Review Feedback'), prompt });
            if (prId === 'pr-2') {
              // Simulate non-zero exit on pr-2; pr-1 and pr-3 must still complete!
              return { code: 1, signal: null, timedOut: false, error: 'simulated failure' };
            }
            const branch = dag.find((p) => p.id === prId).branch;
            const prev = shaByBranch.get(branch);
            shaByBranch.set(branch, prev ? `${prId}-sha-2` : `${prId}-sha-1`);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async (_root, branch) => {
            const prIdx = dag.findIndex((p) => p.branch === branch);
            return { number: 100 + prIdx, headRefOid: shaByBranch.get(branch) };
          },
          fetchPrReviews: async (_root, prNumber) => {
            if (prNumber === 100) {
              const sha = shaByBranch.get('feat/1');
              if (sha === 'pr-1-sha-1') {
                return [
                  {
                    id: 501,
                    commit_id: 'pr-1-sha-1',
                    state: 'CHANGES_REQUESTED',
                    body: 'Add error handling',
                    user: { login: 'reviewer-bot' },
                    submitted_at: '2026-01-01T00:01:00Z',
                  },
                ];
              }
              // After fix push, first poll has skipped run (debounce), then approved after trigger
              if (dispatchedBranches.length === 0) {
                return [];
              }
              return [
                {
                  id: 502,
                  commit_id: 'pr-1-sha-2',
                  state: 'APPROVED',
                  body: 'Looks good',
                  user: { login: 'reviewer-bot' },
                  submitted_at: '2026-01-01T00:05:00Z',
                },
              ];
            }
            if (prNumber === 102) {
              return [
                {
                  id: 503,
                  commit_id: 'pr-3-sha-1',
                  state: 'APPROVED',
                  body: 'Clean',
                  user: { login: 'reviewer-bot' },
                  submitted_at: '2026-01-01T00:10:00Z',
                },
              ];
            }
            return [];
          },
          fetchPrReviewComments: async (_root, _prNumber, reviewId) => {
            if (reviewId === 501) {
              return [{ path: 'src/index.js', line: 17, body: 'Handle rejected promise' }];
            }
            return [];
          },
          fetchWorkflowRuns: async (_root, _wf, branch) => {
            if (branch === 'feat/1' && shaByBranch.get('feat/1') === 'pr-1-sha-2' && dispatchedBranches.length === 0) {
              return [{ headSha: 'pr-1-sha-2', status: 'completed', conclusion: 'skipped' }];
            }
            return [];
          },
          triggerReviewWorkflow: async (_root, _wf, _prNumber, branch) => {
            dispatchedBranches.push(branch);
          },
          fetchPrDiff: async () => 'diff --git a/a.js b/a.js\n+console.log(1)\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-1'].reviewRounds, 1);
      assert.equal(state.prs['pr-2'].status, 'blocked');
      assert.equal(state.prs['pr-3'].status, 'ready_to_merge');
      assert.deepEqual(dispatchedBranches, ['feat/1']);

      // Verify pr-1 had an implement call and a fresh fix call with inline comments, and pr-3 received pr-1's note path
      const pr1Calls = workerCalls.filter((c) => c.prId === 'pr-1');
      assert.equal(pr1Calls.length, 2);
      assert.equal(pr1Calls[0].isFix, false);
      assert.equal(pr1Calls[1].isFix, true);
      assert.match(pr1Calls[1].prompt, /Add error handling/);
      assert.match(pr1Calls[1].prompt, /`src\/index\.js:17`: Handle rejected promise/);

      const pr3Call = workerCalls.find((c) => c.prId === 'pr-3');
      assert.match(pr3Call.prompt, /notes\/pr-1\.md/);
      assert.doesNotMatch(pr3Call.prompt, /state\.json/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('transitions directly to awaiting_review on resume when existing worktree already has an open PR with commits ahead', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'resume-pr', repo: 'demo' });
      initial.prs['pr-1'].worktreePath = path.join(dir, 'wt', 'pr-1');
      await stateStore.saveInitial(initial);

      let workerInvocations = 0;

      const { state } = await runOrchestrator({
        opts: {
          slug: 'resume-pr',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 10,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: true,
          }),
          hasCommitsAhead: async () => true,
          runOpenCodeWorker: async () => {
            workerInvocations += 1;
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          fetchPrInfo: async () => ({ number: 88, headRefOid: 'existing-sha-1' }),
          fetchPrReviews: async () => [
            {
              id: 700,
              commit_id: 'existing-sha-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.equal(workerInvocations, 0, 'should skip re-running implementation worker');
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-1'].prNumber, 88);
      assert.equal(state.prs['pr-1'].headSha, 'existing-sha-1');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks PR blocked when maxReviewRounds is exhausted without looping infinitely', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'max-rounds', repo: 'demo' }),
      );

      let commitCount = 0;
      let fixCalls = 0;

      const { state } = await runOrchestrator({
        opts: {
          slug: 'max-rounds',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 10,
          timeoutSec: 30,
          workflow: 'on-demand-pr-review.yml',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            commitCount += 1;
            if (prompt.includes('Blocking Review Feedback')) {
              fixCalls += 1;
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 77, headRefOid: `sha-${commitCount}` }),
          fetchPrReviews: async () => [
            {
              commit_id: `sha-${commitCount}`,
              state: 'CHANGES_REQUESTED',
              body: 'Still broken',
              user: { login: 'bot' },
              submitted_at: '2026-01-01T00:01:00Z',
            },
          ],
          fetchWorkflowRuns: async () => [],
          fetchPrDiff: async () => '+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.equal(fixCalls, 2);
      assert.equal(state.prs['pr-1'].status, 'blocked');
      assert.equal(state.prs['pr-1'].reviewRounds, 2);
      assert.match(state.prs['pr-1'].lastError, /Exhausted max review rounds/i);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Draft PR ready-for-review handling', () => {
  it('marks a draft PR ready after implementation before transitioning to awaiting_review', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'draft-impl', repo: 'demo' }),
      );

      const markReadyCalls = [];
      const statusAtReadyCall = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'draft-impl',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
          keepDraft: false,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async () => ({ code: 0, signal: null, timedOut: false, error: null }),
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({
            number: 91,
            headRefOid: 'sha-draft-1',
            // Simulate GitHub flipping isDraft after `gh pr ready` runs.
            isDraft: markReadyCalls.length === 0,
          }),
          fetchPrReviews: async () => [
            {
              id: 800,
              commit_id: 'sha-draft-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          markPrReady: async (_root, prNumber) => {
            statusAtReadyCall.push(stateStore.getSnapshot().prs['pr-1'].status);
            markReadyCalls.push(prNumber);
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.deepEqual(markReadyCalls, [91]);
      // Must run after pr_opened is recorded but before awaiting_review.
      assert.deepEqual(statusAtReadyCall, ['pr_opened']);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-1'].prNumber, 91);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('skips gh pr ready for non-draft PRs', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'nodraft', repo: 'demo' }),
      );

      const markReadyCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'nodraft',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
          keepDraft: false,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async () => ({ code: 0, signal: null, timedOut: false, error: null }),
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 92, headRefOid: 'sha-ready-1', isDraft: false }),
          fetchPrReviews: async () => [
            {
              id: 801,
              commit_id: 'sha-ready-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          markPrReady: async (_root, prNumber) => {
            markReadyCalls.push(prNumber);
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.deepEqual(markReadyCalls, []);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks a draft PR ready on the resume path without re-running the worker', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'draft-resume', repo: 'demo' });
      initial.prs['pr-1'].worktreePath = path.join(dir, 'wt', 'pr-1');
      await stateStore.saveInitial(initial);

      const markReadyCalls = [];
      const statusAtReadyCall = [];
      let workerInvocations = 0;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'draft-resume',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
          keepDraft: false,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: true,
          }),
          hasCommitsAhead: async () => true,
          runOpenCodeWorker: async () => {
            workerInvocations += 1;
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          fetchPrInfo: async () => ({
            number: 93,
            headRefOid: 'existing-sha-1',
            isDraft: markReadyCalls.length === 0,
          }),
          fetchPrReviews: async () => [
            {
              id: 802,
              commit_id: 'existing-sha-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          markPrReady: async (_root, prNumber) => {
            statusAtReadyCall.push(stateStore.getSnapshot().prs['pr-1'].status);
            markReadyCalls.push(prNumber);
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.equal(workerInvocations, 0, 'should skip re-running implementation worker');
      assert.deepEqual(markReadyCalls, [93]);
      assert.deepEqual(statusAtReadyCall, ['pr_opened']);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('honors --keep-draft and leaves draft PRs untouched', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'keep-draft', repo: 'demo' }),
      );

      const parsed = parseCliArgs(['--slug', 's', '--plan', './p.md', '--dag', './d.json', '--keep-draft']);
      assert.equal(parsed.keepDraft, true);

      const markReadyCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'keep-draft',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async () => ({ code: 0, signal: null, timedOut: false, error: null }),
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 94, headRefOid: 'sha-keep-1', isDraft: true }),
          fetchPrReviews: async () => [
            {
              id: 803,
              commit_id: 'sha-keep-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          markPrReady: async (_root, prNumber) => {
            markReadyCalls.push(prNumber);
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
        },
      });

      assert.deepEqual(markReadyCalls, []);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('instructs the implement worker to open the PR ready for review, not draft', () => {
    const prompt = buildImplementPrompt({
      pr: { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
      planSlice: { combined: '# Plan\n\n## pr-1\nDo X.' },
      depNotePaths: [],
      ownNotePath: '/state/notes/pr-1.md',
      baseBranch: 'main',
    });
    assert.match(prompt, /ready for review/i);
    assert.match(prompt, /gh pr ready/i);
  });
});

describe('Full lifecycle state machine', () => {
  it('progresses awaiting_review -> fixing -> ready_to_merge -> merged with --until merged', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'full-cycle', repo: 'demo' }),
      );

      let sha = null;
      let fixCalls = 0;
      const markReadyCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'full-cycle',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            if (prompt.includes('Blocking Review Feedback')) {
              fixCalls += 1;
              sha = 'sha-2';
            } else {
              sha = 'sha-1';
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 95, headRefOid: sha, isDraft: false, state: 'OPEN' }),
          fetchPrReviews: async () => {
            if (sha === 'sha-1') {
              return [
                {
                  id: 901,
                  commit_id: 'sha-1',
                  state: 'CHANGES_REQUESTED',
                  body: 'Please handle the edge case',
                  user: { login: 'reviewer-bot' },
                  submitted_at: '2026-01-01T00:01:00Z',
                },
              ];
            }
            return [
              {
                id: 902,
                commit_id: 'sha-2',
                state: 'APPROVED',
                body: 'LGTM',
                user: { login: 'reviewer-bot' },
                submitted_at: '2026-01-01T00:02:00Z',
              },
            ];
          },
          fetchPrReviewComments: async () => [],
          fetchWorkflowRuns: async () => [],
          fetchPrDiff: async () => 'diff --git a/a.js b/a.js\n+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'MERGED',
          markPrReady: async (_root, prNumber) => {
            markReadyCalls.push(prNumber);
          },
        },
      });

      assert.equal(fixCalls, 1);
      assert.deepEqual(markReadyCalls, []);
      assert.equal(state.prs['pr-1'].reviewRounds, 1);
      assert.equal(state.prs['pr-1'].status, 'merged');
      assert.ok(reachesUntil(state.prs['pr-1'].status, 'merged'));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('treats failing CI as a fix round and reaches ready_to_merge once CI is green', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'ci-fix', repo: 'demo' }),
      );

      let sha = 'sha-1';
      let fixCalls = 0;
      let checksCalls = 0;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'ci-fix',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            if (prompt.includes('Blocking Review Feedback')) {
              fixCalls += 1;
              sha = 'sha-2';
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 96, headRefOid: sha, isDraft: false, state: 'OPEN' }),
          fetchPrReviews: async () => [
            {
              id: 903,
              commit_id: sha,
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer-bot' },
              submitted_at: '2026-01-01T00:02:00Z',
            },
          ],
          fetchPrReviewComments: async () => [],
          fetchPrChecks: async () => {
            checksCalls += 1;
            if (checksCalls <= 1) {
              return [{ name: 'tests', bucket: 'fail', state: 'fail' }];
            }
            return [];
          },
          fetchPrDiff: async () => 'diff --git a/a.js b/a.js\n+fix\n',
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.equal(fixCalls, 1);
      assert.equal(state.prs['pr-1'].reviewRounds, 1);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('waits on pending CI without consuming a fix round', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'ci-pending', repo: 'demo' }),
      );

      let fixCalls = 0;
      let checksCalls = 0;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'ci-pending',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            if (prompt.includes('Blocking Review Feedback')) {
              fixCalls += 1;
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 97, headRefOid: 'sha-1', isDraft: false, state: 'OPEN' }),
          fetchPrReviews: async () => [
            {
              id: 904,
              commit_id: 'sha-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer-bot' },
              submitted_at: '2026-01-01T00:02:00Z',
            },
          ],
          fetchPrChecks: async () => {
            checksCalls += 1;
            if (checksCalls <= 2) {
              return [{ name: 'e2e', bucket: 'pending', state: 'pending' }];
            }
            return [];
          },
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.equal(fixCalls, 0);
      assert.equal(state.prs['pr-1'].reviewRounds, 0);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI --dry-run and --status smoke tests', () => {
  it('validates example DAG and prints waves & prompts with --dry-run without side effects', async () => {
    const dir = await makeTempDir();
    try {
      const planPath = path.join(dir, 'plan.md');
      await fsp.writeFile(
        planPath,
        [
          '# Auth Overhaul',
          'Shared overview.',
          '',
          '## pr-1-schema',
          'Schema work.',
          '',
          '## pr-2-token-utils',
          'Token work.',
          '',
          '## pr-3-middleware',
          'Middleware work.',
          '',
          '## pr-4-endpoints',
          'Endpoints work.',
        ].join('\n'),
      );

      const stateRoot = path.join(dir, 'state-root');
      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'auth-overhaul',
        '--plan',
        planPath,
        '--dag',
        EXAMPLE_DAG_PATH,
        '--state-root',
        stateRoot,
        '--dry-run',
      ]);

      assert.match(stdout, /DRY RUN: auth-overhaul/);
      assert.match(stdout, /Wave 1: pr-1-schema.*pr-2-token-utils/);
      assert.match(stdout, /Wave 2: pr-3-middleware/);
      assert.match(stdout, /Wave 3: pr-4-endpoints/);
      assert.equal(fs.existsSync(stateRoot), false, '--dry-run must not create state directory');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('prints status table from state.json with --status', async () => {
    const dir = await makeTempDir();
    try {
      const stateRoot = path.join(dir, 'state-root');
      const repoDir = path.join(dir, 'my-repo');
      await fsp.mkdir(repoDir, { recursive: true });
      const statePath = path.join(stateRoot, 'my-repo', 'demo-slug', 'state.json');
      const store = new StateStore(statePath);
      await store.saveInitial({
        version: 1,
        slug: 'demo-slug',
        repo: 'my-repo',
        prs: {
          'pr-1': { id: 'pr-1', status: 'ready_to_merge', prNumber: 42, reviewRounds: 1, branch: 'feat/1', headSha: 'abcdef123456', lastError: null },
        },
      });

      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'demo-slug',
        '--repo',
        repoDir,
        '--state-root',
        stateRoot,
        '--status',
      ]);

      assert.match(stdout, /Slug: demo-slug/);
      assert.match(stdout, /pr-1\s+ready_to_merge\s+#42\s+1\s+feat\/1\s+abcdef1/);
      assert.match(formatStatusTable(store.getSnapshot()), /ready_to_merge=1/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('parses CLI flags and validates required arguments', () => {
    const parsed = parseCliArgs([
      '--slug',
      'plan-1',
      '--plan',
      './plan.md',
      '--dag',
      './dag.json',
      '--concurrency',
      '4',
      '--max-review-rounds',
      '5',
    ]);
    assert.equal(parsed.slug, 'plan-1');
    assert.equal(parsed.concurrency, 4);
    assert.equal(parsed.maxReviewRounds, 5);
    assert.equal(parsed.until, 'ready_to_merge');
    assert.equal(parsed.waitCi, true);

    const merged = parseCliArgs([
      '--slug', 'plan-1', '--plan', './plan.md', '--dag', './dag.json',
      '--until', 'merged', '--no-wait-ci',
    ]);
    assert.equal(merged.until, 'merged');
    assert.equal(merged.waitCi, false);

    assert.throws(
      () => parseCliArgs(['--slug', 's', '--plan', './p.md', '--dag', './d.json', '--until', 'done']),
      /Invalid --until/i,
    );
    assert.throws(() => parseCliArgs(['--slug', '../escape', '--status']), /Invalid --slug/i);

    const noPaths = parseCliArgs(['--slug', 'ok']);
    assert.equal(noPaths.plan, '');
    assert.equal(noPaths.dag, '');
    assert.throws(() => parseCliArgs([]), /Missing required flag: --slug/i);
  });

  it('builds minimal implement and fix prompts without state.json', () => {
    const implPrompt = buildImplementPrompt({
      pr: { id: 'pr-2', branch: 'feat/2', dependsOn: ['pr-1'] },
      planSlice: { combined: '# Plan\n\n## pr-2\nDo X.' },
      depNotePaths: ['/state/notes/pr-1.md'],
      ownNotePath: '/state/notes/pr-2.md',
      baseBranch: 'feat/1',
    });
    assert.match(implPrompt, /\/state\/notes\/pr-1\.md/);
    assert.match(implPrompt, /\/state\/notes\/pr-2\.md/);
    assert.doesNotMatch(implPrompt, /state\.json/);

    const fixPrompt = buildFixPrompt({
      pr: { id: 'pr-2', branch: 'feat/2' },
      prNumber: 7,
      reviewBody: 'Please fix edge case',
      prDiff: '+const x = 1;',
      ownNotePath: '/state/notes/pr-2.md',
      round: 1,
      maxRounds: 3,
    });
    assert.match(fixPrompt, /PR #7/);
    assert.match(fixPrompt, /Please fix edge case/);
    assert.match(fixPrompt, /\+const x = 1;/);
  });
});
describe('Opt-in --auto-merge', () => {
  it('parses --auto-merge/--merge-method, defaults off/squash, implies --until merged, rejects invalid methods', () => {
    const base = ['--slug', 's', '--plan', './plan.md', '--dag', './dag.json'];
    const defaults = parseCliArgs(base);
    assert.equal(defaults.autoMerge, false);
    assert.equal(defaults.mergeMethod, 'squash');
    assert.equal(defaults.until, 'ready_to_merge');

    const implied = parseCliArgs([...base, '--auto-merge']);
    assert.equal(implied.autoMerge, true);
    assert.equal(implied.mergeMethod, 'squash');
    assert.equal(implied.until, 'merged');

    const rebase = parseCliArgs([...base, '--auto-merge', '--merge-method', 'rebase']);
    assert.equal(rebase.mergeMethod, 'rebase');
    assert.equal(rebase.until, 'merged');

    const explicit = parseCliArgs([...base, '--auto-merge', '--until', 'ready_to_merge']);
    assert.equal(explicit.autoMerge, true);
    assert.equal(explicit.until, 'ready_to_merge');

    assert.throws(
      () => parseCliArgs([...base, '--merge-method', 'fast-forward']),
      /Invalid --merge-method/i,
    );

    const rebaseDefaults = parseCliArgs(base);
    assert.equal(rebaseDefaults.maxRebaseRounds, 2);
    assert.equal(parseCliArgs([...base, '--max-rebase-rounds', '0']).maxRebaseRounds, 0);
    assert.throws(() => parseCliArgs([...base, '--max-rebase-rounds=-1']), /Invalid --max-rebase-rounds/i);
    assert.equal(parseCliArgs(base).keepOpencodeSessions, false);
    assert.equal(parseCliArgs([...base, '--keep-opencode-sessions']).keepOpencodeSessions, true);
    assert.throws(() => parseCliArgs([...base, '--max-rebase-rounds', 'abc']), /Invalid --max-rebase-rounds/i);
  });

  it('shows autoMerge settings in the --dry-run header without merging', async () => {
    const dir = await makeTempDir();
    try {
      const planPath = path.join(dir, 'plan.md');
      await fsp.writeFile(planPath, '# Plan\n\n## pr-1\nWork.\n');
      const dagPath = path.join(dir, 'dag.json');
      await fsp.writeFile(dagPath, JSON.stringify([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]));

      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'automerge-dry',
        '--plan',
        planPath,
        '--dag',
        dagPath,
        '--state-root',
        path.join(dir, 'state-root'),
        '--model',
        'openrouter/test/model',
        '--auto-merge',
        '--dry-run',
      ]);

      assert.match(stdout, /autoMerge=true mergeMethod=squash/);
      assert.match(stdout, /until=merged/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves PRs at ready_to_merge without calling mergePr when --auto-merge is off', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'no-automerge', repo: 'demo' }),
      );

      const mergeCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'no-automerge',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async () => ({ code: 0, signal: null, timedOut: false, error: null }),
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 101, headRefOid: 'sha-1', isDraft: false }),
          fetchPrReviews: async () => [
            {
              id: 1001,
              commit_id: 'sha-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          mergePr: async (...args) => {
            mergeCalls.push(args);
          },
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(mergeCalls, []);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('auto-merges on ready_to_merge and unblocks multi-dependency PRs', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
        { id: 'pr-3', branch: 'feat/3', dependsOn: ['pr-1', 'pr-2'] },
      ]);
      const { slices } = extractPlanSectionsFromMarkdown(
        '# Plan\n\n## pr-1\nOne.\n\n## pr-2\nTwo.\n\n## pr-3\nThree.\n',
        ['pr-1', 'pr-2', 'pr-3'],
      );
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'automerge-e2e', repo: 'demo' }),
      );

      const shaByBranch = { 'feat/1': 'sha-1', 'feat/2': 'sha-2', 'feat/3': 'sha-3' };
      const numberByBranch = { 'feat/1': 111, 'feat/2': 112, 'feat/3': 113 };
      const mergedNumbers = new Set();
      const mergeCalls = [];
      const implementCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'automerge-e2e',
          concurrency: 2,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async ({ pr }) => ({
            worktreePath: path.join(dir, 'wt', pr.id),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prId, prompt }) => {
            if (!prompt.includes('Blocking Review Feedback')) {
              implementCalls.push(prId);
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async (_root, branch) => ({
            number: numberByBranch[branch],
            headRefOid: shaByBranch[branch],
            isDraft: false,
          }),
          fetchPrReviews: async (_root, prNumber) => {
            const sha = Object.entries(numberByBranch).find(([, n]) => n === prNumber)?.[0];
            return [
              {
                id: 2000 + prNumber,
                commit_id: sha ? shaByBranch[sha] : 'sha-x',
                state: 'APPROVED',
                body: 'LGTM',
                user: { login: 'reviewer' },
                submitted_at: '2026-01-01T00:05:00Z',
              },
            ];
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async (_root, prNumber) => (mergedNumbers.has(prNumber) ? 'MERGED' : 'OPEN'),
          mergePr: async (root, prNumber, method) => {
            mergeCalls.push({ root, prNumber, method });
            mergedNumbers.add(prNumber);
          },
          markPrReady: async () => {},
        },
      });

      assert.equal(mergeCalls.length, 3);
      assert.ok(mergeCalls.every((c) => c.method === 'squash'));
      assert.deepEqual(
        mergeCalls.map((c) => c.prNumber).sort(),
        [111, 112, 113],
      );
      assert.equal(state.prs['pr-1'].status, 'merged');
      assert.equal(state.prs['pr-2'].status, 'merged');
      assert.equal(state.prs['pr-3'].status, 'merged');
      // pr-3 (multi-dependency) only started implementing after both parents merged.
      assert.ok(implementCalls.includes('pr-3'));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks the PR blocked with the gh error when auto-merge fails', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'automerge-fail', repo: 'demo' }),
      );

      const mergeCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'automerge-fail',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async () => ({ code: 0, signal: null, timedOut: false, error: null }),
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 101, headRefOid: 'sha-1', isDraft: false }),
          fetchPrReviews: async () => [
            {
              id: 1002,
              commit_id: 'sha-1',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          mergePr: async () => {
            mergeCalls.push(101);
            throw new Error('gh pr merge 101 failed: Base branch was modified; pull and try again');
          },
          markPrReady: async () => {},
        },
      });

      // Exactly one merge attempt, then blocked (no infinite retry loop).
      assert.deepEqual(mergeCalls, [101]);
      assert.equal(state.prs['pr-1'].status, 'blocked');
      assert.match(state.prs['pr-1'].lastError, /Base branch was modified/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Worktree-safe repo name (resolveRepoInfo)', () => {
  it('returns the same canonical repo name from the main checkout and a linked worktree', async () => {
    const dir = await makeTempDir();
    try {
      const mainRepo = path.join(dir, 'my-cool-repo');
      await fsp.mkdir(mainRepo, { recursive: true });
      await execFileAsync('git', ['init'], { cwd: mainRepo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
      await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
      await fsp.writeFile(path.join(mainRepo, 'README.md'), 'hi\n');
      await execFileAsync('git', ['add', '.'], { cwd: mainRepo });
      await execFileAsync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
      const wt = path.join(dir, 'some-worktree');
      await execFileAsync('git', ['-C', mainRepo, 'worktree', 'add', wt]);

      const fromMain = await resolveRepoInfo(mainRepo);
      const fromWt = await resolveRepoInfo(wt);
      assert.equal(fromMain.isGitRepo, true);
      assert.equal(fromWt.isGitRepo, true);
      assert.equal(fromMain.name, 'my-cool-repo');
      assert.equal(fromWt.name, 'my-cool-repo');
      assert.notEqual(fromWt.root, fromMain.root);
      assert.equal(path.basename(fromWt.root), 'some-worktree');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Fix-flow worktree recovery (ENOENT)', () => {
  it('re-creates a missing worktree via prepareWorktree before spawning the fix worker', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'fix-wt', repo: 'demo' });
      // Simulate a deleted worktree: path recorded in state but absent on disk.
      initial.prs['pr-1'].status = 'awaiting_review';
      initial.prs['pr-1'].prNumber = 55;
      initial.prs['pr-1'].headSha = 'sha-1';
      initial.prs['pr-1'].worktreePath = path.join(dir, 'wt-gone', 'pr-1');
      await stateStore.saveInitial(initial);

      const events = [];
      let fixPushed = false;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'fix-wt',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            events.push('prepare');
            const fresh = path.join(dir, 'wt', 'pr-1');
            await fsp.mkdir(fresh, { recursive: true });
            return { worktreePath: fresh, baseBranch: 'main', baseRef: 'origin/main', existed: false };
          },
          runOpenCodeWorker: async () => {
            events.push('worker');
            fixPushed = true;
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({
            number: 55,
            headRefOid: fixPushed ? 'sha-2' : 'sha-1',
            isDraft: false,
          }),
          fetchPrReviews: async () =>
            fixPushed
              ? [
                  {
                    id: 3002,
                    commit_id: 'sha-2',
                    state: 'APPROVED',
                    body: 'LGTM',
                    user: { login: 'reviewer' },
                    submitted_at: '2026-01-01T00:06:00Z',
                  },
                ]
              : [
                  {
                    id: 3001,
                    commit_id: 'sha-1',
                    state: 'CHANGES_REQUESTED',
                    body: 'Fix it',
                    user: { login: 'bot' },
                    submitted_at: '2026-01-01T00:01:00Z',
                  },
                ],
          fetchPrReviewComments: async () => [],
          fetchPrDiff: async () => '+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      // prepareWorktree ran first to re-create the missing worktree, then the worker spawned.
      assert.deepEqual(events, ['prepare', 'worker']);
      assert.equal(state.prs['pr-1'].worktreePath, path.join(dir, 'wt', 'pr-1'));
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('GitHub-backed PR discovery & dag prNumber', () => {
  it('validates the optional dag prNumber as a positive integer', () => {
    const ok = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], prNumber: 42 }]);
    assert.equal(ok[0].prNumber, 42);
    const noNumber = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
    assert.equal(noNumber[0].prNumber, undefined);

    for (const bad of [0, -3, 1.5, '42', null, NaN]) {
      assert.throws(
        () => validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], prNumber: bad }]),
        /invalid prNumber/i,
      );
    }
  });

  it('seeds state prNumber from dag and prefers gh pr view over branch search', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], prNumber: 42 }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'bynumber', repo: 'demo' });
      assert.equal(initial.prs['pr-1'].prNumber, 42);
      await stateStore.saveInitial(initial);

      const workerCalls = [];
      const byNumberCalls = [];
      const branchCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'bynumber',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('must not prepare a worktree when the PR already exists');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          fetchPrByNumber: async (_root, prNumber) => {
            byNumberCalls.push(prNumber);
            return { number: 42, state: 'OPEN', headRefOid: 'sha-9', isDraft: false, headRefName: 'feat/1' };
          },
          fetchAnyPrForBranch: async (_root, branch) => {
            branchCalls.push(branch);
            return null;
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 42, headRefOid: 'sha-9', isDraft: false }),
          fetchPrReviews: async () => [
            {
              id: 4001,
              commit_id: 'sha-9',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(byNumberCalls, [42]);
      assert.deepEqual(branchCalls, []);
      assert.deepEqual(workerCalls, []);
      assert.equal(state.prs['pr-1'].prNumber, 42);
      assert.equal(state.prs['pr-1'].headSha, 'sha-9');
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks merged without implementing when GitHub already has a MERGED PR', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'already-merged', repo: 'demo' }),
      );

      const workerCalls = [];
      const byNumberCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'already-merged',
          concurrency: 1,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('must not prepare a worktree for an already-merged PR');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          fetchPrByNumber: async (_root, prNumber) => {
            byNumberCalls.push(prNumber);
            return null;
          },
          fetchAnyPrForBranch: async () => ({
            number: 201,
            state: 'MERGED',
            headRefOid: 'sha-m',
            isDraft: false,
          }),
          fetchPrMergeState: async () => 'MERGED',
        },
      });

      assert.deepEqual(byNumberCalls, []);
      assert.deepEqual(workerCalls, []);
      assert.equal(state.prs['pr-1'].status, 'merged');
      assert.equal(state.prs['pr-1'].prNumber, 201);
      assert.equal(state.prs['pr-1'].headSha, 'sha-m');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('enters review flow without implementing for existing OPEN PRs (draft and non-draft)', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
      ]);
      const { slices } = extractPlanSectionsFromMarkdown(
        '# Plan\n\n## pr-1\nOne.\n\n## pr-2\nTwo.\n',
        ['pr-1', 'pr-2'],
      );
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'already-open', repo: 'demo' }),
      );

      const workerCalls = [];
      const markReadyCalls = [];
      const draftSeen = new Set();
      const { state } = await runOrchestrator({
        opts: {
          slug: 'already-open',
          concurrency: 2,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('must not prepare a worktree when the PR already exists');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          fetchAnyPrForBranch: async (_root, branch) =>
            branch === 'feat/1'
              ? { number: 301, state: 'OPEN', headRefOid: 'sha-1', isDraft: false }
              : { number: 302, state: 'OPEN', headRefOid: 'sha-2', isDraft: true },
          fetchPrInfo: async (_root, branch) => {
            if (branch === 'feat/2' && !draftSeen.has(branch)) {
              draftSeen.add(branch);
              return { number: 302, headRefOid: 'sha-2', isDraft: true };
            }
            return {
              number: branch === 'feat/1' ? 301 : 302,
              headRefOid: branch === 'feat/1' ? 'sha-1' : 'sha-2',
              isDraft: false,
            };
          },
          fetchPrReviews: async (_root, prNumber) => [
            {
              id: 4000 + prNumber,
              commit_id: prNumber === 301 ? 'sha-1' : 'sha-2',
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async (_root, prNumber) => {
            markReadyCalls.push(prNumber);
          },
        },
      });

      assert.deepEqual(workerCalls, []);
      assert.deepEqual(markReadyCalls, [302]);
      assert.equal(state.prs['pr-1'].prNumber, 301);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-2'].prNumber, 302);
      assert.equal(state.prs['pr-2'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Concurrent fix workers', () => {
  it('starts fixing 2 PRs with CHANGES_REQUESTED concurrently when concurrency >= 2', async () => {
    const dir = await makeTempDir();
    const timeoutMs = 20000;
    const timers = new Set();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
      ]);
      const { slices } = extractPlanSectionsFromMarkdown(
        '# Plan\n\n## pr-1\nOne.\n\n## pr-2\nTwo.\n',
        ['pr-1', 'pr-2'],
      );
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'concurrent-fix', repo: 'demo' });
      for (const [id, prNumber, headSha] of [['pr-1', 601, 'sha-1'], ['pr-2', 602, 'sha-2']]) {
        initial.prs[id].status = 'awaiting_review';
        initial.prs[id].prNumber = prNumber;
        initial.prs[id].headSha = headSha;
      }
      await stateStore.saveInitial(initial);

      const branchOf = { 601: 'feat/1', 602: 'feat/2' };
      const shas = { 'feat/1': 'sha-1', 'feat/2': 'sha-2' };
      const started = [];
      let pass = 1;
      let releaseGate;
      const gate = new Promise((r) => {
        releaseGate = r;
      });
      const failAfterMs = (ms, message) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => {
            timers.delete(t);
            reject(new Error(message));
          }, ms);
          timers.add(t);
        });

      const runPromise = runOrchestrator({
        opts: {
          slug: 'concurrent-fix',
          concurrency: 2,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async ({ pr }) => {
            const fresh = path.join(dir, 'wt', pr.id);
            await fsp.mkdir(fresh, { recursive: true });
            return { worktreePath: fresh, baseBranch: 'main', baseRef: 'origin/main', existed: false };
          },
          runOpenCodeWorker: async ({ prId, prompt }) => {
            assert.match(prompt, /Blocking Review Feedback/);
            started.push(prId);
            if (started.length >= 2) {
              releaseGate();
            }
            // Prove overlap: the first worker stays in-flight until the second starts.
            await Promise.race([
              gate,
              failAfterMs(5000, `fix worker for ${prId} started alone; fix workers are not concurrent`),
            ]);
            pass = 2;
            shas[prId === 'pr-1' ? 'feat/1' : 'feat/2'] = `sha-fix-${prId}`;
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async (_root, branch) => ({
            number: branch === 'feat/1' ? 601 : 602,
            headRefOid: shas[branch],
            isDraft: false,
          }),
          fetchPrReviews: async (_root, prNumber) => [
            pass === 1
              ? {
                  id: 5000 + prNumber,
                  commit_id: shas[branchOf[prNumber]],
                  state: 'CHANGES_REQUESTED',
                  body: 'Fix it',
                  user: { login: 'bot' },
                  submitted_at: '2026-01-01T00:01:00Z',
                }
              : {
                  id: 6000 + prNumber,
                  commit_id: shas[branchOf[prNumber]],
                  state: 'APPROVED',
                  body: 'LGTM',
                  user: { login: 'reviewer' },
                  submitted_at: '2026-01-01T00:06:00Z',
                },
          ],
          fetchPrReviewComments: async () => [],
          fetchPrDiff: async () => '+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      const { state } = await Promise.race([
        runPromise,
        failAfterMs(timeoutMs, 'orchestrator did not finish; fix workers likely ran sequentially'),
      ]);

      assert.deepEqual([...started].sort(), ['pr-1', 'pr-2']);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-2'].status, 'ready_to_merge');
    } finally {
      for (const t of timers) {
        clearTimeout(t);
      }
      timers.clear();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Required model per PR (no silent default)', () => {
  it('throws with the missing PR IDs when neither DAG nor --model provides one', () => {
    const dag = validateDag([
      { id: 'PR-1', branch: 'feat/1', dependsOn: [], model: 'openrouter/a/m' },
      { id: 'PR-2', branch: 'feat/2', dependsOn: [] },
      { id: 'PR-3', branch: 'feat/3', dependsOn: [], model: 'openrouter/b/m' },
      { id: 'PR-4', branch: 'feat/4', dependsOn: [] },
    ]);

    assert.throws(() => assertPrModels(dag, ''), /Missing model for PR\(s\): PR-2, PR-4/);
    assert.throws(() => assertPrModels(dag, undefined), /Missing model for PR\(s\): PR-2, PR-4/);

    // Global --model satisfies every PR without its own.
    assertPrModels(dag, 'openrouter/global/m');

    // Per-PR model takes precedence over the global --model.
    assert.equal(resolvePrModel(dag.find((p) => p.id === 'PR-1'), 'openrouter/global/m'), 'openrouter/a/m');
    assert.equal(resolvePrModel(dag.find((p) => p.id === 'PR-2'), 'openrouter/global/m'), 'openrouter/global/m');
    assert.equal(resolvePrModel(dag.find((p) => p.id === 'PR-4'), 'openrouter/global/m'), 'openrouter/global/m');
    assert.equal(resolvePrModel(dag.find((p) => p.id === 'PR-4'), ''), '');
  });

  it('fails --dry-run without a model but still allows --status', async () => {
    const dir = await makeTempDir();
    try {
      const planPath = path.join(dir, 'plan.md');
      await fsp.writeFile(planPath, '# Plan\n\n## pr-1\nWork.\n');
      const dagPath = path.join(dir, 'dag.json');
      await fsp.writeFile(dagPath, JSON.stringify([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]));
      const stateRoot = path.join(dir, 'state-root');

      // --dry-run without any model: fail fast with the missing PR IDs.
      await assert.rejects(
        () =>
          execFileAsync(process.execPath, [
            SCRIPT_PATH,
            '--slug',
            'no-model',
            '--plan',
            planPath,
            '--dag',
            dagPath,
            '--state-root',
            stateRoot,
            '--dry-run',
          ]),
        /Missing model for PR\(s\): pr-1/,
      );

      // --status needs no DAG and no model.
      const repoDir = path.join(dir, 'my-repo');
      await fsp.mkdir(repoDir, { recursive: true });
      const statePath = path.join(stateRoot, 'my-repo', 'ok-slug', 'state.json');
      const store = new StateStore(statePath);
      await store.saveInitial({
        version: 1,
        slug: 'ok-slug',
        repo: 'my-repo',
        prs: {
          'pr-1': { id: 'pr-1', status: 'ready_to_merge', prNumber: 7, reviewRounds: 0, branch: 'feat/1', headSha: 'abc', lastError: null },
        },
      });
      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'ok-slug',
        '--repo',
        repoDir,
        '--state-root',
        stateRoot,
        '--status',
      ]);
      assert.match(stdout, /Slug: ok-slug/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Polling continues while fix workers run', () => {
  it('a third PR reaches ready_to_merge while two fix workers are still active', async () => {
    const dir = await makeTempDir();
    const timeoutMs = 20000;
    const timers = new Set();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [] },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [] },
        { id: 'pr-3', branch: 'feat/3', dependsOn: [] },
      ]);
      const { slices } = extractPlanSectionsFromMarkdown(
        '# Plan\n\n## pr-1\nOne.\n\n## pr-2\nTwo.\n\n## pr-3\nThree.\n',
        ['pr-1', 'pr-2', 'pr-3'],
      );
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'poll-during-fix', repo: 'demo' });
      const setup = { 'pr-1': [701, 'sha-1'], 'pr-2': [702, 'sha-2'], 'pr-3': [703, 'sha-3'] };
      for (const [id, [prNumber, headSha]] of Object.entries(setup)) {
        initial.prs[id].status = 'awaiting_review';
        initial.prs[id].prNumber = prNumber;
        initial.prs[id].headSha = headSha;
      }
      await stateStore.saveInitial(initial);

      const branchOf = { 701: 'feat/1', 702: 'feat/2', 703: 'feat/3' };
      const shas = { 'feat/1': 'sha-1', 'feat/2': 'sha-2', 'feat/3': 'sha-3' };
      const workersDone = [];
      let pass = 1;
      const failAfterMs = (ms, message) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => {
            timers.delete(t);
            reject(new Error(message));
          }, ms);
          timers.add(t);
        });

      const runPromise = runOrchestrator({
        opts: {
          slug: 'poll-during-fix',
          concurrency: 2,
          maxReviewRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'openrouter/test/model',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async ({ pr }) => {
            const fresh = path.join(dir, 'wt', pr.id);
            await fsp.mkdir(fresh, { recursive: true });
            return { worktreePath: fresh, baseBranch: 'main', baseRef: 'origin/main', existed: false };
          },
          runOpenCodeWorker: async ({ prId, prompt }) => {
            assert.match(prompt, /Blocking Review Feedback/);
            // Stay in-flight until the poll loop has moved pr-3 to
            // ready_to_merge without waiting for us.
            const deadline = Date.now() + 10000;
            while (stateStore.getSnapshot().prs['pr-3'].status !== 'ready_to_merge') {
              if (Date.now() > deadline) {
                throw new Error(`polling stalled while fix worker for ${prId} active`);
              }
              await new Promise((r) => setTimeout(r, 10));
            }
            pass = 2;
            shas[prId === 'pr-1' ? 'feat/1' : 'feat/2'] = `sha-fix-${prId}`;
            workersDone.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async (_root, branch) => ({
            number: branch === 'feat/1' ? 701 : branch === 'feat/2' ? 702 : 703,
            headRefOid: shas[branch],
            isDraft: false,
          }),
          fetchPrReviews: async (_root, prNumber) => [
            prNumber === 703 || pass === 2
              ? {
                  id: 7000 + prNumber,
                  commit_id: shas[branchOf[prNumber]],
                  state: 'APPROVED',
                  body: 'LGTM',
                  user: { login: 'reviewer' },
                  submitted_at: '2026-01-01T00:06:00Z',
                }
              : {
                  id: 7000 + prNumber,
                  commit_id: shas[branchOf[prNumber]],
                  state: 'CHANGES_REQUESTED',
                  body: 'Fix it',
                  user: { login: 'bot' },
                  submitted_at: '2026-01-01T00:01:00Z',
                },
          ],
          fetchPrReviewComments: async () => [],
          fetchPrDiff: async () => '+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      const { state } = await Promise.race([
        runPromise,
        failAfterMs(timeoutMs, 'orchestrator did not finish; polling likely blocked on fix workers'),
      ]);

      assert.deepEqual([...workersDone].sort(), ['pr-1', 'pr-2']);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-2'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-3'].status, 'ready_to_merge');
    } finally {
      for (const t of timers) {
        clearTimeout(t);
      }
      timers.clear();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Default plan/dag in the per-slug state dir', () => {
  it('--dry-run loads <stateDir>/plan.md and <stateDir>/dag.json when flags are omitted', async () => {
    const dir = await makeTempDir();
    try {
      const repoDir = path.join(dir, 'my-repo');
      await fsp.mkdir(repoDir, { recursive: true });
      await execFileAsync('git', ['init'], { cwd: repoDir });

      const stateRoot = path.join(dir, 'state-root');
      const slugDir = path.join(stateRoot, 'my-repo', 'auto-paths');
      await fsp.mkdir(slugDir, { recursive: true });
      await fsp.writeFile(path.join(slugDir, 'plan.md'), '# Plan\n\n## pr-1\nWork.\n');
      await fsp.writeFile(
        path.join(slugDir, 'dag.json'),
        JSON.stringify([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]),
      );

      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'auto-paths',
        '--model',
        'test/model',
        '--repo',
        repoDir,
        '--state-root',
        stateRoot,
        '--dry-run',
      ]);

      assert.match(stdout, /DRY RUN: auto-paths/);
      assert.match(stdout, /Wave 1: pr-1/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('explicit --plan/--dag still override the state-dir defaults', async () => {
    const dir = await makeTempDir();
    try {
      const repoDir = path.join(dir, 'my-repo');
      await fsp.mkdir(repoDir, { recursive: true });
      await execFileAsync('git', ['init'], { cwd: repoDir });

      const stateRoot = path.join(dir, 'state-root');
      const slugDir = path.join(stateRoot, 'my-repo', 'override-paths');
      await fsp.mkdir(slugDir, { recursive: true });
      await fsp.writeFile(path.join(slugDir, 'plan.md'), '# Ignored\n\n## pr-ignored\nNope.\n');
      await fsp.writeFile(
        path.join(slugDir, 'dag.json'),
        JSON.stringify([{ id: 'pr-ignored', branch: 'feat/ignored', dependsOn: [] }]),
      );

      const planPath = path.join(dir, 'custom-plan.md');
      await fsp.writeFile(planPath, '# Custom\n\n## pr-9\nReal work.\n');
      const dagPath = path.join(dir, 'custom-dag.json');
      await fsp.writeFile(dagPath, JSON.stringify([{ id: 'pr-9', branch: 'feat/9', dependsOn: [] }]));

      const { stdout } = await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--slug',
        'override-paths',
        '--model',
        'test/model',
        '--repo',
        repoDir,
        '--state-root',
        stateRoot,
        '--plan',
        planPath,
        '--dag',
        dagPath,
        '--dry-run',
      ]);

      assert.match(stdout, /Wave 1: pr-9/);
      assert.doesNotMatch(stdout, /pr-ignored/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Automatic rebase and conflict recovery', () => {
  it('clean-rebases a BEHIND PR with --force-with-lease and returns to awaiting_review without opencode', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });
      const initial = reconcileStateOnResume(null, dag, { slug: 'clean-rebase', repo: 'demo' });
      initial.prs['pr-1'].status = 'ready_to_merge';
      initial.prs['pr-1'].prNumber = 701;
      initial.prs['pr-1'].headSha = 'sha-old';
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const workerCalls = [];
      const mergeCalls = [];
      const gitCalls = [];
      let head = 'sha-old';
      let mergeabilityCalls = 0;
      let merged = false;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'clean-rebase',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('worktree already exists; must not re-prepare');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 701, headRefOid: head, isDraft: false }),
          fetchPrReviews: async () => [
            {
              id: 8001,
              commit_id: head,
              state: 'APPROVED',
              body: 'LGTM',
              user: { login: 'reviewer' },
              submitted_at: '2026-01-01T00:05:00Z',
            },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => (merged ? 'MERGED' : 'OPEN'),
          fetchPrMergeability: async () => {
            mergeabilityCalls += 1;
            return mergeabilityCalls <= 1
              ? { mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' }
              : { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
          },
          execGit: async (gitArgs, cwd) => {
            gitCalls.push({ gitArgs, cwd });
            const [cmd, ...rest] = gitArgs;
            if (cmd === 'fetch') {
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'rebase' && rest[0] === '--abort') {
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'rebase') {
              head = 'sha-new';
              return { code: 0, stdout: 'Successfully rebased', stderr: '' };
            }
            if (cmd === 'rev-parse') {
              return { code: 0, stdout: `${head}\n`, stderr: '' };
            }
            if (cmd === 'push') {
              assert.ok(gitArgs.includes('--force-with-lease'), 'rebase push must use --force-with-lease');
              return { code: 0, stdout: '', stderr: '' };
            }
            throw new Error(`unexpected git call: ${gitArgs.join(' ')}`);
          },
          mergePr: async (_root, prNumber, method) => {
            mergeCalls.push({ prNumber, method });
            merged = true;
          },
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(workerCalls, []);
      assert.equal(mergeCalls.length, 1);
      const rebaseIdx = gitCalls.findIndex((c) => c.gitArgs[0] === 'rebase' && c.gitArgs[1] !== '--abort');
      const pushIdx = gitCalls.findIndex((c) => c.gitArgs[0] === 'push');
      assert.ok(rebaseIdx >= 0 && pushIdx > rebaseIdx, 'rebase must precede the push');
      assert.ok(!gitCalls.some((c) => c.gitArgs[0] === 'rebase' && c.gitArgs[1] === '--abort'), 'no abort on a clean rebase');
      assert.equal(state.prs['pr-1'].status, 'merged');
      assert.equal(state.prs['pr-1'].headSha, 'sha-new');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('aborts a conflicting rebase, queues resolver workers within concurrency, and merges on new heads', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([
        { id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' },
        { id: 'pr-2', branch: 'feat/2', dependsOn: [], base: 'main' },
      ]);
      const { slices } = extractPlanSectionsFromMarkdown(
        '# Plan\n\n## pr-1\nOne.\n\n## pr-2\nTwo.\n',
        ['pr-1', 'pr-2'],
      );
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'conflict-rebase', repo: 'demo' });
      const setup = { 'pr-1': [701, 'sha-1'], 'pr-2': [702, 'sha-2'] };
      for (const [id, [prNumber, headSha]] of Object.entries(setup)) {
        initial.prs[id].status = 'ready_to_merge';
        initial.prs[id].prNumber = prNumber;
        initial.prs[id].headSha = headSha;
        initial.prs[id].worktreePath = path.join(dir, 'wt', id);
        await fsp.mkdir(initial.prs[id].worktreePath, { recursive: true });
      }
      await stateStore.saveInitial(initial);

      const branchOfWt = { 'pr-1': 'feat/1', 'pr-2': 'feat/2' };
      const heads = { 'feat/1': 'sha-1', 'feat/2': 'sha-2' };
      const resolved = { 'feat/1': false, 'feat/2': false };
      const workerCalls = [];
      const workerPrompts = [];
      const mergeCalls = [];
      const gitCalls = [];
      const mergedNumbers = new Set();
      const { state } = await runOrchestrator({
        opts: {
          slug: 'conflict-rebase',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 3,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('worktrees already exist; must not re-prepare');
          },
          runOpenCodeWorker: async ({ prId, prompt }) => {
            workerCalls.push(prId);
            workerPrompts.push(prompt);
            const branch = branchOfWt[prId];
            heads[branch] = `sha-fix-${prId}`;
            resolved[branch] = true;
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async (_root, branch) => ({
            number: branch === 'feat/1' ? 701 : 702,
            headRefOid: heads[branch],
            isDraft: false,
          }),
          fetchPrReviews: async (_root, prNumber) => {
            const branch = prNumber === 701 ? 'feat/1' : 'feat/2';
            return [
              {
                id: 8100 + prNumber,
                commit_id: heads[branch],
                state: 'APPROVED',
                body: 'LGTM',
                user: { login: 'reviewer' },
                submitted_at: '2026-01-01T00:05:00Z',
              },
            ];
          },
          fetchPrChecks: async () => [],
          fetchPrMergeState: async (_root, prNumber) => (mergedNumbers.has(prNumber) ? 'MERGED' : 'OPEN'),
          fetchPrMergeability: async (_root, prNumber) => {
            const branch = prNumber === 701 ? 'feat/1' : 'feat/2';
            return resolved[branch]
              ? { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }
              : { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
          },
          execGit: async (gitArgs, cwd) => {
            gitCalls.push({ gitArgs, cwd });
            const [cmd, ...rest] = gitArgs;
            if (cmd === 'fetch') {
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'rebase' && rest[0] === '--abort') {
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'rebase') {
              return { code: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict in a.js' };
            }
            if (cmd === 'rev-parse') {
              const id = path.basename(cwd);
              return { code: 0, stdout: `${heads[branchOfWt[id]]}\n`, stderr: '' };
            }
            if (cmd === 'push') {
              return { code: 0, stdout: '', stderr: '' };
            }
            throw new Error(`unexpected git call: ${gitArgs.join(' ')}`);
          },
          mergePr: async (_root, prNumber, method) => {
            mergeCalls.push({ prNumber, method });
            mergedNumbers.add(prNumber);
          },
          markPrReady: async () => {},
        },
      });

      // pr-2's resolver waited for capacity (concurrency 1): strictly ordered.
      assert.deepEqual(workerCalls, ['pr-1', 'pr-2']);
      assert.ok(workerPrompts.every((p) => /force-with-lease/.test(p) && /rebase/.test(p)));
      assert.ok(gitCalls.some((c) => c.gitArgs[0] === 'rebase' && c.gitArgs[1] === '--abort'), 'conflicts must be aborted');
      assert.equal(state.prs['pr-1'].rebaseRounds, 1);
      assert.equal(state.prs['pr-2'].rebaseRounds, 1);
      assert.equal(state.prs['pr-1'].status, 'merged');
      assert.equal(state.prs['pr-2'].status, 'merged');
      assert.deepEqual(
        mergeCalls.map((c) => c.prNumber).sort(),
        [701, 702],
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks blocked when rebase rounds are exhausted', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });
      const initial = reconcileStateOnResume(null, dag, { slug: 'exhaust-rounds', repo: 'demo' });
      initial.prs['pr-1'].status = 'ready_to_merge';
      initial.prs['pr-1'].prNumber = 701;
      initial.prs['pr-1'].headSha = 'sha-old';
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      let head = 'sha-old';
      let workerCalls = 0;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'exhaust-rounds',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 1,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('worktree already exists; must not re-prepare');
          },
          runOpenCodeWorker: async () => {
            workerCalls += 1;
            head = 'sha-r1';
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 701, headRefOid: head, isDraft: false }),
          fetchPrReviews: async () => [
            { id: 8201, commit_id: head, state: 'APPROVED', body: 'LGTM', user: { login: 'reviewer' }, submitted_at: '2026-01-01T00:05:00Z' },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          fetchPrMergeability: async () => ({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
          execGit: async (gitArgs) => {
            const [cmd, ...rest] = gitArgs;
            if (cmd === 'fetch' || (cmd === 'rebase' && rest[0] === '--abort')) {
              return { code: 0, stdout: '', stderr: '' };
            }
            if (cmd === 'rebase') {
              return { code: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict' };
            }
            if (cmd === 'rev-parse') {
              return { code: 0, stdout: `${head}\n`, stderr: '' };
            }
            if (cmd === 'push') {
              return { code: 0, stdout: '', stderr: '' };
            }
            throw new Error(`unexpected git call: ${gitArgs.join(' ')}`);
          },
          mergePr: async () => {
            throw new Error('merge must never be attempted while CONFLICTING');
          },
          markPrReady: async () => {},
        },
      });

      assert.equal(workerCalls, 1);
      assert.equal(state.prs['pr-1'].rebaseRounds, 1);
      assert.equal(state.prs['pr-1'].status, 'blocked');
      assert.match(state.prs['pr-1'].lastError, /Exhausted max rebase rounds/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('marks blocked immediately on non-recoverable merge errors and on disabled resolvers', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });
      const initial = reconcileStateOnResume(null, dag, { slug: 'merge-denied', repo: 'demo' });
      initial.prs['pr-1'].status = 'ready_to_merge';
      initial.prs['pr-1'].prNumber = 701;
      initial.prs['pr-1'].headSha = 'sha-old';
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const gitCalls = [];
      const workerCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'merge-denied',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 0,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('no recovery expected for a permission error');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 701, headRefOid: 'sha-old', isDraft: false }),
          fetchPrReviews: async () => [
            { id: 8301, commit_id: 'sha-old', state: 'APPROVED', body: 'LGTM', user: { login: 'reviewer' }, submitted_at: '2026-01-01T00:05:00Z' },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          fetchPrMergeability: async () => ({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }),
          execGit: async (gitArgs, cwd) => {
            gitCalls.push({ gitArgs, cwd });
            return { code: 0, stdout: '', stderr: '' };
          },
          mergePr: async () => {
            throw new Error('gh pr merge 701 failed: permission denied (403)');
          },
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(workerCalls, []);
      assert.deepEqual(gitCalls, []);
      assert.equal(state.prs['pr-1'].status, 'blocked');
      assert.match(state.prs['pr-1'].lastError, /permission denied/);

      assert.equal(isRecoverableMergeError(new Error('Pull request is not mergeable')), true);
      assert.equal(isRecoverableMergeError(new Error('permission denied (403)')), false);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks without spawning a resolver when --max-rebase-rounds is 0', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });
      const initial = reconcileStateOnResume(null, dag, { slug: 'rebase-disabled', repo: 'demo' });
      initial.prs['pr-1'].status = 'ready_to_merge';
      initial.prs['pr-1'].prNumber = 701;
      initial.prs['pr-1'].headSha = 'sha-old';
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const workerCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'rebase-disabled',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 0,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'merged',
          waitCi: true,
          autoMerge: true,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('worktree already exists; must not re-prepare');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 701, headRefOid: 'sha-old', isDraft: false }),
          fetchPrReviews: async () => [
            { id: 8401, commit_id: 'sha-old', state: 'APPROVED', body: 'LGTM', user: { login: 'reviewer' }, submitted_at: '2026-01-01T00:05:00Z' },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          fetchPrMergeability: async () => ({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
          execGit: async (gitArgs) => {
            const [cmd, ...rest] = gitArgs;
            if (cmd === 'fetch' || (cmd === 'rebase' && rest[0] === '--abort') || cmd === 'rebase') {
              return cmd === 'rebase' && rest[0] !== '--abort'
                ? { code: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict' }
                : { code: 0, stdout: '', stderr: '' };
            }
            throw new Error(`unexpected git call: ${gitArgs.join(' ')}`);
          },
          mergePr: async () => {
            throw new Error('merge must never be attempted while CONFLICTING');
          },
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(workerCalls, []);
      assert.equal(state.prs['pr-1'].status, 'blocked');
      assert.match(state.prs['pr-1'].lastError, /disabled/);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Detached worker wrapper and crash-resilient adoption', () => {
  it('writes an atomic exit.json on normal exit and on timeout', async () => {
    const dir = await makeTempDir();
    try {
      const runsDir = path.join(dir, 'runs');
      await fsp.mkdir(runsDir, { recursive: true });

      // Normal exit: child prints to the log and exits 3.
      const okSpec = {
        command: process.execPath,
        args: ['-e', 'console.log("hello-from-worker"); process.exit(3);'],
        cwd: dir,
        logPath: path.join(dir, 'ok.log'),
        timeoutSec: 30,
        configContent: '{}',
        exitFile: path.join(runsDir, 'ok.exit.json'),
      };
      const okSpecPath = path.join(runsDir, 'ok.spec.json');
      await fsp.writeFile(okSpecPath, JSON.stringify(okSpec));
      await execFileAsync(process.execPath, [SCRIPT_PATH, '--internal-worker-wrapper', okSpecPath]);

      const okExit = JSON.parse(await fsp.readFile(okSpec.exitFile, 'utf8'));
      assert.equal(okExit.code, 3);
      assert.equal(okExit.signal, null);
      assert.equal(okExit.timedOut, false);
      assert.ok(typeof okExit.pid === 'number');
      assert.ok(typeof okExit.finishedAt === 'string');
      assert.match(await fsp.readFile(okSpec.logPath, 'utf8'), /hello-from-worker/);
      assert.deepEqual(await fsp.readdir(runsDir), ['ok.exit.json', 'ok.spec.json']);

      // Timeout: child sleeps past timeoutSec; wrapper SIGTERMs then SIGKILLs it.
      const slowSpec = {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 60000);'],
        cwd: dir,
        logPath: path.join(dir, 'slow.log'),
        timeoutSec: 1,
        configContent: '{}',
        exitFile: path.join(runsDir, 'slow.exit.json'),
      };
      const slowSpecPath = path.join(runsDir, 'slow.spec.json');
      await fsp.writeFile(slowSpecPath, JSON.stringify(slowSpec));
      await execFileAsync(process.execPath, [SCRIPT_PATH, '--internal-worker-wrapper', slowSpecPath]);

      const slowExit = JSON.parse(await fsp.readFile(slowSpec.exitFile, 'utf8'));
      assert.equal(slowExit.timedOut, true);
      assert.ok(slowExit.signal === 'SIGTERM' || slowExit.signal === 'SIGKILL');

      // Helpers used by the adoption path agree with the on-disk format.
      assert.deepEqual(await readExitFile(slowSpec.exitFile), slowExit);
      assert.equal(normalizeExitResult(slowExit).timedOut, true);
      assert.equal(await readExitFile(path.join(runsDir, 'missing.exit.json')), null);
      assert.equal(await readExitFile(okSpec.logPath), null);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('adopts a live workerPid into activeWorkers and finalizes without re-running opencode', async () => {
    const dir = await makeTempDir();
    const timers = new Set();
    let liveChild = null;
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const runsDir = path.join(stateDir, 'runs');
      await fsp.mkdir(runsDir, { recursive: true });
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });

      // A live "worker": writes a successful exit file after ~1s, then sleeps.
      const exitFile = path.join(runsDir, 'pr-1.exit.json');
      liveChild = spawn(
        process.execPath,
        ['-e', `setTimeout(() => { require('fs').writeFileSync(${JSON.stringify(exitFile)}, JSON.stringify({ pid: process.pid, code: 0, signal: null, timedOut: false, error: null, finishedAt: new Date().toISOString() })); }, 1000); setTimeout(() => {}, 30000);`],
        { stdio: 'ignore', detached: true },
      );
      liveChild.unref();

      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const initial = reconcileStateOnResume(null, dag, { slug: 'adopt-live', repo: 'demo' });
      initial.prs['pr-1'].status = 'implementing';
      initial.prs['pr-1'].workerPid = liveChild.pid;
      initial.prs['pr-1'].workerKind = 'implement';
      initial.prs['pr-1'].workerExitFile = exitFile;
      initial.prs['pr-1'].workerStartedAt = new Date().toISOString();
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const workerCalls = [];
      const events = [];
      const failAfterMs = (ms, message) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => {
            timers.delete(t);
            reject(new Error(message));
          }, ms);
          timers.add(t);
        });

      const runPromise = runOrchestrator({
        opts: {
          slug: 'adopt-live',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: (level, scope, message) => {
          if (/Adopting live/.test(message)) {
            events.push(`adopted:${scope}`);
          }
        },
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('adopted worker already has a worktree; must not re-prepare');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 901, headRefOid: 'sha-adopted', isDraft: false }),
          fetchPrReviews: async () => [
            { id: 9001, commit_id: 'sha-adopted', state: 'APPROVED', body: 'LGTM', user: { login: 'reviewer' }, submitted_at: '2026-01-01T00:05:00Z' },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      const { state } = await Promise.race([runPromise, failAfterMs(20000, 'adopted worker never finalized')]);

      assert.deepEqual(workerCalls, [], 'no duplicate worker may spawn for the adopted PR');
      assert.deepEqual(events, ['adopted:pr-1']);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-1'].prNumber, 901);
      assert.equal(state.prs['pr-1'].workerPid, null);
    } finally {
      for (const t of timers) {
        clearTimeout(t);
      }
      timers.clear();
      if (liveChild && isProcessAlive(liveChild.pid)) {
        try {
          process.kill(liveChild.pid, 'SIGKILL');
        } catch {}
      }
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('finalizes a dead workerPid with code 0 immediately without re-running opencode', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });

      // A worker that already exited 0 while the orchestrator was down.
      const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      await new Promise((resolve) => dead.on('close', resolve));
      const exitFile = path.join(stateDir, 'runs', 'pr-1.exit.json');
      await fsp.mkdir(path.dirname(exitFile), { recursive: true });
      await fsp.writeFile(
        exitFile,
        JSON.stringify({ pid: dead.pid, code: 0, signal: null, timedOut: false, error: null, finishedAt: new Date().toISOString() }),
      );

      const initial = reconcileStateOnResume(null, dag, { slug: 'adopt-dead', repo: 'demo' });
      initial.prs['pr-1'].status = 'implementing';
      initial.prs['pr-1'].workerPid = dead.pid;
      initial.prs['pr-1'].workerKind = 'implement';
      initial.prs['pr-1'].workerExitFile = exitFile;
      initial.prs['pr-1'].workerStartedAt = new Date().toISOString();
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const workerCalls = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'adopt-dead',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => {
            throw new Error('finished worker needs no worktree prep');
          },
          runOpenCodeWorker: async ({ prId }) => {
            workerCalls.push(prId);
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 902, headRefOid: 'sha-done', isDraft: false }),
          fetchPrReviews: async () => [
            { id: 9002, commit_id: 'sha-done', state: 'APPROVED', body: 'LGTM', user: { login: 'reviewer' }, submitted_at: '2026-01-01T00:05:00Z' },
          ],
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.deepEqual(workerCalls, []);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.equal(state.prs['pr-1'].prNumber, 902);
      assert.equal(state.prs['pr-1'].workerPid, null);
      assert.equal(state.prs['pr-1'].workerExitFile, null);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('SIGUSR1 releases the lock and exits 0 with worker PIDs preserved', async () => {
    const dir = await makeTempDir();
    try {
      const lockPath = path.join(dir, 'orchestrator.lock');
      await acquirePidLock(lockPath, { pid: process.pid });

      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [], base: 'main' }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      const wt = path.join(dir, 'wt', 'pr-1');
      await fsp.mkdir(wt, { recursive: true });

      // A live worker that never writes its exit file (keeps running).
      const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000);'], {
        stdio: 'ignore',
        detached: true,
      });
      liveChild.unref();

      const initial = reconcileStateOnResume(null, dag, { slug: 'detach', repo: 'demo' });
      initial.prs['pr-1'].status = 'implementing';
      initial.prs['pr-1'].workerPid = liveChild.pid;
      initial.prs['pr-1'].workerKind = 'implement';
      initial.prs['pr-1'].workerExitFile = path.join(stateDir, 'runs', 'pr-1.exit.json');
      initial.prs['pr-1'].worktreePath = wt;
      await stateStore.saveInitial(initial);

      const logs = [];
      const runPromise = runOrchestrator({
        opts: {
          slug: 'detach',
          concurrency: 1,
          maxReviewRounds: 2,
          maxRebaseRounds: 2,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: 'test/model',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
          autoMerge: false,
          mergeMethod: 'squash',
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: (level, scope, message) => {
          logs.push(`[${level}] [${scope}] ${message}`);
        },
        deps: {
          // NOTE: signal handlers enabled so SIGUSR1 detaches mid-run.
          prepareWorktree: async () => {
            throw new Error('must not dispatch while detaching');
          },
          runOpenCodeWorker: async () => {
            throw new Error('must not spawn while detaching');
          },
        },
      });

      setTimeout(() => {
        process.kill(process.pid, 'SIGUSR1');
      }, 500);

      const { state, detached } = await runPromise;
      assert.equal(detached, true);
      assert.ok(
        logs.some((l) => /Detached with 1 active worker/.test(l)),
        `expected detach log, got: ${logs.join(' | ')}`,
      );

      // Mimic main()'s finally: release the lock, then assert state + liveness.
      await releasePidLock(lockPath, process.pid);
      assert.equal(fs.existsSync(lockPath), false);
      const snap = stateStore.getSnapshot();
      assert.equal(snap.prs['pr-1'].status, 'implementing');
      assert.equal(snap.prs['pr-1'].workerPid, liveChild.pid);
      assert.equal(isProcessAlive(liveChild.pid), true, 'detached worker must keep running');

      try {
        process.kill(liveChild.pid, 'SIGKILL');
      } catch {}
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe('Ephemeral per-worker XDG_DATA_HOME', () => {
  async function withFakeDataHome(dir, fn) {
    const fakeHome = path.join(dir, 'fakehome');
    await fsp.mkdir(path.join(fakeHome, 'opencode'), { recursive: true });
    const realAuth = path.join(fakeHome, 'opencode', 'auth.json');
    await fsp.writeFile(realAuth, '{"test":true}\n');
    const prev = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = fakeHome;
    try {
      return await fn({ fakeHome, realAuth });
    } finally {
      if (prev === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = prev;
      }
    }
  }

  function probeScript(capturePath, exitCode) {
    return (
      'const fs=require(\'fs\');' +
      `const cap=${JSON.stringify(capturePath)};` +
      'const xdg=process.env.XDG_DATA_HOME||\'\';' +
      'let auth=null;' +
      "try{const st=fs.lstatSync(xdg+'/opencode/auth.json');auth={link:st.isSymbolicLink(),target:null};try{auth.target=fs.readlinkSync(xdg+'/opencode/auth.json');}catch(e){}}catch(e){auth={error:String((e&&e.message)||e)};}" +
      `fs.writeFileSync(cap,JSON.stringify({xdg:xdg,auth:auth}));process.exit(${exitCode});`
    );
  }

  async function runWrapperProbe({ dir, exitCode, timeoutSec, keepSessions }) {
    const runsDir = path.join(dir, 'runs');
    await fsp.mkdir(runsDir, { recursive: true });
    const capturePath = path.join(dir, `capture-${exitCode}.json`);
    const logPath = path.join(dir, `probe-${exitCode}.log`);
    const exitFile = path.join(runsDir, `probe-${exitCode}.exit.json`);
    const spec = {
      command: process.execPath,
      args: ['-e', probeScript(capturePath, exitCode)],
      cwd: dir,
      logPath,
      timeoutSec,
      configContent: '{}',
      exitFile,
      keepSessions: keepSessions === true,
    };
    if (!keepSessions) {
      delete spec.keepSessions;
    }
    const specPath = path.join(runsDir, `probe-${exitCode}.spec.json`);
    await fsp.writeFile(specPath, JSON.stringify(spec));
    await execFileAsync(process.execPath, [SCRIPT_PATH, '--internal-worker-wrapper', specPath]);
    return { capture: JSON.parse(await fsp.readFile(capturePath, 'utf8')), exit: JSON.parse(await fsp.readFile(exitFile, 'utf8')) };
  }

  function tmpWorkerDirs() {
    return fsp.readdir(os.tmpdir()).then((entries) => entries.filter((e) => e.startsWith('opencode-worker-')));
  }

  it('isolates XDG_DATA_HOME with a linked auth.json and cleans up on exit 0 and non-zero exit', async () => {
    const dir = await makeTempDir();
    try {
      await withFakeDataHome(dir, async ({ fakeHome, realAuth }) => {
        const before = await tmpWorkerDirs();

        const ok = await runWrapperProbe({ dir, exitCode: 0, timeoutSec: 30 });
        assert.equal(ok.exit.code, 0);
        assert.ok(ok.capture.xdg.startsWith(path.join(os.tmpdir(), 'opencode-worker-')));
        assert.notEqual(ok.capture.xdg, fakeHome);
        assert.equal(ok.capture.auth.link, true);
        assert.equal(ok.capture.auth.target, realAuth);
        assert.equal(fs.existsSync(ok.capture.xdg), false);

        const failing = await runWrapperProbe({ dir, exitCode: 5, timeoutSec: 30 });
        assert.equal(failing.exit.code, 5);
        assert.ok(failing.capture.xdg.startsWith(path.join(os.tmpdir(), 'opencode-worker-')));
        assert.equal(failing.capture.auth.link, true);
        assert.equal(fs.existsSync(failing.capture.xdg), false);

        const after = await tmpWorkerDirs();
        assert.deepEqual(after, before);
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('cleans up the temp dir on worker timeout', async () => {
    const dir = await makeTempDir();
    try {
      await withFakeDataHome(dir, async () => {
        const runsDir = path.join(dir, 'runs');
        await fsp.mkdir(runsDir, { recursive: true });
        const logPath = path.join(dir, 'slow.log');
        const exitFile = path.join(runsDir, 'slow.exit.json');
        const spec = {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 60000);'],
          cwd: dir,
          logPath,
          timeoutSec: 1,
          configContent: '{}',
          exitFile,
        };
        const specPath = path.join(runsDir, 'slow.spec.json');
        await fsp.writeFile(specPath, JSON.stringify(spec));
        const before = await tmpWorkerDirs();
        await execFileAsync(process.execPath, [SCRIPT_PATH, '--internal-worker-wrapper', specPath]);
        const exit = JSON.parse(await fsp.readFile(exitFile, 'utf8'));
        assert.equal(exit.timedOut, true);
        const after = await tmpWorkerDirs();
        assert.deepEqual(after, before);
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('--keep-opencode-sessions preserves the inherited XDG_DATA_HOME without temp dirs', async () => {
    const dir = await makeTempDir();
    try {
      await withFakeDataHome(dir, async ({ fakeHome }) => {
        const before = await tmpWorkerDirs();
        const kept = await runWrapperProbe({ dir, exitCode: 0, timeoutSec: 30, keepSessions: true });
        assert.equal(kept.exit.code, 0);
        assert.equal(kept.capture.xdg, fakeHome);
        assert.deepEqual(await tmpWorkerDirs(), before);
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Non-blocking COMMENT triage (--max-comment-rounds)', () => {
  it('parses --max-comment-rounds (default 1; 0 disables; rejects invalid)', () => {
    const base = ['--slug', 's', '--plan', './plan.md', '--dag', './dag.json'];
    assert.equal(parseCliArgs(base).maxCommentRounds, 1);
    assert.equal(parseCliArgs([...base, '--max-comment-rounds', '0']).maxCommentRounds, 0);
    assert.equal(parseCliArgs([...base, '--max-comment-rounds', '3']).maxCommentRounds, 3);
    assert.throws(() => parseCliArgs([...base, '--max-comment-rounds=-1']), /Invalid --max-comment-rounds/i);
    assert.throws(() => parseCliArgs([...base, '--max-comment-rounds', 'abc']), /Invalid --max-comment-rounds/i);
    assert.throws(() => parseCliArgs([...base, '--max-comment-rounds', '1.5']), /Invalid --max-comment-rounds/i);
  });

  it('tracks commentRounds: 0 on init, defaults 0 on legacy resume, and resets to 0 on --retry-blocked', () => {
    const dag = validateDag([{ id: 'pr-1', branch: 'b1', dependsOn: [] }]);
    const fresh = reconcileStateOnResume(null, dag, { slug: 's', repo: 'demo' });
    assert.equal(fresh.prs['pr-1'].commentRounds, 0);

    const legacy = {
      version: 1,
      slug: 's',
      repo: 'demo',
      prs: {
        'pr-1': { id: 'pr-1', branch: 'b1', dependsOn: [], status: 'awaiting_review', prNumber: 10, headSha: 'aaa', reviewRounds: 2 },
      },
    };
    const resumed = reconcileStateOnResume(legacy, dag, { slug: 's', repo: 'demo' });
    assert.equal(resumed.prs['pr-1'].commentRounds, 0);

    const blocked = {
      version: 1,
      slug: 's',
      repo: 'demo',
      prs: {
        'pr-1': { id: 'pr-1', branch: 'b1', dependsOn: [], status: 'blocked', prNumber: 10, headSha: 'aaa', reviewRounds: 2, commentRounds: 1, rebaseRounds: 1, lastError: 'x' },
      },
    };
    const retried = reconcileStateOnResume(blocked, dag, { slug: 's', repo: 'demo', retryBlocked: true });
    assert.equal(retried.prs['pr-1'].commentRounds, 0);
    assert.equal(retried.prs['pr-1'].reviewRounds, 0);
    assert.equal(retried.prs['pr-1'].status, 'pending');
  });

  it('explicit APPROVED review skips comment_triage and goes straight to ready_to_merge', () => {
    const approved = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', state: 'COMMENTED', body: 'nit: typo', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
        { commit_id: 'sha-1', state: 'APPROVED', body: 'LGTM', user: { login: 'other' }, submitted_at: '2026-01-01T00:02:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 0,
      maxCommentRounds: 1,
    });
    assert.equal(approved.action, 'ready_to_merge');
    assert.equal(approved.verdict, 'APPROVE');
    assert.equal(approved.action === 'comment_triage', false);
  });

  it('COMMENT review with findings triggers comment_triage once (commentRounds 0 -> 1)', () => {
    const triage = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', id: 11, state: 'COMMENTED', body: 'Consider handling edge case', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 0,
      maxCommentRounds: 1,
    });
    assert.equal(triage.action, 'comment_triage');
    assert.equal(triage.commentReviews.length, 1);

    const exhausted = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', id: 11, state: 'COMMENTED', body: 'Consider handling edge case', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 1,
      maxCommentRounds: 1,
    });
    assert.equal(exhausted.action, 'ready_to_merge');
    assert.equal(exhausted.verdict, 'COMMENT');

    const disabled = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', id: 11, state: 'COMMENTED', body: 'Consider handling edge case', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 0,
      maxCommentRounds: 0,
    });
    assert.equal(disabled.action, 'ready_to_merge');
    assert.equal(disabled.verdict, 'COMMENT');
  });

  it('COMMENT with empty body but inline findings still triggers comment_triage', () => {
    const triage = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', id: 21, state: 'COMMENTED', body: '', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 0,
      maxCommentRounds: 1,
      inlineComments: [{ path: 'src/a.js', line: 3, body: 'inline nit' }],
    });
    assert.equal(triage.action, 'comment_triage');

    const empty = evaluateReviewState({
      headSha: 'sha-1',
      reviews: [
        { commit_id: 'sha-1', id: 21, state: 'COMMENTED', body: '  ', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
      ],
      workflowRuns: [],
      workflowEnabled: false,
      commentRounds: 0,
      maxCommentRounds: 1,
      inlineComments: [],
    });
    assert.equal(empty.action, 'ready_to_merge');
    assert.equal(empty.verdict, 'COMMENT');
  });

  it('builds a non-blocking comment-triage prompt (objective review; no-op on pure nits)', () => {
    const prompt = buildCommentTriagePrompt({
      pr: { id: 'pr-1', branch: 'feat/1' },
      prNumber: 42,
      reviewBody: 'nit: rename variable',
      prDiff: '+const x = 1;',
      ownNotePath: '/state/notes/pr-1.md',
      round: 1,
      maxRounds: 1,
    });
    assert.match(prompt, /PR #42/);
    assert.match(prompt, /non-blocking/i);
    assert.match(prompt, /Review each non-blocking finding objectively/);
    assert.match(prompt, /pure nits, stylistic preferences, or false positives/);
    assert.match(prompt, /make NO code changes/);
    assert.match(prompt, /\+const x = 1;/);
  });

  it('triage worker that pushes a new commit returns PR to awaiting_review (then ready on APPROVE)', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'triage-push', repo: 'demo' }),
      );

      let sha = 'sha-1';
      let triageCalls = 0;
      const prompts = [];
      const { state } = await runOrchestrator({
        opts: {
          slug: 'triage-push',
          concurrency: 1,
          maxReviewRounds: 2,
          maxCommentRounds: 1,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            prompts.push(prompt);
            if (prompt.includes('comment-triage')) {
              triageCalls += 1;
              sha = 'sha-2';
            }
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 61, headRefOid: sha, isDraft: false }),
          fetchPrReviews: async () => {
            if (sha === 'sha-1') {
              return [
                { id: 611, commit_id: 'sha-1', state: 'COMMENTED', body: 'Consider null check', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
              ];
            }
            return [
              { id: 612, commit_id: 'sha-2', state: 'APPROVED', body: 'LGTM', user: { login: 'bot' }, submitted_at: '2026-01-01T00:02:00Z' },
            ];
          },
          fetchPrReviewComments: async () => [],
          fetchPrDiff: async () => '+fix\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.equal(triageCalls, 1);
      assert.equal(state.prs['pr-1'].commentRounds, 1);
      assert.equal(state.prs['pr-1'].reviewRounds, 0);
      assert.equal(state.prs['pr-1'].headSha, 'sha-2');
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
      assert.ok(prompts.some((p) => p.includes('comment-triage')));
      assert.ok(prompts.some((p) => p.includes('Consider null check')));
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('triage worker with no new commit exits 0 and advances straight to ready_to_merge (never blocked)', async () => {
    const dir = await makeTempDir();
    try {
      const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
      const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
      const stateDir = path.join(dir, 'state');
      const stateStore = new StateStore(path.join(stateDir, 'state.json'));
      await stateStore.saveInitial(
        reconcileStateOnResume(null, dag, { slug: 'triage-noop', repo: 'demo' }),
      );

      let triageCalls = 0;
      const { state } = await runOrchestrator({
        opts: {
          slug: 'triage-noop',
          concurrency: 1,
          maxReviewRounds: 2,
          maxCommentRounds: 1,
          pollIntervalSec: 0.01,
          maxSteps: 0,
          maxFixSteps: 0,
          timeoutSec: 30,
          workflow: 'none',
          worktreeRoot: path.join(dir, 'wt'),
          model: '',
          effort: '',
          keepDraft: false,
          until: 'ready_to_merge',
          waitCi: true,
        },
        dag,
        planSlices: slices,
        repoInfo: { root: dir, name: 'demo', isGitRepo: true },
        stateDir,
        stateStore,
        gitMutex: new AsyncMutex(),
        log: () => {},
        deps: {
          disableSignalHandlers: true,
          prepareWorktree: async () => ({
            worktreePath: path.join(dir, 'wt', 'pr-1'),
            baseBranch: 'main',
            baseRef: 'origin/main',
            existed: false,
          }),
          runOpenCodeWorker: async ({ prompt }) => {
            if (prompt.includes('comment-triage')) {
              triageCalls += 1;
            }
            // No SHA change: pure nits, no code changes.
            return { code: 0, signal: null, timedOut: false, error: null };
          },
          hasWorktreeConflicts: async () => false,
          fetchPrInfo: async () => ({ number: 62, headRefOid: 'sha-1', isDraft: false }),
          fetchPrReviews: async () => [
            { id: 621, commit_id: 'sha-1', state: 'COMMENTED', body: 'nit: rename var', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
          ],
          fetchPrReviewComments: async () => [],
          fetchPrDiff: async () => '+x\n',
          fetchPrChecks: async () => [],
          fetchPrMergeState: async () => 'OPEN',
          markPrReady: async () => {},
        },
      });

      assert.equal(triageCalls, 1);
      assert.equal(state.prs['pr-1'].commentRounds, 1);
      assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('second COMMENT after commentRounds >= max (or --max-comment-rounds 0) goes straight to ready_to_merge without looping', async () => {
    for (const maxCommentRounds of [1, 0]) {
      const dir = await makeTempDir();
      try {
        const dag = validateDag([{ id: 'pr-1', branch: 'feat/1', dependsOn: [] }]);
        const { slices } = extractPlanSectionsFromMarkdown('# Plan\n\n## pr-1\nWork.\n', ['pr-1']);
        const stateDir = path.join(dir, 'state');
        const stateStore = new StateStore(path.join(stateDir, 'state.json'));
        const initial = reconcileStateOnResume(null, dag, { slug: `triage-exhausted-${maxCommentRounds}`, repo: 'demo' });
        if (maxCommentRounds === 1) {
          initial.prs['pr-1'].commentRounds = 1;
        }
        await stateStore.saveInitial(initial);

        let workerCalls = 0;
        const { state } = await runOrchestrator({
          opts: {
            slug: `triage-exhausted-${maxCommentRounds}`,
            concurrency: 1,
            maxReviewRounds: 2,
            maxCommentRounds,
            pollIntervalSec: 0.01,
            maxSteps: 0,
            maxFixSteps: 0,
            timeoutSec: 30,
            workflow: 'none',
            worktreeRoot: path.join(dir, 'wt'),
            model: '',
            effort: '',
            keepDraft: false,
            until: 'ready_to_merge',
            waitCi: true,
          },
          dag,
          planSlices: slices,
          repoInfo: { root: dir, name: 'demo', isGitRepo: true },
          stateDir,
          stateStore,
          gitMutex: new AsyncMutex(),
          log: () => {},
          deps: {
            disableSignalHandlers: true,
            prepareWorktree: async () => ({
              worktreePath: path.join(dir, 'wt', 'pr-1'),
              baseBranch: 'main',
              baseRef: 'origin/main',
              existed: false,
            }),
            runOpenCodeWorker: async () => {
              workerCalls += 1;
              return { code: 0, signal: null, timedOut: false, error: null };
            },
            hasWorktreeConflicts: async () => false,
            fetchPrInfo: async () => ({ number: 63, headRefOid: 'sha-1', isDraft: false }),
            fetchPrReviews: async () => [
              { id: 631, commit_id: 'sha-1', state: 'COMMENTED', body: 'another nit', user: { login: 'bot' }, submitted_at: '2026-01-01T00:01:00Z' },
            ],
            fetchPrReviewComments: async () => [],
            fetchPrDiff: async () => '+x\n',
            fetchPrChecks: async () => [],
            fetchPrMergeState: async () => 'OPEN',
            markPrReady: async () => {},
          },
        });

        assert.equal(workerCalls, 1, `maxCommentRounds=${maxCommentRounds}: only the implement worker should run`);
        assert.equal(state.prs['pr-1'].status, 'ready_to_merge');
        assert.equal(state.prs['pr-1'].commentRounds, maxCommentRounds === 1 ? 1 : 0);
      } finally {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    }
  });
});
