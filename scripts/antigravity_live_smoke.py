"""Live Antigravity function-call and direct GitHub commit smoke test.

Requires GEMINI_API_KEY and the GitHub Actions GITHUB_TOKEN with contents:write.
Creates a uniquely named test branch and commits one smoke-test file. No PR is created.
"""
from __future__ import annotations

import base64
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "infra"))
from antigravity_worker import run_request  # noqa: E402


def github_request(method: str, url: str, token: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "Devora-Antigravity-Smoke-Test",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        # Never print request headers or token. The status is enough to diagnose auth/scope.
        raise RuntimeError(f"GitHub API returned HTTP {exc.code} for {method} {url.split('?')[0]}") from None


def require(value: str | None, name: str) -> str:
    if not value:
        raise RuntimeError(f"Required environment variable {name} is missing.")
    return value


def main() -> int:
    api_key = require(os.environ.get("GEMINI_API_KEY"), "GEMINI_API_KEY")
    github_token = require(os.environ.get("GITHUB_TOKEN"), "GITHUB_TOKEN")
    repository = require(os.environ.get("GITHUB_REPOSITORY"), "GITHUB_REPOSITORY")
    run_id = require(os.environ.get("GITHUB_RUN_ID"), "GITHUB_RUN_ID")
    attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "1")
    owner, repo = repository.split("/", 1)

    branch = f"test/antigravity-live-{run_id}-{attempt}"
    path = f"tests/antigravity-live-smoke-{run_id}.txt"
    content = f"Google Antigravity hosted-agent tool round-trip verified in GitHub Actions run {run_id}.\n"
    message = f"Verify Antigravity live tool round-trip ({run_id})"

    api_root = f"https://api.github.com/repos/{owner}/{repo}"
    main_ref = github_request(
        "GET", f"{api_root}/git/ref/heads/main", github_token
    )
    base_sha = main_ref["object"]["sha"]
    github_request(
        "POST",
        f"{api_root}/git/refs",
        github_token,
        {"ref": f"refs/heads/{branch}", "sha": base_sha},
    )

    tool = {
        "type": "function",
        "function": {
            "name": "github_commit_files",
            "description": (
                "Create a direct Git commit on the supplied test branch. "
                "Do not create a pull request."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "repository_full_name": {"type": "string"},
                    "branch": {"type": "string"},
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                    "message": {"type": "string"},
                },
                "required": [
                    "repository_full_name", "branch", "path", "content", "message"
                ],
                "additionalProperties": False,
            },
        },
    }
    messages = [
        {
            "role": "system",
            "content": (
                "You are Devora, an autonomous coding agent. You must use the "
                "github_commit_files function exactly once to commit the requested "
                "file. Do not claim success until the function result contains a commit SHA. "
                "Do not create a pull request."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Use github_commit_files to create exactly this file in repository "
                f"{repository}, branch {branch}: path {path}. Its complete content "
                f"must be: {content.strip()!r}. Commit message: {message}. "
                "Do not use another repository, branch, or file path."
            ),
        },
    ]

    first = run_request({
        "model": "gemini-3.8-flash",
        "thinking_level": "medium",
        "messages": messages,
        "tools": [tool],
    })
    if not first.get("ok"):
        error = first.get("error") or {}
        raise RuntimeError(
            f"Antigravity primary request failed: HTTP {error.get('status', 0)} "
            f"{error.get('reason', '')} {error.get('message', '')}".strip()
        )

    interaction = first["interaction"]
    calls = [
        step for step in interaction.get("steps", [])
        if step.get("type") == "function_call"
    ]
    if len(calls) != 1 or calls[0].get("name") != "github_commit_files":
        raise RuntimeError(
            "Antigravity did not return exactly one github_commit_files function call."
        )

    call = calls[0]
    if not call.get("id"):
        raise RuntimeError("Antigravity function call did not include a call ID.")
    args = call.get("arguments") or {}
    expected = {
        "repository_full_name": repository,
        "branch": branch,
        "path": path,
        "content": content,
        "message": message,
    }
    if args != expected:
        raise RuntimeError("Antigravity returned function arguments outside the smoke-test allowlist.")

    encoded = base64.b64encode(content.encode("utf-8")).decode("ascii")
    encoded_path = urllib.parse.quote(path, safe="/")
    commit_result = github_request(
        "PUT",
        f"{api_root}/contents/{encoded_path}",
        github_token,
        {
            "message": message,
            "content": encoded,
            "branch": branch,
        },
    )
    commit_sha = commit_result.get("commit", {}).get("sha")
    if not commit_sha:
        raise RuntimeError("GitHub accepted no commit SHA for the direct contents update.")
    verified_file = github_request(
        "GET",
        f"{api_root}/contents/{encoded_path}?ref={urllib.parse.quote(branch, safe='')}",
        github_token,
    )
    verified_content = base64.b64decode(verified_file.get("content", "")).decode("utf-8")
    if verified_content != content:
        raise RuntimeError("GitHub file verification did not match the committed smoke-test content.")

    assistant_message = {
        "role": "assistant",
        "content": interaction.get("output_text") or "",
        "tool_calls": [{
            "id": str(call.get("id") or "antigravity-live-call"),
            "type": "function",
            "function": {
                "name": "github_commit_files",
                "arguments": json.dumps(args, separators=(",", ":")),
            },
        }],
    }
    tool_result = {
        "role": "tool",
        "tool_call_id": assistant_message["tool_calls"][0]["id"],
        "content": json.dumps({
            "success": True,
            "commit_sha": commit_sha,
            "branch": branch,
            "pull_request_created": False,
        }),
    }
    second = run_request({
        "model": "gemini-3.8-flash",
        "thinking_level": "medium",
        "messages": [*messages, assistant_message, tool_result],
        "tools": [tool],
    })
    if not second.get("ok"):
        error = second.get("error") or {}
        raise RuntimeError(
            f"Antigravity tool-result continuation failed: HTTP {error.get('status', 0)} "
            f"{error.get('reason', '')} {error.get('message', '')}".strip()
        )

    final_text = second["interaction"].get("output_text") or ""
    if not final_text:
        raise RuntimeError("Antigravity did not produce a final response after the GitHub tool result.")

    print("ANTIGRAVITY_LIVE_SMOKE_OK")
    print(f"model=gemini-3.8-flash")
    print(f"repository={repository}")
    print(f"branch={branch}")
    print(f"path={path}")
    print(f"commit_sha={commit_sha}")
    print("pull_request_created=false")
    print("tool_result_round_trip=passed")
    print(f"final_response={final_text[:500]}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        # Worker errors are already redacted; never print environment values.
        print(f"ANTIGRAVITY_LIVE_SMOKE_FAILED: {str(exc)[:1200]}", file=sys.stderr)
        raise SystemExit(1)
