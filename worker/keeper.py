"""
Keeps the jobs running without GitHub's timer (17 Dec 2026).

GitHub's timer ("schedule") is best effort. From 15 Dec 2026 it started the two 15-minute jobs
only 2 or 3 times a day, with gaps of up to 19 hours, so the prices went old and the WhatsApp
watcher was off for hours. Since then the runs start each other, through GitHub's own "run
workflow" button for programs (workflow_dispatch, which a run's own token may press). The
timers stay in the workflow files as a backup.

Who starts what:
  - The WhatsApp watcher runs around the clock. Beside it, in the same run, `keeper.py watch`
    looks once a minute and starts
      * the price job (stocks.yml) when none is running: in busy hours 10 minutes after the
        last one started, outside busy hours once an hour (a run outside busy hours checks
        once and ends);
      * the market scans (scans.yml) at 06:30 and 21:30 UTC, when no scan run was started
        since that moment. A scan run handles only ratings days that are new, so one run too
        many sends nothing twice.
  - The last step of a watcher run and of a price run is `keeper.py next <workflow>`: when no
    newer run is waiting and the work has to go on (the watcher: always; the price job: in
    busy hours), it starts the next run itself.
  - The price job calls `others()` after every check: it starts the watcher when none is
    running, and the scans when the watcher's keeper missed them.

Nothing here can start runs in a fast loop: `next` waits while three runs of its workflow were
started in the last 15 minutes (a watcher that is logged out ends in a minute), and the other
rules look at when the last run was started.

    python worker/keeper.py watch              beside the WhatsApp watcher, until its run ends
    python worker/keeper.py next stocks.yml    the last step of a run
    python worker/keeper.py others             what the price job does after a check
    python worker/keeper.py status             print what each rule would do now, start nothing
    add --dry to print instead of starting; `watch --once` looks once and ends
"""

import datetime as dt
import json
import os
import sys
import time

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
API = "https://api.github.com"
REF = "main"                               # runs are started from the newest files
STOCKS, WATCHER, SCANS = "stocks.yml", "whatsapp.yml", "scans.yml"
LOOK_SECONDS = 60                          # `watch` looks this often
WATCH_HOURS = 6                            # a job lives 6 hours at most; `watch` never outlives it
STOCKS_BUSY_MINUTES = 10                   # busy hours: a new price run this long after the last one started
STOCKS_IDLE_MINUTES = 60                   # outside busy hours: one check an hour
WATCHER_MINUTES = 15                       # the watcher is started again this long after its last run started
SCAN_SLOTS = ((6, 30), (21, 30))           # UTC, the same moments as the timers in scans.yml
SCAN_LATE_MINUTES = 20                     # `others` starts a scan only when the watcher's keeper missed it this long
CROWD_RUNS, CROWD_MINUTES = 3, 15          # `next` waits while this many runs were started in this many minutes
CROWD_WAIT_MAX = 16 * 60


def utc_now():
    return dt.datetime.now(dt.timezone.utc)


def say(*a):
    print("keeper:", *a, flush=True)


def when(run):
    return dt.datetime.strptime(run["created_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)


def minutes_since(now, run):
    return (now - when(run)).total_seconds() / 60


def unfinished(rs, me=None):
    """The runs that are waiting or working, other than this one."""
    return [r for r in rs if r.get("status") != "completed" and str(r.get("id")) != str(me or "")]


def newest(rs):
    return max(rs, key=when) if rs else None


# ----------------------------------------------------------------------------- the rules

def stocks_due(now, rs, busy_now):
    """Why the price job should be started now, or "" when it should not."""
    if unfinished(rs):
        return ""
    last = newest(rs)
    age = minutes_since(now, last) if last else 1e9
    if busy_now and age >= STOCKS_BUSY_MINUTES:
        return "busy hours and no price run is working"
    if not busy_now and age >= STOCKS_IDLE_MINUTES:
        return f"the last check started {int(min(age, 99999))} minutes ago"
    return ""


def scan_slot(now):
    """The newest moment a scan was due at."""
    slots = [(now - dt.timedelta(days=d)).replace(hour=h, minute=m, second=0, microsecond=0)
             for d in (0, 1) for h, m in SCAN_SLOTS]
    return max(s for s in slots if s <= now)


def scans_due(now, rs, late_minutes=0):
    """Why the scans should be started now, or ""."""
    slot = scan_slot(now)
    if (now - slot).total_seconds() < late_minutes * 60:
        return ""
    if any(when(r) >= slot for r in rs):
        return ""
    return f"no scan was started since {slot:%H:%M} UTC"


def watcher_due(now, rs):
    """Why the WhatsApp watcher should be started now, or ""."""
    if unfinished(rs):
        return ""
    last = newest(rs)
    if last and minutes_since(now, last) < WATCHER_MINUTES:
        return ""
    return "no watcher run is working"


def next_due(workflow, rs, me, busy_now):
    """Why this ending run should start the next run of its own workflow, or ""."""
    if unfinished(rs, me):
        return ""                                   # a newer run is already waiting: it takes over
    if workflow == WATCHER:
        return "the watcher run ended and none is waiting"
    if workflow == STOCKS and busy_now:
        return "the price run ended in busy hours and none is waiting"
    return ""


def crowded(now, rs):
    """True while too many runs of a workflow were started in the last minutes."""
    return sum(1 for r in rs if minutes_since(now, r) < CROWD_MINUTES) >= CROWD_RUNS


# ----------------------------------------------------------------------------- GitHub

def _env(env=None):
    env = os.environ if env is None else env
    return env.get("GITHUB_REPOSITORY"), env.get("GITHUB_TOKEN"), env.get("GITHUB_RUN_ID")


def _headers(token):
    return {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
            "Authorization": "Bearer " + token}


def runs(workflow, n=10, env=None):
    """The newest runs of a workflow."""
    repo, token, _ = _env(env)
    r = requests.get(f"{API}/repos/{repo}/actions/workflows/{workflow}/runs", params={"per_page": n},
                     headers=_headers(token), timeout=20)
    r.raise_for_status()
    return r.json().get("workflow_runs", [])


def start(workflow, why, dry=False, env=None):
    """Start a run of a workflow. True when GitHub took the request."""
    if dry:
        say(f"would start {workflow}: {why}")
        return True
    repo, token, _ = _env(env)
    r = requests.post(f"{API}/repos/{repo}/actions/workflows/{workflow}/dispatches", json={"ref": REF},
                      headers=_headers(token), timeout=20)
    if r.status_code == 204:
        say(f"started {workflow}: {why}")
        return True
    say(f"could not start {workflow}: GitHub answered {r.status_code}")
    return False


def ready(env=None):
    repo, token, _ = _env(env)
    return bool(repo and token)


def busy_now(now=None):
    """True in the price job's busy hours (worker/loop.py)."""
    import loop
    with open(loop.CONFIG_PATH, encoding="utf-8") as f:
        cfg = json.load(f)
    return bool(loop.busy(now or utc_now(), cfg))


# ----------------------------------------------------------------------------- what runs call

def others(dry=False, now=None):
    """After a check of the price job: the watcher has to be running, and the scans started."""
    if not ready():
        return
    now = now or utc_now()
    why = watcher_due(now, runs(WATCHER))
    if why:
        start(WATCHER, why, dry)
    why = scans_due(now, runs(SCANS, 5), SCAN_LATE_MINUTES)
    if why:
        start(SCANS, why, dry)


def next_run(workflow, dry=False, sleep=time.sleep):
    """The last step of a run: start the next run of this workflow when the work has to go on."""
    if not ready():
        say("no GitHub token here: nothing to do")
        return 0
    me = _env()[2]
    waited = 0
    while True:
        rs = runs(workflow)
        why = next_due(workflow, rs, me, busy_now())
        if not why:
            say(f"{workflow}: no new run is needed")
            return 0
        if not crowded(utc_now(), rs) or waited >= CROWD_WAIT_MAX:
            break
        if not waited:
            say(f"{workflow}: {CROWD_RUNS} runs started in the last {CROWD_MINUTES} minutes; waiting before the next one")
        sleep(30)
        waited += 30
    start(workflow, why, dry)
    return 0


def look(seen, dry=False, now=None):
    """One look of `watch`. `seen` remembers the scan moments that are taken care of."""
    now = now or utc_now()
    why = stocks_due(now, runs(STOCKS, 5), busy_now(now))
    if why:
        start(STOCKS, why, dry)
    slot = scan_slot(now)
    if slot not in seen:
        why = scans_due(now, runs(SCANS, 5))
        if not why or start(SCANS, why, dry):
            seen.clear()
            seen.add(slot)


def watch(dry=False, once=False):
    if not ready():
        say("no GitHub token here: nothing to do")
        return 0
    say("watching: the price job and the scans are started from here, GitHub's timer is the backup")
    began, seen, told = time.time(), set(), 0
    while time.time() - began < WATCH_HOURS * 3600:
        try:
            look(seen, dry)
        except Exception as e:                       # a look that fails is followed by the next one
            if time.time() - told > 600:
                say("a look failed:", type(e).__name__, str(e)[:120])
                told = time.time()
        if once:
            break
        time.sleep(LOOK_SECONDS)
    return 0


def status():
    now = utc_now()
    b = busy_now(now)
    say(f"now {now:%Y-%m-%d %H:%M} UTC, busy hours: {'yes' if b else 'no'}")
    for name, rs in ((STOCKS, runs(STOCKS, 5)), (WATCHER, runs(WATCHER)), (SCANS, runs(SCANS, 5))):
        last = newest(rs)
        say(f"{name}: {len(unfinished(rs))} waiting or working, last started "
            f"{int(minutes_since(now, last)) if last else '?'} minutes ago ({last['event'] if last else '-'})")
    say("price job:", stocks_due(now, runs(STOCKS, 5), b) or "nothing to start")
    say("watcher:", watcher_due(now, runs(WATCHER)) or "nothing to start")
    say("scans:", scans_due(now, runs(SCANS, 5)) or "nothing to start")
    return 0


def main(argv):
    dry = "--dry" in argv
    words = [a for a in argv if not a.startswith("--")]
    what = words[0] if words else ""
    if what == "watch":
        return watch(dry, "--once" in argv)
    if what == "next" and len(words) > 1:
        try:
            return next_run(words[1], dry)
        except Exception as e:                       # the run itself is over: never fail it from here
            say("could not start the next run:", type(e).__name__, str(e)[:120])
            return 0
    if what == "others":
        others(dry)
        return 0
    if what == "status":
        return status()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
