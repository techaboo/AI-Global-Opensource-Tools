import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { ROOT } from './catalog.mjs';

// A workflow file that fails to parse silently disables a scheduled bot
// (GitHub just records a "workflow file issue"), so parse every one in CI.
const dir = join(ROOT, '.github/workflows');

describe('GitHub workflow files', () => {
  it('publishes the stats snapshot even when some repos failed to refresh', () => {
    const wf = parseDocument(readFileSync(join(dir, 'refresh-stars.yml'), 'utf8')).toJS();
    const publish = wf.jobs.refresh.steps.find(s => s.name === 'Publish snapshot to live-data');
    // fetch-stars exits 1 after writing a partial snapshot, which holds the 404 history.
    expect(publish.if).toBe("${{ !cancelled() && steps.fetch.conclusion != 'skipped' }}");
  });

  it('alerts from a separate job, so a timeout or bad token is still reported', () => {
    for (const file of ['discover-tools.yml', 'refresh-stars.yml', 'deploy-pages.yml']) {
      const { alert } = parseDocument(readFileSync(join(dir, file), 'utf8')).toJS().jobs;
      expect(alert.needs, file).toBeTruthy();
      expect(alert.steps[0].with?.token, file).toBeUndefined();
    }
  });

  it('runs the weekly site audit with read-only repository access', () => {
    const wf = parseDocument(readFileSync(join(dir, 'site-audit.yml'), 'utf8')).toJS();
    expect(wf.on.schedule[0].cron).toBe('0 8 * * 1');
    expect(wf.permissions).toEqual({ contents: 'read', issues: 'write', actions: 'read', 'pull-requests': 'read' });
    const run = wf.jobs.audit.steps.find(s => s.name === 'Run the audit');
    expect(run.run).toBe('node scripts/site-audit.mjs --close-stale-alerts');
  });

  it('pins every action to a commit SHA', () => {
    for (const file of readdirSync(dir)) {
      for (const [, ref] of readFileSync(join(dir, file), 'utf8').matchAll(/uses:\s*(\S+)/g)) expect(ref, file).toMatch(/@[0-9a-f]{40}$/);
    }
  });

  it('never interpolates untrusted input into a shell script', () => {
    for (const file of readdirSync(dir)) {
      const wf = parseDocument(readFileSync(join(dir, file), 'utf8')).toJS();
      for (const job of Object.values(wf.jobs)) {
        for (const step of job.steps ?? []) expect(step.run ?? '', file).not.toMatch(/\$\{\{\s*(inputs|github\.event)\./);
      }
    }
  });

  it('runs the daily pipeline in order: pull, re-check, prune, discover, verify, publish', () => {
    const wf = parseDocument(readFileSync(join(dir, 'discover-tools.yml'), 'utf8')).toJS();
    const runs = wf.jobs.pipeline.steps.map(s => s.run ?? '').join('\n');
    const order = ['live-data.mjs pull', 'fetch-stars.mjs --update', 'prune-stale.mjs', 'discover-tools.mjs', 'verify-catalog.mjs', 'open-bot-pr.sh', 'check-live.mjs'];
    const at = order.map(marker => runs.indexOf(marker));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThanOrEqual(0);
  });

  // An expired PAT stopped every bot run on 2026-11-26: `secrets.PAT || GITHUB_TOKEN`
  // only falls back when the secret is empty, not when GitHub rejects it.
  for (const [file, job] of [['discover-tools.yml', 'pipeline'], ['refresh-stars.yml', 'refresh']]) {
    it(`${file} checks the PAT before checkout and falls back to the built-in token`, () => {
      const text = readFileSync(join(dir, file), 'utf8');
      const wf = parseDocument(text).toJS();
      const [pick, checkout] = wf.jobs[job].steps;
      expect(pick.name).toBe('Pick a working bot token');
      expect(pick.env.PAT).toBe('${{ secrets.KIMI_GITHUB_API }}');
      expect(pick.env.FALLBACK).toBe('${{ github.token }}');
      expect(pick.run).toContain('BOT_TOKEN_KIND=');
      expect(checkout.uses).toMatch(/^actions\/checkout@/);
      expect(checkout.with.token).toBe('${{ env.BOT_TOKEN }}');
      // The PAT is read in exactly one place; everything else uses the checked token.
      expect(text.match(/secrets\.KIMI_GITHUB_API/g)).toHaveLength(1);
      expect(wf.jobs[job].outputs.pat).toBe('${{ steps.token.outputs.pat }}');
      expect(wf.jobs['token-alert'].if).toContain(`needs.${job}.outputs.pat == 'failed'`);
      expect(wf.permissions.actions).toBe('write');
    });
  }

  // GitHub blocks pull_request_target in public repositories by default from
  // 2026-12-02: every Dependabot auto-merge run then ended in startup_failure.
  it('uses no pull_request_target trigger', () => {
    for (const file of readdirSync(dir)) {
      const on = parseDocument(readFileSync(join(dir, file), 'utf8')).toJS().on;
      expect(Object.keys(on ?? {}), file).not.toContain('pull_request_target');
    }
  });

  it('auto-merges Dependabot PRs only after a successful CI pull_request run, without PR code', () => {
    const wf = parseDocument(readFileSync(join(dir, 'dependabot-automerge.yml'), 'utf8')).toJS();
    expect(wf.on.workflow_run).toEqual({ workflows: ['CI'], types: ['completed'] });
    const job = wf.jobs.automerge;
    expect(job.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(job.if).toContain("github.event.workflow_run.event == 'pull_request'");
    const [checkout, merge] = job.steps;
    expect(checkout.with.ref).toBe('${{ github.event.repository.default_branch }}');
    expect(checkout.with['persist-credentials']).toBe(false);
    expect(merge.run).toBe('bash scripts/dependabot-automerge.sh');
  });

  it('lets the bot start CI, whose checks branch protection requires', () => {
    const wf = parseDocument(readFileSync(join(dir, 'ci.yml'), 'utf8')).toJS();
    expect(Object.keys(wf.on)).toContain('workflow_dispatch');
  });

  for (const file of readdirSync(dir).filter(f => /\.ya?ml$/.test(f))) {
    it(`${file} is valid YAML with triggers and jobs`, () => {
      const doc = parseDocument(readFileSync(join(dir, file), 'utf8'));
      expect(doc.errors.map(e => e.message)).toEqual([]);
      const wf = doc.toJS();
      expect(wf.on).toBeTruthy();
      expect(Object.keys(wf.jobs ?? {}).length).toBeGreaterThan(0);
    });
  }
});

// Runs open-bot-pr.sh against stub git/gh/npm that log their arguments.
function runBotPr(env) {
  const bin = mkdtempSync(join(tmpdir(), 'bot-pr-'));
  const log = join(bin, 'calls.log');
  const stub = body => `#!/usr/bin/env bash\necho "$(basename "$0") $*" >> "$STUB_LOG"\n${body}\n`;
  const stubs = {
    // `git diff --quiet` fails: there is a catalog change to publish.
    git: stub('case "$1" in diff) exit 1 ;; rev-parse) echo abc123 ;; esac; exit 0'),
    gh: stub('case "$*" in *"--state open"*) echo "" ;; *"--state all"*) echo MERGED ;; esac; exit 0'),
    npm: stub('exit 0'),
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  try {
    // cygpath only exists in Git Bash on Windows; on Linux the path is already POSIX.
    const script = 'stubs="$(cygpath -u "$STUBS" 2>/dev/null || echo "$STUBS")"; export STUB_LOG="$stubs/calls.log"; '
      + 'PATH="$stubs:$PATH" bash scripts/open-bot-pr.sh bot/test "test title"';
    const result = spawnSync('bash', ['-c', script], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, STUBS: bin, BOT_TOKEN_KIND: '', SKIP_DEPLOY_DISPATCH: '', ...env },
    });
    return { status: result.status, output: result.stdout + result.stderr, calls: readFileSync(log, 'utf8') };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe('open-bot-pr.sh', () => {
  it('starts CI and the Pages deploy itself on the built-in token', () => {
    const { status, output, calls } = runBotPr({ BOT_TOKEN_KIND: 'github' });
    expect(status, output).toBe(0);
    expect(calls).toContain('gh workflow run ci.yml --ref bot/test');
    expect(calls).toContain('gh workflow run deploy-pages.yml --ref main');
  });

  it('leaves the deploy to the caller when asked', () => {
    const { status, output, calls } = runBotPr({ BOT_TOKEN_KIND: 'github', SKIP_DEPLOY_DISPATCH: '1' });
    expect(status, output).toBe(0);
    expect(calls).toContain('gh workflow run ci.yml --ref bot/test');
    expect(calls).not.toContain('deploy-pages.yml');
  });

  it('relies on the PAT push to trigger CI, but still starts the deploy after the merge', () => {
    // An auto-merge armed earlier by the built-in token merges as github-actions and triggers no push deploy (2026-12-09, PR #121).
    const { status, output, calls } = runBotPr({ BOT_TOKEN_KIND: 'pat' });
    expect(status, output).toBe(0);
    expect(calls).toContain('gh pr create --base main --head bot/test');
    expect(calls).not.toContain('gh workflow run ci.yml');
    expect(calls).toContain('gh workflow run deploy-pages.yml --ref main');
  });
});

// Runs dependabot-automerge.sh against a stub gh that answers from env vars.
function runAutomerge({ pr = '7', message = '', patOk = '1', pat = 'pat-token', dispatchFails = 0 } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'automerge-'));
  const log = join(bin, 'calls.log');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
echo "gh[$GH_TOKEN] $*" >> "$STUB_LOG"
case "$*" in
  *"/pulls --jq"*) echo "$STUB_PR" ;;
  *"--jq .commit.message"*) printf '%s\\n' "$STUB_MESSAGE" ;;
  "pr merge"*) [ "$GH_TOKEN" = fallback-token ] || [ "$STUB_PAT_OK" = 1 ] || exit 1 ;;
esac
case "$*" in "workflow run"*) [ "$(grep -c 'workflow run' "$STUB_LOG")" -gt "$STUB_DISPATCH_FAILS" ] || exit 1 ;; esac
exit 0
`);
  writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\n');
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'sleep'), 0o755);
  try {
    const script = 'stubs="$(cygpath -u "$STUBS" 2>/dev/null || echo "$STUBS")"; export STUB_LOG="$stubs/calls.log"; '
      + 'PATH="$stubs:$PATH" bash scripts/dependabot-automerge.sh';
    const result = spawnSync('bash', ['-c', script], {
      cwd: ROOT, encoding: 'utf8',
      env: { ...process.env, STUBS: bin, HEAD_SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'o/r', PAT: pat, FALLBACK: 'fallback-token',
        STUB_PR: pr, STUB_MESSAGE: message, STUB_PAT_OK: patOk, STUB_DISPATCH_FAILS: String(dispatchFails) },
    });
    let calls = '';
    try { calls = readFileSync(log, 'utf8'); } catch { /* no calls */ }
    return { status: result.status, output: result.stdout + result.stderr, calls };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

const meta = (...types) => `deps: bump x\n\n---\nupdated-dependencies:\n${types.map(t => `- dependency-name: x\n  update-type: version-update:semver-${t}`).join('\n')}\n...\n`;

// Dependabot omits update-type for indirect dependencies (seen on PR #116).
const indirect = (from, to, subject = 'deps: bump') => `${subject} minimatch from ${from} to ${to}\n\nBumps minimatch.\n\n---\nupdated-dependencies:\n- dependency-name: minimatch\n  dependency-version: ${to}\n  dependency-type: indirect\n...\n`;

describe('dependabot-automerge.sh', () => {
  for (const [from, to, subject] of [['11.0.9', '11.0.10'], ['6.3.1', '6.4.0'], ['1.2.3', '1.2.4', 'Bump']]) {
    it(`merges an indirect bump from ${from} to ${to} that carries no update type (${subject ?? 'deps: bump'})`, () => {
      const { status, output, calls } = runAutomerge({ message: indirect(from, to, subject) });
      expect(status, output).toBe(0);
      expect(calls).toContain('gh[pat-token] pr merge 7');
    });
  }

  it('merges a patch or minor bump with the PAT, pinned to the commit CI passed on', () => {
    const { status, output, calls } = runAutomerge({ message: meta('minor', 'patch') });
    expect(status, output).toBe(0);
    expect(calls).toContain(`gh[pat-token] pr merge 7 --repo o/r --squash --match-head-commit ${'a'.repeat(40)}`);
    expect(calls).not.toContain('workflow run');
  });

  it('falls back to the built-in token and starts the deploy when the PAT is rejected', () => {
    const { status, output, calls } = runAutomerge({ message: meta('patch'), patOk: '0' });
    expect(status, output).toBe(0);
    expect(calls).toContain('gh[fallback-token] pr merge 7');
    expect(calls).toContain('gh[fallback-token] workflow run deploy-pages.yml --repo o/r --ref main');
  });

  it('retries a failed deploy dispatch, and fails the run when it never succeeds', () => {
    const once = runAutomerge({ message: meta('patch'), pat: '', dispatchFails: 1 });
    expect(once.status, once.output).toBe(0);
    expect(once.calls.match(/workflow run/g)).toHaveLength(2);
    const always = runAutomerge({ message: meta('patch'), pat: '', dispatchFails: 9 });
    expect(always.status).not.toBe(0);
    expect(always.calls.match(/workflow run/g)).toHaveLength(3);
  });

  it('falls back when no PAT is set', () => {
    const { status, output, calls } = runAutomerge({ message: meta('patch'), pat: '' });
    expect(status, output).toBe(0);
    expect(calls).not.toContain('gh[] pr merge');
    expect(calls).toContain('gh[fallback-token] pr merge 7');
  });

  for (const [name, message] of [
    ['a major bump', meta('major')],
    ['a group with one major bump', meta('minor', 'major')],
    ['a commit without update types', 'deps: bump a group\n'],
    ['an indirect major bump', indirect('2.4.1', '3.0.0')],
    ['an indirect 0.x minor bump', indirect('0.3.2', '0.4.0')],
    ['a non-numeric version', indirect('1.0.0-beta.1', '1.0.0')],
  ]) {
    it(`leaves ${name} for review`, () => {
      const { status, output, calls } = runAutomerge({ message });
      expect(status, output).toBe(0);
      expect(output).toContain('leaving it for review');
      expect(calls).not.toContain('pr merge');
    });
  }

  it('does nothing when no open Dependabot PR has the commit as head', () => {
    const { status, output, calls } = runAutomerge({ pr: '', message: meta('patch') });
    expect(status, output).toBe(0);
    expect(calls).not.toContain('pr merge');
  });

  it('rejects a HEAD_SHA that is not a commit SHA', () => {
    const r = spawnSync('bash', ['scripts/dependabot-automerge.sh'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, HEAD_SHA: 'main; rm -rf /', GITHUB_REPOSITORY: 'o/r', FALLBACK: 'x' },
    });
    expect(r.status).toBe(1);
  });
});
