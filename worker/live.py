"""
Candles for the app's candles window, refreshed every minute while the US market is open.

The stock check (run.py) saves its data in the repository every 15 minutes, and the website copy
follows about a minute later. That is too slow and too heavy for one-minute candles. So this
script publishes small files on a branch of their own, `live`, as a single commit that replaces
the one before it (the branch has no history and the website is not rebuilt):

    h/<TICKER>.json     {"t", "at", "m5": [...], "h1": [...]}   5-minute candles of the last 5 trading
                        days and 1-hour candles of the last 60 days; refreshed every 15 minutes
    m/<TICKER>.json     {"t", "at", "m1": [...]}                 the last 120 one-minute candles
    t/<MINUTE>/<TICKER>.json                                     the same m files, under the number of
                        the minute they were published in (minutes since 1970)
    m/_all.json and t/<MINUTE>/_all.json   {"at", "p": {ticker: [minute, close]}}   every stock's newest
                        price in one file: the app's list and demo follow it every minute
    q/<SLOT>/_all.json  {"at", "w", "p": {ticker: [minute, price]}}   the same, every 15 seconds (4 Dec 2026):
                        SLOT is the number of the 15-second period it was fetched in (seconds since 1970 // 15),
                        "w" the moment it was fetched (milliseconds). The demo's orders go through at these
                        prices. `--quick` publishes only this folder, from one request for all the stocks.

A candle is [minute, open, high, low, close]; the minute is its start, in minutes since 1970 (UTC).
Only regular trading hours, 09:30 to 16:00 New York time.

Why the folder named after the minute: GitHub's file server keeps every address for 5 minutes, so
m/<TICKER>.json can be up to 5 minutes old. An address that did not exist a minute ago is served
fresh, but one that is asked for before its file exists answers "not found" for 5 minutes. So
the app never asks early: just after a minute ends it asks for the folder of that minute (the
loop publishes at about second 45 of every minute). Outside market hours it reads m/.

worker/loop.py runs this once a minute during market hours and after every stock check.

    python worker/live.py              download, publish
    python worker/live.py --quick      only the newest prices (q/<SLOT>/), in one request; needs a full publish before it
    python worker/live.py --dry        download and print, publish nothing
    python worker/live.py --out DIR    write the files into DIR instead of publishing (for tests)
"""

import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import time
from zoneinfo import ZoneInfo

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATA_DIR = os.path.join(ROOT, "data")
BRANCH = "live"
ALL_FILE = "_all.json"                 # next to the stocks' own files in m/ and in t/<MINUTE>/
KEEP_M1 = 120                          # one-minute candles kept: two hours
HISTORY_MAX_AGE = 14 * 60              # seconds: the 5-minute and 1-hour candles are fetched again after this
CACHE_PATH = os.path.join(tempfile.gettempdir(), "claude_news_live_history.json")
PREV_PATH = os.path.join(tempfile.gettempdir(), "claude_news_live_minutes.json")   # the minute folders published last
STATE_PATH = os.path.join(tempfile.gettempdir(), "claude_news_live_state.json")    # the folders of the last publish, for --quick
Q_SECONDS = 15                         # the newest prices are published this often (q/<SLOT>/)
Q_KEEP = 3                             # quick folders kept before the newest one: the app asks for a slot just after it
SPARK_URL = "https://query1.finance.yahoo.com/v8/finance/spark"
SPARK_CHUNK = 20                       # stocks per request
CLIENT = {"User-Agent": "claude-news-app/1.0"}      # a plain program, said plainly
NY = ZoneInfo("America/New_York")
OPEN_MIN, CLOSE_MIN = 9 * 60 + 30, 16 * 60


def symbols():
    """Every stock the app can open a chart of: the list, and the stocks of Claude's demo account."""
    out = []
    try:
        with open(os.path.join(DATA_DIR, "settings.json"), encoding="utf-8") as f:
            out = list(json.load(f).get("tickers") or {})
    except (OSError, ValueError):
        pass
    try:
        with open(os.path.join(DATA_DIR, "claude_demo.json"), encoding="utf-8") as f:
            out += [h["ticker"] for h in json.load(f).get("holdings", []) if h.get("ticker") not in out]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return out


def price(v):
    return round(float(v), 2 if v >= 1 else 4)


def candles(tickers, period, interval):
    """{ticker: [[minute, open, high, low, close], ...]} from Yahoo, regular hours only."""
    import pandas as pd
    import yfinance as yf
    from run import _table
    data = yf.download(list(tickers), period=period, interval=interval, auto_adjust=True, progress=False,
                       threads=True, prepost=False)
    tables = {f: _table(data, f, list(tickers)) for f in ("Open", "High", "Low", "Close")}
    idx = tables["Close"].index
    if idx.tz is None:
        idx = idx.tz_localize("America/New_York")
    ny = idx.tz_convert(NY)
    minute_of_day = ny.hour * 60 + ny.minute
    keep = (minute_of_day >= OPEN_MIN) & (minute_of_day < CLOSE_MIN)
    minutes = [int(ts.value // 60_000_000_000) for ts in idx]      # .value is nanoseconds whatever the table's unit
    out = {}
    for t in tables["Close"].columns:
        cols = [tables[f][t].values for f in ("Open", "High", "Low", "Close")]
        rows = []
        for k, m in enumerate(minutes):
            if not keep[k]:
                continue
            o, h, l, c = (cols[j][k] for j in range(4))
            if pd.isna(c) or pd.isna(o) or pd.isna(h) or pd.isna(l):
                continue
            o, h, l, c = price(o), price(h), price(l), price(c)
            rows.append([int(m), o, max(h, o, c), min(l, o, c), c])
        if rows:
            out[str(t)] = rows
    return out


def history(tickers, force=False):
    """The 5-minute and 1-hour candles. Kept between runs of this script for 14 minutes."""
    try:
        with open(CACHE_PATH, encoding="utf-8") as f:
            cache = json.load(f)
    except (OSError, ValueError):
        cache = {}
    fresh = time.time() - cache.get("at", 0) < HISTORY_MAX_AGE and all(t in cache.get("m5", {}) for t in tickers)
    if fresh and not force:
        return cache, False
    try:
        new = {"at": time.time(), "m5": candles(tickers, "5d", "5m"), "h1": candles(tickers, "60d", "60m")}
    except Exception as e:
        print("live: no history this time:", type(e).__name__, e, flush=True)
        return cache, False
    if not new["m5"]:
        return cache, False
    try:
        with open(CACHE_PATH, "w", encoding="utf-8") as f:
            json.dump(new, f, separators=(",", ":"))
    except OSError:
        pass
    return new, True


def build(tickers, force_history=False):
    """(h files, m files): {name: text}. Raises when the one-minute download fails."""
    m1 = candles(tickers, "2d", "1m")
    if not m1:
        raise RuntimeError("no one-minute prices")
    hist, _ = history(tickers, force_history)
    at = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    dump = lambda d: json.dumps(d, separators=(",", ":"))   # noqa: E731
    h_files, m_files = {}, {}
    for t in tickers:
        if t in m1:
            m_files[t + ".json"] = dump({"t": t, "at": at, "m1": m1[t][-KEEP_M1:]})
        if t in hist.get("m5", {}):
            h_files[t + ".json"] = dump({"t": t, "at": at, "m5": hist["m5"][t], "h1": hist.get("h1", {}).get(t, [])})
    # every stock's newest price in one small file, for the app's list and demo: {ticker: [minute, close]}
    m_files[ALL_FILE] = dump({"at": at, "p": {t: [m1[t][-1][0], m1[t][-1][4]] for t in tickers if t in m1}})
    return h_files, m_files


def quick_prices(tickers):
    """{ticker: [minute, price]}: every stock's newest price from Yahoo's chart summary, one request for up to
    20 stocks. The minute is the start of the one-minute candle the price belongs to; a candle still being
    made gives the newest trade so far."""
    out = {}
    for k in range(0, len(tickers), SPARK_CHUNK):
        part = tickers[k:k + SPARK_CHUNK]
        r = requests.get(SPARK_URL, params={"symbols": ",".join(part), "range": "1d", "interval": "1m"}, headers=CLIENT, timeout=10)
        r.raise_for_status()
        data = r.json()
        for t in part:
            v = data.get(t) if isinstance(data, dict) else None
            if not isinstance(v, dict):
                continue
            stamps, closes = v.get("timestamp") or [], v.get("close") or []
            for when, c in zip(reversed(stamps), reversed(closes)):
                if c is None or when is None:
                    continue
                ny = dt.datetime.fromtimestamp(int(when), NY)
                if OPEN_MIN <= ny.hour * 60 + ny.minute < CLOSE_MIN and float(c) > 0:
                    out[t] = [int(when) // 60, price(c)]
                break                                        # only the newest
    return out


def quick_file(prices, fetched=None):
    fetched = time.time() if fetched is None else fetched
    return json.dumps({"at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "w": int(fetched * 1000), "p": prices},
                      separators=(",", ":"))


# ----------------------------------------------------------------- publish ---
def git(*args, text_in=None):
    # bytes in and out: in text mode Windows would turn every line end into two characters
    p = subprocess.run(["git", *args], cwd=ROOT, input=None if text_in is None else text_in.encode("utf-8"), capture_output=True)
    if p.returncode:
        raise RuntimeError("git " + args[0] + ": " + (p.stderr or p.stdout).decode("utf-8", "replace").strip()[-300:])
    return p.stdout.decode("utf-8", "replace").strip()


def tree(entries):
    """A git tree out of (mode, kind, id, name) rows."""
    return git("mktree", text_in="".join(f"{mode} {kind} {sha}\t{name}\n" for mode, kind, sha, name in entries))


def files_tree(files):
    return tree([("100644", "blob", git("hash-object", "-w", "--stdin", text_in=text), name)
                 for name, text in sorted(files.items())])


def _state():
    try:
        with open(STATE_PATH, encoding="utf-8") as f:
            st = json.load(f)
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_state(st):
    try:
        with open(STATE_PATH, "w", encoding="utf-8") as f:
            json.dump(st, f)
    except OSError:
        pass


def q_folder(st, slot, text):
    """The q tree: this slot's _all.json and the few slots before it (the app asks for a slot just after it ended)."""
    q = {int(k): v for k, v in (st.get("q") or {}).items() if slot - Q_KEEP <= int(k) < slot}
    keep = {}
    for k, sha in q.items():
        try:
            git("cat-file", "-e", sha)
            keep[k] = sha
        except RuntimeError:
            pass
    keep[slot] = files_tree({ALL_FILE: text})
    st["q"] = {str(k): v for k, v in keep.items()}
    return tree([("040000", "tree", sha, str(k)) for k, sha in sorted(keep.items(), key=lambda x: str(x[0]))])


def push_root(rows, message):
    root = tree(sorted(rows, key=lambda r: r[3]))
    commit = git("-c", "user.name=stock-checks[bot]", "-c", "user.email=stock-checks@users.noreply.github.com",
                 "commit-tree", root, "-m", message)
    git("push", "-q", "-f", "origin", f"{commit}:refs/heads/{BRANCH}")


def publish_quick(prices, fetched=None):
    """Only the newest prices, in q/<SLOT>/, keeping the folders of the last full publish. None when there was no
    full publish yet in this run (its folders are not known, and the branch must not lose them)."""
    fetched = time.time() if fetched is None else fetched
    st = _state()
    rows = [tuple(r) for r in st.get("rows") or [] if isinstance(r, list) and len(r) == 4 and r[3] != "q"]
    if not rows:
        return None
    slot = int(fetched // Q_SECONDS)
    rows.append(("040000", "tree", q_folder(st, slot, quick_file(prices, fetched)), "q"))
    push_root(rows, f"live quick {slot}")
    _save_state(st)
    return slot


def publish(h_files, m_files, minute=None):
    """One commit with no parent, pushed over the `live` branch. Files that did not change are not sent again."""
    minute = int(time.time() // 60) if minute is None else minute
    m_tree = files_tree(m_files)
    # The folder of the minute before stays for one more round: the app asks for a minute's folder
    # during the minute after it, and must still find it when this publish has already happened.
    folders = [("040000", "tree", m_tree, str(minute))]
    try:
        with open(PREV_PATH, encoding="utf-8") as f:
            before = {int(k): v for k, v in json.load(f).items() if minute - 3 <= int(k) < minute}
    except (OSError, ValueError):
        before = {}
    if before:
        last = max(before)
        try:
            git("cat-file", "-e", before[last])
            folders.append(("040000", "tree", before[last], str(last)))
        except RuntimeError:
            before = {}
    try:
        with open(PREV_PATH, "w", encoding="utf-8") as f:
            json.dump({**({max(before): before[max(before)]} if before else {}), minute: m_tree}, f)
    except OSError:
        pass
    rows = [("040000", "tree", m_tree, "m"), ("040000", "tree", tree(sorted(folders, key=lambda r: r[3])), "t")]
    if h_files:
        rows.append(("040000", "tree", files_tree(h_files), "h"))
    # the 15-second folder of this moment too, with the same newest prices (4 Dec 2026)
    st, now = _state(), time.time()
    st["rows"] = [list(r) for r in rows]
    try:
        newest = json.loads(m_files.get(ALL_FILE) or "{}").get("p") or {}
    except ValueError:
        newest = {}
    q_rows = rows + [("040000", "tree", q_folder(st, int(now // Q_SECONDS), quick_file(newest, now)), "q")] if newest else rows
    push_root(q_rows, f"live {minute}")
    _save_state(st)
    return minute


def main(argv):
    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    tickers = symbols()
    if not tickers:
        print("live: no stocks", flush=True)
        return 0
    began = time.time()
    if "--quick" in argv:
        try:
            prices = quick_prices(tickers)
        except Exception as e:
            print("live: no quick prices:", type(e).__name__, str(e)[:120], flush=True)
            return 1
        if not prices:
            return 1
        if "--dry" in argv:
            print(f"live: quick prices for {len(prices)} stocks, not published: {quick_file(prices)[:300]}", flush=True)
            return 0
        try:
            slot = publish_quick(prices, began)
        except Exception as e:
            print("live: could not publish quick prices:", type(e).__name__, e, flush=True)
            return 1
        if slot is None:
            print("live: quick prices wait for the first full publish of this run", flush=True)
        return 0
    try:
        h_files, m_files = build(tickers, force_history="--history" in argv)
    except Exception as e:
        print("live: nothing published:", type(e).__name__, e, flush=True)
        return 1
    size = sum(len(x) for x in m_files.values()), sum(len(x) for x in h_files.values())
    if "--out" in argv:
        out = argv[argv.index("--out") + 1]
        for folder, files in (("m", m_files), ("h", h_files)):
            os.makedirs(os.path.join(out, folder), exist_ok=True)
            for name, text in files.items():
                with open(os.path.join(out, folder, name), "w", encoding="utf-8") as f:
                    f.write(text)
        print(f"live: wrote {len(m_files)} + {len(h_files)} files to {out} ({size[0]} + {size[1]} bytes)", flush=True)
        return 0
    if "--dry" in argv:
        print(f"live: {len(m_files)} minute files ({size[0]} bytes), {len(h_files)} history files ({size[1]} bytes), not published", flush=True)
        return 0
    try:
        minute = publish(h_files, m_files)
    except Exception as e:
        print("live: could not publish:", type(e).__name__, e, flush=True)
        return 1
    print(f"live: published minute {minute} for {len(m_files) - 1} stocks in {time.time() - began:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
