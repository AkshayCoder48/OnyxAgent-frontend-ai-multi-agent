#!/usr/bin/env python3
"""
READ-ONLY checker for the Onyx Agent workspace-persistence Hugging Face
dataset: lists every persisted workspace and its ACTIVE snapshot so you can
see at a glance whether snapshots are actually being written (and when the
last one happened).

    python3 scripts/check-hf-dataset.py --token hf_… --repo user/onyx-agent-workspaces
    # or via env: HF_TOKEN / HF_REPO, or .env.local (WORKSPACE_BACKUP_HF_*)

Nothing is written or deleted — listing only.
"""
import argparse
import base64
import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timezone

API = "https://huggingface.co/api"


def env_local(name: str) -> str | None:
    try:
        txt = open(".env.local").read()
        m = re.search(rf"^{name}=(.*)$", txt, re.M)
        return m.group(1).strip().strip("\"'") if m else None
    except FileNotFoundError:
        return None


def fetch_json(token: str, url: str):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read()), r.headers.get("link") or ""


def parse_pointer(body: str) -> dict | None:
    """latest.json is plain JSON on the hub; a base64 text-record wrapper
    is handled as a legacy fallback (see the HF backup adapter)."""
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        pass
    try:
        record = json.loads(body)
        content = record["value"]["content"]
        return json.loads(base64.b64decode(content).decode("utf-8"))
    except Exception:
        return None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--token", default=None)
    ap.add_argument("--repo", default=None)
    args = ap.parse_args()
    token = args.token or env_local("WORKSPACE_BACKUP_HF_TOKEN") or os.environ.get("HF_TOKEN")
    repo = args.repo or env_local("WORKSPACE_BACKUP_HF_REPO") or os.environ.get("HF_REPO")
    if not token or not repo:
        sys.exit("Need a token and repo: --token hf_… --repo user/onyx-agent-workspaces (or HF_TOKEN/HF_REPO env).")

    # Paginate the repo tree; collect every workspace's pointer path.
    pointers: dict[str, str] = {}
    files_total = 0
    url: str | None = f"{API}/datasets/{repo}/tree/main?recursive=true"
    while url:
        items, link = fetch_json(token, url)
        for it in items:
            if it.get("type") != "file":
                continue
            files_total += 1
            m = re.match(r"^workspaces/(.+)/latest\.json$", it["path"])
            if m:
                pointers[m.group(1)] = it["path"]
        nxt = re.search(r'<([^>]+)>;\s*rel="next"', link)
        url = nxt.group(1) if nxt else None

    print(f"dataset {repo}: {files_total} file(s) total")
    if not pointers:
        print("\nNO SNAPSHOTS — the dataset has no workspaces at all.")
        print("Either the app has no Hugging Face credentials configured")
        print("(Settings → API Keys → Hugging Face), or no agent job has")
        print("touched the sandbox yet.")
        return

    print(f"\n{len(pointers)} persisted workspace(s):\n")
    rows = []
    for ws, path in pointers.items():
        req = urllib.request.Request(
            f"https://huggingface.co/datasets/{repo}/resolve/main/{path}",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(req) as r:
            ptr = parse_pointer(r.read().decode("utf-8", "replace").strip())
        if ptr is None:
            print(f"  {ws}: unreadable pointer — skipping")
            continue
        updated = ptr.get("updatedAt")
        if isinstance(updated, (int, float)):
            updated = datetime.fromtimestamp(updated / 1000, tz=timezone.utc).isoformat(timespec="seconds")
        rows.append((updated or "", ws, ptr))
    rows.sort(key=lambda r: r[0], reverse=True)
    for updated, ws, ptr in rows:
        size = ptr.get("byteLength", 0)
        size_h = f"{size / 1_048_576:.1f} MB" if size >= 1_048_576 else f"{round(size / 1024)} KB"
        print(f"  {ws}")
        print(
            f"    active snapshot {ptr.get('snapshotId', '?')}  ·  "
            f"{ptr.get('fileCount', '?')} files  ·  {size_h}  ·  updated {updated or '?'}"
        )
    print(f"\nLast write: {rows[0][0] or '?'}")


if __name__ == "__main__":
    main()
