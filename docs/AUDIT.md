# Site audit

How the site is audited on a fixed schedule, so each audit checks the same
things the same way. The baseline audit (2026-12-18) set this list.

| Cadence | What | Where results go |
| --- | --- | --- |
| Every PR | Lint, catalog validation, unit tests, build; browser and accessibility tests on desktop and mobile, with overflow checks at 320, 768, 820 and 1024px | CI checks on the PR |
| Hourly | Star counts refreshed from GitHub | `live-data` branch, alert issue on failure |
| Daily | Discovery, renames, archive status, live verification | Bot PR, alert issue on failure |
| Weekly, Monday | **Site audit** (`site-audit.yml`), below | The standing "Weekly site audit" issue |
| Weekly | Catalog health (`catalog-health.yml`), TypeSafe review (`typesafe-audit.yml`) | Their own issues |
| First week of each month | Manual checks, below | A comment on the "Weekly site audit" issue |

## Weekly site audit

`node scripts/site-audit.mjs` (pure checks in `scripts/site-audit-lib.mjs`):

| Area | Check | Priority if it fails |
| --- | --- | --- |
| AI ratings | 100 tools, starting 100 further on each week so the whole catalog rotates through: stored stars against live GitHub; flags a gap over both 2% and 50 stars | High |
| AI ratings | Live `meta.json` stats are under 6 hours old | High |
| Autonomy | Live `meta.json` catalog hash equals the catalog on `main` | High |
| Autonomy | Grouped Dependabot PRs open over 7 days | Medium |
| Autonomy | Patch or minor Dependabot PRs open over 7 days | High |
| Autonomy | Alert issues whose workflow has since succeeded 3 times; the scheduled run closes them with a comment | (closed, listed) |
| Security | `npm audit`: production advisories High (Critical for high/critical), dev-only Medium | High / Medium |
| Security | Major dependency upgrades waiting for review | Low |
| Deprecation | Active entries whose own description says deprecated, superseded or unmaintained; reported, never removed | Low |

A lookup that fails is not evidence about a project; if no star counts could be
checked, or `npm audit` returned nothing, the report says so instead of passing.
An alert issue that cannot be closed is listed, and the rest of the audit still runs.

Run it by hand:

```bash
node scripts/live-data.mjs pull
GITHUB_TOKEN=<token> GITHUB_REPOSITORY=techaboo/AI-Global-Opensource-Tools node scripts/site-audit.mjs
```

Without `--close-stale-alerts` it only reports stale alerts.

## Monthly manual checks

Automated checks cannot judge these. Record the result as a comment on the
"Weekly site audit" issue: Pass or Fail per line, with what failed.

1. **Navigation, desktop:** search, pick a category, sort, open a tool, add a favorite, switch Grid, Table, Analytics and Compare, export CSV. Nothing flickers, jumps or disappears.
2. **Navigation, tablet (about 820px) and phone:** the same flow; nothing is cut off and nothing needs sideways scrolling.
3. **Keyboard only:** Tab from the top through search, categories, a card, the detail panel and back; focus is always visible and returns to where it was when a panel closes.
4. **Screen reader** (NVDA, VoiceOver or Narrator) on one flow: search, open a tool, close it.
5. **Zoom to 200% and 400%:** text reflows with no sideways scroll.
6. **Light and dark themes:** text and badges stay readable.
7. **Security settings:** branch protection on `main` still requires the two CI checks; the bot token secret is a repository secret; workflow permissions have not widened (`git log -p .github/workflows` since last month).
8. **Content:** read the "Hot picks" and five random descriptions; flag anything promotional or out of date.

## Priorities

- **Critical:** users are exposed to a security risk now. Fix immediately.
- **High:** users or the pipeline are affected now. Fix within 24 hours.
- **Medium:** will affect users if left. Fix this sprint.
- **Low:** tidy-up or a decision for a person. Schedule it.
