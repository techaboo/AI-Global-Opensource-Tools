import { describe, expect, it } from 'vitest';
import {
  checkAdvisories, checkDependabot, checkLiveSite, checkRetired, checkStarDrift, findStaleAlerts, pickSample, renderReport,
} from './site-audit-lib.mjs';

const NOW = Date.parse('2026-12-21T08:00:00Z');
const daysAgo = n => new Date(NOW - n * 86_400_000).toISOString();

describe('pickSample', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `t${String(i).padStart(4, '0')}`);
  it('returns the requested count spread across the list', () => {
    const sample = pickSample(ids, 100, 0);
    expect(sample).toHaveLength(100);
    expect(new Set(sample).size).toBe(100);
    expect(sample[0]).toBe('t0000');
    expect(sample.at(-1) > 't0900').toBe(true);
  });
  it('moves the sample from week to week', () => {
    expect(pickSample(ids, 100, 1)).not.toEqual(pickSample(ids, 100, 0));
  });
  it('covers every id over enough weeks, even with fewer than 2 ids per slot', () => {
    const few = Array.from({ length: 10 }, (_, i) => `id${i}`);
    const seen = new Set([0, 1].flatMap(week => pickSample(few, 6, week)));
    expect(seen.size).toBe(10);
    for (const week of [0, 1, 2]) expect(new Set(pickSample(few, 6, week)).size).toBe(6);
  });
  it('returns everything for a short list', () => {
    expect(pickSample(['b', 'a'], 5, 3)).toEqual(['a', 'b']);
  });
});

describe('checkStarDrift', () => {
  const snapshot = { a: { repo: 'o/a', stars: 10_000 }, b: { repo: 'o/b', stars: 100 }, c: { repo: 'o/c', stars: 5000 } };
  it('flags a gap over both 2% and 50 stars, and ignores a small one', () => {
    const facts = new Map([['o/a', { status: 'ok', stars: 10_400 }], ['o/b', { status: 'ok', stars: 140 }], ['o/c', { status: 'ok', stars: 5010 }]]);
    const { checked, findings } = checkStarDrift(['a', 'b', 'c'], snapshot, facts);
    expect(checked).toBe(3);
    expect(findings).toHaveLength(1);
    expect(findings[0].detail).toBe('a: stored 10000, GitHub 10400');
  });
  it('does not count a failed lookup as evidence', () => {
    const facts = new Map([['o/a', { status: 'error' }], ['o/b', { status: 'missing' }]]);
    const { checked, findings } = checkStarDrift(['a', 'b'], snapshot, facts);
    expect(checked).toBe(0);
    expect(findings.map(f => f.title)).toEqual(['No star counts could be checked this week']);
  });
});

describe('checkLiveSite', () => {
  const main = { hash: 'abc', toolCount: 5 };
  it('passes when the deploy matches main and stats are fresh', () => {
    expect(checkLiveSite({ catalogHash: 'abc', toolCount: 5, statsGeneratedAt: daysAgo(0.05) }, main, NOW)).toEqual([]);
  });
  it('flags a stale deploy and stale stats', () => {
    const titles = checkLiveSite({ catalogHash: 'old', toolCount: 4, statsGeneratedAt: daysAgo(1) }, main, NOW).map(f => f.title);
    expect(titles).toEqual(['Live site is not serving the catalog on main (live: 4 tools, main: 5)', 'Live star stats are more than 6 hours old']);
  });
  it('flags a deploy with the same number of tools but a different catalog', () => {
    expect(checkLiveSite({ catalogHash: 'old', toolCount: 5, statsGeneratedAt: daysAgo(0.05) }, main, NOW)).toHaveLength(1);
  });
  it('flags a stats timestamp that cannot be parsed', () => {
    expect(checkLiveSite({ catalogHash: 'abc', toolCount: 5, statsGeneratedAt: 'soon' }, main, NOW)).toHaveLength(1);
  });
  it('flags an unreadable site', () => {
    expect(checkLiveSite(null, main, NOW)[0].priority).toBe('High');
  });
});

describe('findStaleAlerts', () => {
  const ok = { conclusion: 'success' };
  it('closes an alert only after its workflow succeeded three times in a row', () => {
    const issues = [
      { number: 95, body: '<!-- alert:daily-pipeline -->\nfailed' },
      { number: 96, body: '<!-- alert:deploy-pages -->\nfailed' },
      { number: 97, body: 'a tool suggestion' },
    ];
    const runs = { 'discover-tools.yml': [ok, ok, ok], 'deploy-pages.yml': [ok, { conclusion: 'failure' }, ok] };
    expect(findStaleAlerts(issues, runs)).toEqual([{ number: 95, marker: 'daily-pipeline', workflow: 'discover-tools.yml' }]);
  });
  it('keeps an alert for a marker it does not know', () => {
    expect(findStaleAlerts([{ number: 1, body: '<!-- alert:bot-token -->' }], {})).toEqual([]);
  });
});

describe('checkDependabot', () => {
  const pr = (number, title, days) => ({ number, title, created_at: daysAgo(days), user: { login: 'dependabot[bot]' } });
  it('treats an old patch as stuck and an old major as waiting for review', () => {
    const findings = checkDependabot([
      pr(116, 'deps: bump minimatch from 11.0.9 to 11.0.10', 14),
      pr(22, 'deps: bump @eslint/js from 9.39.5 to 10.0.1', 90),
      pr(150, 'deps: bump vite from 8.4.0 to 8.4.1', 2),
      { ...pr(151, 'feat: something', 30), user: { login: 'techaboo' } },
    ], NOW);
    expect(findings.map(f => [f.priority, f.detail])).toEqual([
      ['High', '#116 deps: bump minimatch from 11.0.9 to 11.0.10 (14 days)'],
      ['Low', '#22 deps: bump @eslint/js from 9.39.5 to 10.0.1 (90 days)'],
    ]);
  });
  it('reports a grouped PR with no version range separately, not as a major', () => {
    const [finding] = checkDependabot([pr(5, 'deps: bump the npm-dependencies group with 3 updates', 10)], NOW);
    expect([finding.priority, finding.title]).toEqual(['Medium', '1 grouped Dependabot PR(s) open over 7 days']);
  });
  it('counts a 0.x minor bump as major', () => {
    expect(checkDependabot([pr(1, 'deps: bump x from 0.3.1 to 0.4.0', 10)], NOW)[0].priority).toBe('Low');
  });
});

describe('checkAdvisories', () => {
  it('ranks production advisories above dev-only ones', () => {
    expect(checkAdvisories({ low: 0, moderate: 0, high: 0, critical: 0 }, { low: 1, moderate: 1 }).map(f => [f.priority, f.title]))
      .toEqual([['Medium', '2 advisory(ies) in dev dependencies']]);
    expect(checkAdvisories({ high: 1 }, { high: 1 })[0].priority).toBe('Critical');
    expect(checkAdvisories({}, {})).toEqual([]);
  });
  it('reports an audit that returned nothing instead of passing', () => {
    expect(checkAdvisories(undefined, { low: 0 })[0].title).toBe('npm audit did not return results');
  });
});

describe('checkRetired', () => {
  it('lists active entries whose own description says they are retired', () => {
    const tools = [
      { id: 'katib', repo: 'kubeflow/katib', desc: 'WARNING: Katib project is DEPRECATED' },
      { id: 'json2yolo', repo: 'ultralytics/JSON2YOLO', desc: 'Superseded by convert_coco()' },
      { id: 'old', repo: 'o/old', desc: 'deprecated', status: 'archived' },
      { id: 'fine', repo: 'o/fine', desc: 'Removes deprecated API calls from code' },
    ];
    const [finding] = checkRetired(tools);
    expect(finding.detail.split('\n')).toEqual(['katib (kubeflow/katib)', 'json2yolo (ultralytics/JSON2YOLO)']);
  });
});

describe('renderReport', () => {
  it('starts with the marker and a summary table, sorted by priority', () => {
    const md = renderReport({
      date: '2026-12-21',
      findings: [{ area: 'Deprecation', priority: 'Low', title: 'L', fix: 'f' }, { area: 'Autonomy', priority: 'High', title: 'H', fix: 'f' }],
      closedAlerts: [{ number: 95, marker: 'daily-pipeline', workflow: 'discover-tools.yml' }],
      checks: ['one'],
      repoUrl: 'https://github.com/o/r',
    });
    expect(md.startsWith('<!-- site-audit -->\n# Weekly site audit, 2026-12-21')).toBe(true);
    expect(md).toContain('| High | 1 |');
    expect(md).toContain('| **Total** | **2** |');
    expect(md.indexOf('High · Autonomy: H')).toBeLessThan(md.indexOf('Low · Deprecation: L'));
    expect(md).toContain('#95 (daily-pipeline)');
    expect(md).toContain('https://github.com/o/r/blob/main/docs/AUDIT.md');
  });
  it('lists alerts it could not close, and links nothing without a repo URL', () => {
    const md = renderReport({ date: 'd', findings: [], failedCloses: [{ number: 9, error: 'GitHub issues/9 returned 403' }] });
    expect(md).toContain('- #9: GitHub issues/9 returned 403');
    expect(md).toContain('are in docs/AUDIT.md.');
    expect(md).not.toContain('](/blob');
  });
});
