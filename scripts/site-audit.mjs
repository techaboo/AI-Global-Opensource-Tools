#!/usr/bin/env node
/**
 * Weekly repeatable audit (docs/AUDIT.md). Collects facts from GitHub, the live site
 * and npm, runs the pure checks in site-audit-lib.mjs, and writes site-audit.md.
 *
 * Env: GITHUB_TOKEN (required), GITHUB_REPOSITORY (owner/name), SITE (live site URL),
 * GITHUB_SERVER_URL and GITHUB_RUN_ID (for the run link).
 * --close-stale-alerts closes alert issues whose workflow has since succeeded 3 times.
 * The script exits 0 with findings; it fails only when it cannot collect facts.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, catalogHash, loadCatalog, readSnapshot } from './catalog.mjs';
import { fetchRepoFacts } from './github.mjs';
import {
  ALERT_WORKFLOWS, checkAdvisories, checkDependabot, checkLiveSite, checkRetired, checkStarDrift,
  findStaleAlerts, pickSample, renderReport,
} from './site-audit-lib.mjs';

const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required.');
const [owner, name] = repo.split('/');
const site = (process.env.SITE ?? `https://${owner.toLowerCase()}.github.io/${name}`).replace(/\/$/, '');
const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const closeStale = process.argv.includes('--close-stale-alerts');

/** Every page of a list endpoint (100 per page). */
async function apiAll(path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

async function api(path, init = {}) {
  const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'osi-atlas', ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub ${path} returned ${response.status}`);
  return response.json();
}

function npmAudit(args) {
  try {
    return JSON.parse(execFileSync('npm', ['audit', '--json', ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000 }));
  } catch (error) {
    // npm audit exits 1 when it finds advisories; its JSON is still on stdout.
    // Anything else (timeout, registry down) returns null and is reported, not read as clean.
    try { return error.stdout ? JSON.parse(error.stdout) : null; } catch { return null; }
  }
}

const catalog = await loadCatalog();
const snapshot = readSnapshot();
const now = Date.now();
const week = Math.floor(now / (7 * 86_400_000));
const findings = [];
const checks = [];

// AI ratings: 100 tools a week, a different spread each week.
const sample = pickSample(Object.keys(snapshot.repos ?? {}), 100, week);
const facts = await fetchRepoFacts(sample.map(id => snapshot.repos[id].repo), { token });
const drift = checkStarDrift(sample, snapshot.repos, facts);
findings.push(...drift.findings);
checks.push(`Star counts: ${drift.checked} sampled tools compared with live GitHub`);

// Live site: what is deployed matches main, and stats are fresh.
let meta = null;
try {
  const response = await fetch(`${site}/api/v1/meta.json?audit=${now}`, { signal: AbortSignal.timeout(30_000) });
  if (response.ok) meta = await response.json();
} catch { /* reported by checkLiveSite as unreadable */ }
findings.push(...checkLiveSite(meta, { hash: catalogHash(catalog), toolCount: catalog.tools.length }, now));
checks.push(`Live site: ${site}/api/v1/meta.json`);

// Autonomy: stale alert issues and Dependabot PRs that are not merging.
const issues = (await apiAll('issues?state=open')).filter(issue => !issue.pull_request);
const latestRuns = {};
for (const workflow of new Set(Object.values(ALERT_WORKFLOWS))) {
  latestRuns[workflow] = (await api(`actions/workflows/${workflow}/runs?branch=main&status=completed&per_page=3`)).workflow_runs;
}
const stale = findStaleAlerts(issues, latestRuns);
const closed = [];
const failedCloses = [];
if (closeStale) {
  for (const alert of stale) {
    try {
      await api(`issues/${alert.number}/comments`, { method: 'POST', body: JSON.stringify({ body: `Closed by the weekly site audit: \`${alert.workflow}\` succeeded on its last 3 runs.` }) });
      await api(`issues/${alert.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) });
      closed.push(alert);
    } catch (error) {
      failedCloses.push({ number: alert.number, error: error.message });
    }
  }
} else if (stale.length) {
  findings.push({ area: 'Autonomy', priority: 'Medium', title: `${stale.length} alert issue(s) open after the workflow recovered`, detail: stale.map(a => `#${a.number} ${a.workflow}`).join('\n'), fix: 'Close them, or run the audit with --close-stale-alerts.' });
}
const prs = await apiAll('pulls?state=open');
findings.push(...checkDependabot(prs, now));
checks.push(`Alert issues and Dependabot PRs on ${repo}`);

// Security: known advisories.
findings.push(...checkAdvisories(npmAudit(['--omit=dev'])?.metadata?.vulnerabilities, npmAudit([])?.metadata?.vulnerabilities));
checks.push('npm audit, production and all dependencies');

// Deprecation: entries that say they are retired upstream.
findings.push(...checkRetired(catalog.tools));
checks.push(`Catalog descriptions of ${catalog.tools.length} tools for deprecation notices`);

const report = renderReport({
  findings,
  closedAlerts: closed,
  failedCloses,
  checks,
  repoUrl: `${server}/${repo}`,
  runUrl: process.env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
  date: new Date(now).toISOString().slice(0, 10),
});
writeFileSync(join(ROOT, 'site-audit.md'), report);
console.log(report);
