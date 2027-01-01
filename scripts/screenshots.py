# /// script
# requires-python = ">=3.12"
# dependencies = ["playwright"]
# ///
"""Take the README's screenshots from a demo server with made-up data: `just screenshots`.

Needs Google Chrome. Run it after every change that alters one of these pages.
"""

import json
import os
import subprocess
import tempfile
from datetime import date, timedelta
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "screenshots"
PORT = "18791"
BASE = f"http://127.0.0.1:{PORT}"


def day(offset: int) -> str:
    return (date.today() + timedelta(days=offset)).isoformat()


PATTERNS = """# Patterns

What has held up over several weeks, with the date it was last seen.

## Sleep and hard days

- **Under 6.5 h of sleep, intervals feel a zone harder.** Move them by a day, keep the easy run.
- Two hard days in a row work, three do not.

## Fuel

| Session | What works |
| --- | --- |
| Up to 75 min | Water only |
| Long run | 60 g of carbs per hour, from minute 30 |
| Evening strength | A snack two hours before |

## Motivation

- A session with a fixed meeting point happens. A session "some time on Saturday" does not.
"""
MORNING = """Good morning check for Alex.

1. Call start_session and read the open items.
2. Read last night's sleep, HRV and resting heart rate.
3. Compare with the plan for today: go, go easier, or move it.
4. Answer in at most five lines. End with one concrete next action.
"""
WEEKLY = """Weekly review, Sunday evening.

1. Call start_session, then get_metrics for the last four weeks.
2. What was planned, what happened, and what explains the difference?
3. Propose next week with two key sessions. Write the result to the journal.
"""
CALLS = [
    ("update_reference", {"name": "patterns", "content": PATTERNS}),
    ("append_journal", {"entry": "Long run 18 km, easy throughout. 60 g of carbs per hour worked well."}),
    ("append_journal", {"entry": "Slept 6 h. Moved the intervals to Thursday, easy 40 min instead."}),
    (
        "append_journal",
        {"entry": "Half marathon in spring is the goal: under 1:45, without a sore Achilles."},
    ),
    (
        "add_open_item",
        {
            "kind": "commitment",
            "content": "If it rains on Thursday, then intervals on the treadmill.",
            "relevant_date": day(2),
        },
    ),
    (
        "add_open_item",
        {"kind": "flag", "content": "Left Achilles: ask about morning stiffness.", "relevant_date": day(5)},
    ),
    ("save_routine", {"name": "morning-check", "cadence": "daily 07:00", "prompt": MORNING}),
    ("save_routine", {"name": "weekly-review", "cadence": "Sundays 18:00", "prompt": WEEKLY}),
]


def write_records(data: Path) -> None:
    [user] = (data / "users").iterdir()
    env = os.environ | {"SEED_DIR": "seed-template"}
    for name, args in CALLS:
        cmd = ["npx", "tsx", "src/cli-main.ts", "--db", str(user), "call", name, json.dumps(args)]
        done = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True)
        if done.returncode:
            raise SystemExit(f"{name}: {done.stdout}{done.stderr}")


def shoot(page, path: str, name: str) -> None:
    page.goto(BASE + path)
    # The address a reader would see, instead of the demo server's.
    page.evaluate(
        """(pairs) => { for (const [from, to] of pairs) {
          const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) walk.currentNode.data = walk.currentNode.data.replaceAll(from, to);
          for (const t of document.querySelectorAll('textarea,input')) t.value = t.value.replaceAll(from, to);
        }}""",
        [[BASE, "https://coaching.example.com"], [BASE[7:], "coaching.example.com"]],
    )
    page.screenshot(path=OUT / f"{name}.png")
    print(name)


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as p:
        data = Path(tmp)
        cmd = ["node", "--import", "tsx", "scripts/demo-server.ts", tmp, PORT]
        server = subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.PIPE, text=True)
        try:
            for line in server.stdout:
                if line.strip() == "ready":
                    break
            else:
                raise SystemExit("the demo server did not start")
            chrome = p.chromium.launch(channel="chrome")
            view = {
                "viewport": {"width": 1000, "height": 1000},
                "device_scale_factor": 1.5,
                "locale": "en-US",
            }
            light = chrome.new_context(**view, color_scheme="light")
            page = light.new_page()
            page.goto(f"{BASE}/account/login")
            write_records(data)
            shoot(page, "/", "landing")
            shoot(page, "/routines", "routines")
            shoot(page, "/account/data/doc?type=reference&name=patterns", "editor")
            dark = chrome.new_context(**view, color_scheme="dark", storage_state=light.storage_state())
            shoot(dark.new_page(), "/account", "account-dark")
            chrome.close()
        finally:
            server.terminate()
            server.wait()


if __name__ == "__main__":
    main()
