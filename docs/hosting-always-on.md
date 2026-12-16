# Always-on hosting and deploy automation — free-tier assessment

Assessed 16 Dec 2026 against the live shape: web on Vercel, API on Render
free (`satsloom-api.onrender.com`, Frankfurt, Auto-Deploy **off** on purpose),
state in Neon Postgres. Constraint: no paid signup, no card. This document is
the verdict and the setup; it changes no runtime code.

## Verdict in one paragraph

Keep-warm by external ping is within Render's published free limits for
**exactly one** free web service, and Render's own docs describe the
around-the-clock-ping case and its hour math rather than prohibiting it. The
right pinger is a purpose-built uptime monitor (UptimeRobot free, already the
README's step 3), **not** a GitHub Actions schedule and **not** a self-ping
from inside the API. Nothing here needs code: `GET /api/health` is already
public, cheap, and database-free, which is the one property that makes this
safe for Neon. The remaining work is account-side (create the monitor) and
two guardrails below. Deploy automation stays manual by design; the one
upgrade worth having later is a manually-triggered deploy hook, described at
the end, and it should only be wired when someone actually wants it.

## The Render math (the binding constraint)

- A free web service spins down after **15 minutes without inbound traffic**;
  the next request spins it up in about a minute. Inbound traffic means HTTP
  requests and WebSocket messages — the service's own outbound calls do not
  count, so an in-process timer pinging itself (or pinging out and back
  through some echo) does not keep it awake.
- Each workspace gets **750 free instance hours per calendar month**; a
  running service consumes them, a spun-down one does not. One service kept
  awake around the clock uses 720 h in a 30-day month and 744 h in a 31-day
  month — inside 750, with 6–30 h to spare. **Two** always-awake free
  services in the same workspace exceed the allowance, and when the hours run
  out Render suspends **all** free web services in the workspace until the
  next month. That suspension, not spin-down, is the real outage risk of
  keep-warm.
- Render also states free instances are not intended for production. That is
  a support/expectations statement, not a prohibition on pinging; the same
  page works through the pinged-around-the-clock arithmetic above.
- The Acceptable Use Policy bans abusing capacity "especially for the purpose
  of evading payment", misusing the service "to avoid payment", and
  bypassing "access or usage restrictions". Read together with the docs
  page: a single service pinged inside its 750-hour allowance is using the
  allowance as metered — the hours are still consumed and still capped — so
  it is not bypassing a usage restriction. What *would* cross the line:
  rotating multiple free services/workspaces to multiply the 750 hours, or
  pinging to run a workload the free tier is meant to exclude (e.g. a
  background worker in disguise). SatsLoom does neither: one service, real
  inbound health checks, pay-to-vault watchers that are part of serving
  requests. Residual risk is Render changing its mind or its terms; the
  failure mode then is spin-down returning, not data loss (state is in Neon).

Sources: Render, "Do Render apps sleep or have cold starts?"
<https://render.com/articles/do-render-apps-sleep-or-have-cold-starts>;
Render Acceptable Use Policy <https://render.com/acceptable-use>.

### Guardrails that keep this inside the limits

1. **One always-awake free service per Render workspace.** Do not add a
   second free web service (staging, a bot, a second API) to the same
   workspace and ping it too — together they burn ~1,440–1,488 h and both
   get suspended mid-month. A second service must either sleep or live
   elsewhere.
2. **Ping liveness, never readiness or anything DB-backed.** Neon free
   scales to zero after 5 minutes idle (cannot be disabled on free) and
   includes 100 CU-hours/project/month; a compute kept awake around the
   clock at the 0.25 CU floor burns ~186 CU-hours and gets suspended before
   month-end. `/api/health` does not touch Postgres, so a 5-minute ping
   keeps Render awake while Neon still sleeps and wakes in a few hundred
   milliseconds on the first real query. Pointing the monitor at
   `/api/health/ready` (which checks Postgres) would defeat that — do not.
   Sources: <https://neon.com/faqs/free-plan-limits-and-quotas>,
   <https://neon.com/docs/guides/scale-to-zero-guide>.

## Pinger options compared

| Option | Free terms | Interval | Verdict |
| --- | --- | --- | --- |
| **UptimeRobot free** | 50 monitors, no card | 5 min | **Use this.** Purpose-built, alerts on real downtime as a bonus, 5 min is comfortably inside the 15-min spin-down window even with a missed check. Already documented in README step 3; needs the account-side monitor created if it does not exist yet. |
| cron-job.org | Entirely free (donations), fair-use job count, 30 s timeout | down to 1 min | Fine fallback. Set 10 min, not 1 min — faster pinging buys nothing against a 15-min threshold and only adds load. Less monitoring/alerting polish than UptimeRobot. |
| Better Stack free | 10 monitors, labelled for personal projects | 3 min | Works, but the personal-projects labelling fits a merchant product worse than UptimeRobot's free plan, which explicitly covers commercial projects. No advantage here. |
| GitHub Actions `schedule` | Standard runners free on public repos; shortest interval 5 min | 5–10 min | **Do not use.** Three reasons below. |
| Vercel Cron (Hobby) | Once per day | daily | Useless against a 15-min spin-down. (Vercel Schedules beta allows 15 min on Hobby, but with 15-min jitter it can miss the window, and it is beta.) |
| Self-ping inside the API | — | any | Does not work: spin-down keys on *inbound* traffic. Also risks Render's service-initiated-traffic suspension. |
| Render cron job / background worker | No free plan for either | — | Paid only; out of scope under the no-card constraint. |
| Do nothing (accept spin-down) | $0 | — | The honest baseline: first request after 15 idle minutes waits ~1 min while the process boots, reloads Postgres, and resumes watchers. Acceptable for a demo, poor for a merchant checkout link someone opens cold. |

Sources: UptimeRobot pricing <https://uptimerobot.com/pricing/> and free
plan <https://uptimerobot.com/free-uptime-monitoring/>; GitHub schedule
limits (5-min floor, delays/dropped runs under load, public-repo schedules
disabled after 60 days without repository activity) via GitHub Docs,
"Events that trigger workflows"
<https://docs.github.com/en/enterprise-server@3.11/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows>.

### Why not GitHub Actions, specifically

It looks free and code-only, which is exactly why it needs spelling out:

1. **Terms grey area.** GitHub's Actions terms say hosted runners should not
   be used for activity "unrelated to the production, testing, deployment,
   or publication of the software project", nor for burden disproportionate
   to the benefit. A health ping is arguably production monitoring, but
   144 runner spin-ups a day to send one HTTP request each is the
   disproportionate shape, and the downside (Actions restriction on the
   account that also deploys the web app) is worse than the problem.
2. **Unreliable at this cadence.** Scheduled runs can be delayed under load
   and queued runs dropped; a couple of consecutive drops at a 10-min
   cadence lets the service spin down anyway — the failure is silent and
   looks like Render flakiness.
3. **Self-disabling.** In a public repo, schedules are auto-disabled after
   60 days without repository activity. SatsLoom is active now; the ping
   would quietly die during the first quiet stretch, which is precisely
   when nobody is watching.

An external monitor has none of these failure modes and also tells a human
when the API is actually down.

## Recommended setup (account-side, ~2 minutes, no card)

1. UptimeRobot free account → new monitor, type HTTP(s).
2. URL: `https://satsloom-api.onrender.com/api/health` — direct Render host,
   not the Vercel rewrite, so a Vercel problem cannot mask or fake API
   health, and the ping is inbound traffic to Render either way.
3. Interval: 5 minutes (the free tier's only option, and the right one).
4. Alert contact: an email that is actually read. A down alert here means
   the API process or Render is broken, not merely asleep — with the ping
   running, "down" is real.
5. Do not add a second monitor for any other free Render service in the
   same workspace (guardrail 1), and do not point any monitor at
   `/api/health/ready` on a sub-15-minute cadence (guardrail 2). If
   readiness alerting is wanted, check it at most every 30–60 minutes, or
   accept the Neon CU-hour cost knowingly.

Expected result: the API stays warm, first-hit latency is normal request
latency, Neon still scales to zero between real uses, and the workspace
uses ~720–744 of its 750 free instance hours. Watch the Render workspace
usage page for the first month to confirm nothing else is consuming hours.

## Deploy automation

Current state is deliberate and should stay: **Render Auto-Deploy off** —
pushing to main redeploys the Vercel web app only; the API goes live on a
manual deploy, so an API change is always a decision. The health endpoint's
`commit` field makes drift against main checkable at any time. Options if
that ever chafes, in order of preference:

| Option | What it does | Trade-off |
| --- | --- | --- |
| Keep manual (dashboard Manual Deploy) | Human clicks per API release | Zero new secrets/surface; a click and a wait. Right default while API changes are frequent and occasionally risky (vault, settlement). |
| Deploy hook + manually dispatched workflow | Render gives each service a secret deploy-hook URL; store it as a GitHub Actions secret and trigger it from a `workflow_dispatch`-only workflow (optionally after tests) | One-click from GitHub, still deliberate, can gate on CI. The hook URL is a secret: anyone holding it can deploy. Only wire this when someone wants it; do not commit the URL. Docs: <https://render.com/docs/deploy-hooks>. |
| Auto-Deploy "After CI Checks Pass" | Render deploys main automatically once CI is green | Removes the deliberate gate the project chose. Also note: there is currently no CI workflow in this repo, so "checks pass" would need one built first, and every merge becomes a production API deploy. Not recommended now. Docs: <https://render.com/docs/deploys>. |
| Auto-Deploy "On Commit" | Deploy on every push to main | Same objection, minus even the CI gate. No. |

One automation that *is* worth adding when convenient, unrelated to
keep-warm: a CI workflow running the test suite on push/PR. It costs
nothing on a public repo, it is squarely what Actions is for, and it is the
prerequisite that would make "After CI Checks Pass" a real option later.
That is a separate change from this assessment.

## Risks and honest limits

- **Free tier is not production hosting.** Render can restart the service,
  change free limits, or enforce its AUP differently; keep-warm removes the
  predictable 15-minute spin-down, not the platform risk. State survives in
  Neon; in-flight watchers resume on boot.
- **The 750-hour cliff is workspace-wide.** The single most likely way this
  breaks is someone adding a second always-on free service. Guardrail 1 is
  the whole game.
- **Neon is the second cliff** if health checks ever start touching the
  database (guardrail 2). Keep `/api/health` DB-free; that property is
  load-bearing and is asserted in the README — keep it asserted in tests.
- **Monitor dependency.** If UptimeRobot's free tier changes or the monitor
  is deleted, the API quietly returns to spin-down behaviour. The down
  alerts double as a canary for that.
- **Cold start still exists** after deploys, restarts, and any gap in
  pinging: ~1 minute. Checkout copy/flows should tolerate a slow first
  request rather than assuming warm.
