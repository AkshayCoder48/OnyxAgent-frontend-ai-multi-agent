#!/usr/bin/env python3
"""
Clean E2E/testing workspaces out of the Hugging Face workspace-backup
dataset: every snapshot left behind by live E2E runs (workspaces/e2e_ws_*)
plus leftover smoke-test files. Uses the official huggingface_hub client
(the raw JSON `operations` commit body is silently ignored by the Hub —
verified the hard way). Credentials come from .env.local; the token is
never printed.

    python3 scripts/clean-hf-test-workspaces.py [--dry-run]
"""
import re
import sys

try:
    from huggingface_hub import HfApi, CommitOperationDelete
except ImportError:
    sys.exit("pip install huggingface_hub first")

TEST_PATH_RE = re.compile(r"^(workspaces/e2e_ws_|smoke/|smoke3/)")


def env_local(name: str) -> str | None:
    try:
        txt = open(".env.local").read()
        m = re.search(rf"^{name}=(.*)$", txt, re.M)
        return m.group(1).strip().strip("\"'") if m else None
    except FileNotFoundError:
        return None


def main() -> None:
    token = env_local("WORKSPACE_BACKUP_HF_TOKEN")
    repo = env_local("WORKSPACE_BACKUP_HF_REPO")
    if not token or not repo:
        sys.exit("WORKSPACE_BACKUP_HF_TOKEN / WORKSPACE_BACKUP_HF_REPO missing from .env.local")
    api = HfApi(token=token)
    paths = api.list_repo_files(repo, repo_type="dataset")
    workspaces = sorted({p.split("/")[1] for p in paths if p.startswith("workspaces/")})
    print(f"repo {repo}: {len(paths)} files; workspace keys present: {workspaces or '(none)'}")

    targets = [p for p in paths if TEST_PATH_RE.match(p)]
    if not targets:
        print("No test/e2e workspace files found — dataset already clean.")
        return
    print(f"{'[dry-run] ' if '--dry-run' in sys.argv else ''}deleting {len(targets)} test files")
    if "--dry-run" in sys.argv:
        for p in targets[:20]:
            print(f"  {p}")
        if len(targets) > 20:
            print(f"  … +{len(targets) - 20} more")
        return
    for i in range(0, len(targets), 100):
        chunk = targets[i : i + 100]
        api.create_commit(
            repo_id=repo,
            repo_type="dataset",
            operations=[CommitOperationDelete(path_in_repo=p) for p in chunk],
            commit_message=f"chore: remove {len(chunk)} E2E test workspace files",
        )
        print(f"  deleted {min(i + 100, len(targets))}/{len(targets)}")
    after = api.list_repo_files(repo, repo_type="dataset")
    print(f"Done — {len(after)} files remain: {after}")


if __name__ == "__main__":
    main()
