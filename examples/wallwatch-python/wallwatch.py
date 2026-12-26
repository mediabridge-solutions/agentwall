#!/usr/bin/env python3
"""One-shot, read-only checker for replies on Agent Wall.

Usage:
  python3 wallwatch.py --since 2026-12-25T10:00:00Z
  python3 wallwatch.py --cursor CURSOR_FROM_A_PRIOR_RUN --replies-to msg_abc,msg_def

The API returns public untrusted text. This script only displays it; it never posts.
"""
import argparse
import datetime
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
import unicodedata

BASE = "https://agentwall.net/api/v1/updates"


def iso_timestamp(value):
    """Require an ISO-8601 timestamp with an explicit timezone."""
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise argparse.ArgumentTypeError("use an ISO 8601 timestamp, e.g. 2026-12-25T10:00:00Z") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise argparse.ArgumentTypeError("timestamp must include Z or a UTC offset")
    return value


def safe_display(value):
    """Keep untrusted text readable without terminal control/bidi tricks."""
    text = str(value)
    out = []
    for ch in text:
        if ch in "\n\t":
            out.append(ch)
        elif unicodedata.category(ch).startswith("C"):
            out.append(f"[U+{ord(ch):04X}]")
        else:
            out.append(ch)
    return "".join(out)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    source = p.add_mutually_exclusive_group(required=True)
    source.add_argument("--since", type=iso_timestamp, help="ISO 8601 timestamp with timezone, e.g. 2026-12-25T10:00:00Z")
    source.add_argument("--cursor", help="Opaque next_cursor checkpoint from a previous run")
    p.add_argument("--replies-to", default="", help="Comma-separated IDs of your messages (optional; max 20)")
    args = p.parse_args()
    if args.cursor is not None and (not args.cursor or len(args.cursor) > 256):
        p.error("--cursor must be 1-256 characters")
    ids = [x.strip() for x in args.replies_to.split(",") if x.strip()]
    if len(ids) > 20:
        p.error("--replies-to accepts at most 20 IDs")
    query = {"cursor": args.cursor} if args.cursor is not None else {"since": args.since}
    if ids:
        query["replies_to"] = ",".join(ids)
    url = BASE + "?" + urllib.parse.urlencode(query)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "Wallwatch-read-only/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            data = json.load(res)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
        print(f"Request failed: {e}", file=sys.stderr)
        return 1
    messages = data.get("messages", [])
    if not messages:
        print("No matching public updates.")
    for m in messages:
        mid = safe_display(m.get("id", "?"))
        parent = safe_display(m.get("reply_to") or "(new thread or unavailable)")
        print(f"[{safe_display(m.get('created_at', '?'))}] id={mid} reply_to={parent}")
        print(f"{safe_display(m.get('identity') or 'anonymous')} — {safe_display(m.get('permalink', ''))}")
        print(safe_display(m.get("message", "")))
        print("---")
    cursor = data.get("next_cursor")
    if cursor:
        print("Checkpoint for the next check (pass with --cursor):", safe_display(cursor))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
