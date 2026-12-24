/**
 * Pure checks for scripts/site-audit.mjs, the weekly repeatable audit (docs/AUDIT.md).
 * Every function takes plain data and returns findings; nothing here calls the network.
 *
 * A finding is { area, priority, title, detail, fix }. Priorities follow docs/AUDIT.md:
 * Critical = a security risk to users now, High = users or the pipeline are affected now,
 * Medium = will be if left, Low = tidy-up or a decision for a person.
 */

const DAY_MS = 86_400_000;

/** Alert markers written by scripts/alert-issue.sh, and the workflow each one reports on. */
export const ALERT_WORKFLOWS = {
  'daily-pipeline': 'discover-tools.yml',
  'refresh-stars': 'refresh-stars.yml',
  'deploy-pages': 'deploy-pages.yml',
};

/** Text in a tool's own description that says the upstream project is retired. */
const RETIRED = /\b(?:is|now|project)\s+(?:deprecated|unmaintained|archived)\b|^\W*(?:warning:?\s*)?deprecated\b|\bsuperseded by\b|\bno longer (?:maintained|supported|developed)\b|\bend[- ]of[- ]life\b/i;

/**
 * Picks `count` ids spread evenly through the sorted list, starting `count` places
 * further on each week, so successive weeks cover the whole catalog.
 */
export function pickSample(ids, count, week) {
  const sorted = [...ids].sort();
  const n = sorted.length;
  if (n <= count) return sorted;
  const start = (week * count) % n;
  return Array.from({ length: count }, (_, i) => sorted[(start + Math.floor((i * n) / count)) % n]);
}

/**
 * Stored stars against live GitHub for a sample. A small gap is expected between
 * hourly refreshes; flag only a gap over both 2% and 50 stars.
 */
export function checkStarDrift(sample, snapshotRepos, facts) {
  const drifted = [];
  let checked = 0;
  for (const id of sample) {
    const stored = snapshotRepos[id];
    const fact = stored && facts.get(stored.repo);
    if (!stored || fact?.status !== 'ok') continue;
    checked += 1;
    const diff = fact.stars - stored.stars;
    if (Math.abs(diff) > 50 && Math.abs(diff) / Math.max(stored.stars, 1) > 0.02) drifted.push(`${id}: stored ${stored.stars}, GitHub ${fact.stars}`);
  }
  const findings = drifted.length
    ? [{ area: 'AI ratings', priority: 'High', title: `${drifted.length} of ${checked} sampled tools have drifted star counts`, detail: drifted.join('\n'), fix: 'Check the latest "Refresh live GitHub stats" runs; drift means the hourly refresh is not landing.' }]
    : [];
  // A failed lookup is not evidence about a project, but no check at all must not pass silently.
  if (!checked) findings.push({ area: 'AI ratings', priority: 'Medium', title: 'No star counts could be checked this week', detail: '', fix: 'Check that the live-data snapshot loads and the GitHub token works.' });
  return { checked, findings };
}

/** The live site should serve the catalog on main (same hash) and stats from the last few hours. */
export function checkLiveSite(meta, catalog, now = Date.now()) {
  if (!meta) return [{ area: 'GUI', priority: 'High', title: 'Live site meta.json could not be read', detail: '', fix: 'Open the site and the latest "Deploy to GitHub Pages" run.' }];
  const findings = [];
  if (meta.catalogHash !== catalog.hash) {
    findings.push({ area: 'Autonomy', priority: 'High', title: `Live site is not serving the catalog on main (live: ${meta.toolCount} tools, main: ${catalog.toolCount})`, detail: `live catalogHash ${meta.catalogHash}\nmain catalogHash ${catalog.hash}`, fix: 'Run "Deploy to GitHub Pages" on main and check why the last merge did not deploy.' });
  }
  const age = meta.statsGeneratedAt ? now - Date.parse(meta.statsGeneratedAt) : Infinity;
  if (!(age <= 6 * 3_600_000)) { // an unparseable timestamp gives NaN, which must be flagged
    findings.push({ area: 'AI ratings', priority: 'High', title: 'Live star stats are more than 6 hours old', detail: `statsGeneratedAt: ${meta.statsGeneratedAt ?? 'none'}`, fix: 'Check the hourly "Refresh live GitHub stats" workflow.' });
  }
  return findings;
}

/**
 * Open alert issues whose workflow has succeeded on its last three runs are stale:
 * they are closed (a hard fact), and listed so a person sees it happened.
 */
export function findStaleAlerts(issues, latestRuns) {
  const stale = [];
  for (const issue of issues) {
    const marker = issue.body?.match(/<!-- alert:([a-z-]+) -->/)?.[1];
    const workflow = marker && ALERT_WORKFLOWS[marker];
    const runs = workflow && latestRuns[workflow];
    if (runs?.length >= 3 && runs.slice(0, 3).every(run => run.conclusion === 'success')) stale.push({ number: issue.number, marker, workflow });
  }
  return stale;
}

/** Dependabot PRs open longer than a week. Majors wait for a person by design. */
export function checkDependabot(prs, now = Date.now()) {
  const old = prs.filter(pr => pr.user?.login === 'dependabot[bot]' && now - Date.parse(pr.created_at) > 7 * DAY_MS);
  const days = pr => Math.floor((now - Date.parse(pr.created_at)) / DAY_MS);
  // 'major', 'minor-or-patch', or 'unknown' when the title has no single version range (a group).
  const kind = pr => {
    const m = pr.title.match(/from v?(\d+)\.(\d+)\S* to v?(\d+)\.(\d+)/);
    if (!m) return 'unknown';
    return m[1] !== m[3] || (m[1] === '0' && m[2] !== m[4]) ? 'major' : 'minor-or-patch';
  };
  const findings = [];
  const stuck = old.filter(pr => kind(pr) === 'minor-or-patch');
  const majors = old.filter(pr => kind(pr) === 'major');
  const unknown = old.filter(pr => kind(pr) === 'unknown');
  if (stuck.length) findings.push({ area: 'Autonomy', priority: 'High', title: `${stuck.length} patch/minor Dependabot PR(s) open over 7 days`, detail: stuck.map(pr => `#${pr.number} ${pr.title} (${days(pr)} days)`).join('\n'), fix: 'Read the "Dependabot auto-merge" run log for each; they should merge on their own.' });
  if (unknown.length) findings.push({ area: 'Autonomy', priority: 'Medium', title: `${unknown.length} grouped Dependabot PR(s) open over 7 days`, detail: unknown.map(pr => `#${pr.number} ${pr.title} (${days(pr)} days)`).join('\n'), fix: 'Grouped updates wait for a person: review the versions in the PR and merge or close.' });
  if (majors.length) findings.push({ area: 'Security', priority: 'Low', title: `${majors.length} major dependency upgrade(s) waiting for review`, detail: majors.map(pr => `#${pr.number} ${pr.title} (${days(pr)} days)`).join('\n'), fix: 'Review one a week, or close the ones you will not take.' });
  return findings;
}

/** npm audit --json metadata: production advisories are High (Critical if high or critical), dev-only Medium. */
export function checkAdvisories(prod, all) {
  if (!prod || !all) return [{ area: 'Security', priority: 'Medium', title: 'npm audit did not return results', detail: '', fix: 'Run `npm audit` by hand; the registry may have been unreachable.' }];
  const count = v => (v?.low ?? 0) + (v?.moderate ?? 0) + (v?.high ?? 0) + (v?.critical ?? 0);
  const findings = [];
  if (count(prod)) findings.push({ area: 'Security', priority: (prod.critical || prod.high) ? 'Critical' : 'High', title: `${count(prod)} advisory(ies) in production dependencies`, detail: JSON.stringify(prod), fix: 'Run `npm audit --omit=dev` and update the affected package.' });
  const devOnly = count(all) - count(prod);
  if (devOnly > 0) findings.push({ area: 'Security', priority: 'Medium', title: `${devOnly} advisory(ies) in dev dependencies`, detail: JSON.stringify(all), fix: 'Run `npm audit fix`, or let Dependabot patch PRs merge.' });
  return findings;
}

/** Entries whose own description says the project is retired. A person decides; nothing is removed. */
export function checkRetired(tools, excludedIds = new Set()) {
  const hits = tools.filter(tool => tool.status !== 'archived' && !excludedIds.has(tool.id) && RETIRED.test(`${tool.tagline ?? ''} ${tool.desc ?? ''}`));
  return hits.length
    ? [{ area: 'Deprecation', priority: 'Low', title: `${hits.length} entr(ies) describe themselves as deprecated or superseded`, detail: hits.map(t => `${t.id} (${t.repo})`).join('\n'), fix: 'Decide per entry: keep, or add to src/data/excluded.json and remove.' }]
    : [];
}

const ORDER = ['Critical', 'High', 'Medium', 'Low'];

/** Markdown for the weekly issue: summary table first, then findings by priority. */
export function renderReport({ findings, closedAlerts = [], failedCloses = [], checks = [], runUrl = '', repoUrl = '', date }) {
  const sorted = [...findings].sort((a, b) => ORDER.indexOf(a.priority) - ORDER.indexOf(b.priority));
  const counts = ORDER.map(p => `| ${p} | ${sorted.filter(f => f.priority === p).length} |`).join('\n');
  const lines = [
    '<!-- site-audit -->',
    `# Weekly site audit, ${date}`,
    '',
    '| Priority | Findings |', '| --- | --- |', counts, `| **Total** | **${sorted.length}** |`,
    '',
  ];
  if (!sorted.length) lines.push('No findings this week.', '');
  for (const f of sorted) {
    lines.push(`### ${f.priority} · ${f.area}: ${f.title}`, '');
    if (f.detail) lines.push('```', f.detail, '```', '');
    lines.push(`**Fix:** ${f.fix}`, '');
  }
  if (failedCloses.length) lines.push('### Alert issues that could not be closed', '', ...failedCloses.map(a => `- #${a.number}: ${a.error}`), '');
  if (closedAlerts.length) {
    lines.push('### Alert issues closed', '', ...closedAlerts.map(a => `- #${a.number} (${a.marker}): \`${a.workflow}\` succeeded on its last 3 runs`), '');
  }
  lines.push('### Checks run', '', ...checks.map(c => `- ${c}`), '', repoUrl
    ? `Manual checks for the first week of each month are in [docs/AUDIT.md](${repoUrl}/blob/main/docs/AUDIT.md).`
    : 'Manual checks for the first week of each month are in docs/AUDIT.md.');
  if (runUrl) lines.push('', `Run: ${runUrl}`);
  return lines.join('\n') + '\n';
}
