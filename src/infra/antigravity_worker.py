"""One-shot Google Antigravity Interactions API worker for Devora's Node host."""
from __future__ import annotations

import importlib.metadata
import json
import os
import re
import sys
import time
from typing import Any

from google import genai
from google.genai import types
from google.genai.errors import APIError

AGENT = "antigravity-preview-09-2026"
REQUIRED_SDK_VERSION = "3.12.0"


def _text_content(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _json_value(value: str) -> Any:
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return value


def build_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Translate Devora's OpenAI-style transcript and tools into Interactions steps."""
    system_parts: list[str] = []
    steps: list[dict[str, Any]] = []
    call_names: dict[str, str] = {}

    messages = payload.get("messages") or []
    # Interactions API continuations must resume the prior interaction rather
    # than replaying its function_call as a new input step. The Node adapter
    # attaches the interaction ID to the assistant message that produced it.
    previous_interaction_id = None
    resume_after = -1
    for index, message in enumerate(messages):
        if message.get("role") == "assistant" and message.get("_antigravityInteractionId"):
            previous_interaction_id = str(message["_antigravityInteractionId"])
            resume_after = index

    for index, message in enumerate(messages):
        role = message.get("role")
        if previous_interaction_id and index <= resume_after:
            if role == "system":
                content = _text_content(message.get("content"))
                if content:
                    system_parts.append(content)
            elif role == "assistant":
                for call in message.get("tool_calls") or []:
                    call_id = str(call.get("id") or "")
                    function = call.get("function") or {}
                    name = str(function.get("name") or "")
                    if call_id and name:
                        call_names[call_id] = name
            continue
        content = _text_content(message.get("content"))
        if role == "system":
            if content:
                system_parts.append(content)
        elif role == "user":
            steps.append({
                "type": "user_input",
                "content": [{"type": "text", "text": content}],
            })
        elif role == "assistant":
            if content:
                steps.append({
                    "type": "model_output",
                    "content": [{"type": "text", "text": content}],
                })
            for call in message.get("tool_calls") or []:
                call_id = str(call.get("id") or "")
                function = call.get("function") or {}
                name = str(function.get("name") or "")
                if not call_id or not name:
                    raise ValueError("Assistant tool calls require an id and function name.")
                arguments = _json_value(function.get("arguments") or "{}")
                if not isinstance(arguments, dict):
                    raise ValueError("Tool-call arguments must decode to a JSON object.")
                call_names[call_id] = name
                steps.append({
                    "type": "function_call",
                    "id": call_id,
                    "name": name,
                    "arguments": arguments,
                })
        elif role == "tool":
            call_id = str(message.get("tool_call_id") or "")
            if not call_id:
                raise ValueError("Tool results require tool_call_id.")
            result_step = {
                "type": "function_result",
                "call_id": call_id,
                "result": _json_value(content),
            }
            if call_names.get(call_id):
                result_step["name"] = call_names[call_id]
            steps.append(result_step)

    function_tools = []
    for tool in payload.get("tools") or []:
        function = tool.get("function") or {}
        if tool.get("type") != "function" or not function.get("name"):
            continue
        declaration = {
            "type": "function",
            "name": function["name"],
            "description": function.get("description") or "",
        }
        if function.get("parameters") is not None:
            declaration["parameters"] = function["parameters"]
        function_tools.append(declaration)

    model = str(payload.get("model") or os.environ.get("ANTIGRAVITY_AGENT_MODEL") or "gemini-3.8-flash").strip()
    if not model:
        raise ValueError("ANTIGRAVITY_AGENT_MODEL must not be empty.")

    request: dict[str, Any] = {
        "agent": AGENT,
        "environment": "remote",
        "agent_config": {"type": "antigravity", "model": model},
        "system_instruction": "\n\n".join(system_parts),
        "input": steps,
        "tools": function_tools,
    }
    if previous_interaction_id:
        request["previous_interaction_id"] = previous_interaction_id
    return request


def _redact(value: Any, api_key: str | None) -> str:
    text = str(value or "Google Antigravity request failed")
    if api_key:
        text = text.replace(api_key, "[REDACTED]")
    text = re.sub(r"(?i)(AIza[0-9A-Za-z_-]{20,})", "[REDACTED]", text)
    text = re.sub(
        r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s,;]+",
        r"\1[REDACTED]",
        text,
    )
    return text[:1200]


def _error_payload(exc: Exception, api_key: str | None) -> dict[str, Any]:
    """Extract useful HTTP diagnostics across google-genai exception variants."""
    exception_state = {}
    try:
        exception_state = vars(exc)
    except (TypeError, AttributeError):
        exception_state = {}

    response = None
    for attr in ("response", "_response", "http_response", "_http_response"):
        candidate = getattr(exc, attr, None)
        if candidate is not None:
            response = candidate
            break

    status_code = None
    for candidate in (
        getattr(response, "status_code", None) if response is not None else None,
        getattr(response, "status", None) if response is not None else None,
        getattr(exc, "status_code", None),
        getattr(exc, "code", None),
    ):
        try:
            parsed = int(candidate)
            if 100 <= parsed <= 599:
                status_code = parsed
                break
        except (TypeError, ValueError):
            continue

    details = None
    raw_body = None
    body_candidates = []
    for source in (response, exc):
        if source is None:
            continue
        for attr in ("text", "content", "_content", "body", "_body", "data"):
            try:
                candidate = getattr(source, attr, None)
                if callable(candidate):
                    candidate = candidate()
            except Exception:
                continue
            if isinstance(candidate, bytes):
                candidate = candidate.decode("utf-8", errors="replace")
            if isinstance(candidate, str) and candidate.strip():
                body_candidates.append(candidate)
                try:
                    parsed = json.loads(candidate)
                    if isinstance(parsed, (dict, list)):
                        details = parsed
                        break
                except (TypeError, ValueError):
                    pass
            elif isinstance(candidate, (dict, list)) and details is None:
                details = candidate
        if details is not None:
            break

    if details is None:
        for attr in ("details", "data"):
            candidate = getattr(exc, attr, None)
            if isinstance(candidate, (dict, list)):
                details = candidate
                break

    if response is not None:
        try:
            raw_body = getattr(response, "text", None)
            if callable(raw_body):
                raw_body = raw_body()
        except Exception:
            raw_body = None
    if not raw_body and body_candidates:
        raw_body = body_candidates[0]

    reason = getattr(exc, "status", None)
    message = getattr(exc, "message", None) or str(exc)
    if isinstance(details, dict):
        error_data = details.get("error") if isinstance(details.get("error"), dict) else details
        reason = reason or error_data.get("status") or error_data.get("reason")
        message = error_data.get("message") or message

    request = getattr(response, "request", None) if response is not None else None
    response_url = ""
    response_method = ""
    for candidate in (
        getattr(response, "url", None) if response is not None else None,
        getattr(request, "url", None) if request is not None else None,
    ):
        if candidate:
            try:
                from urllib.parse import urlsplit, urlunsplit
                parsed = urlsplit(str(candidate))
                response_url = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, "", ""))
                break
            except Exception:
                continue
    if request is not None:
        response_method = str(getattr(request, "method", "") or "").upper()

    headers = {}
    response_headers = getattr(response, "headers", {}) if response is not None else {}
    for key in ("content-type", "x-request-id", "x-goog-request-id", "date", "server"):
        try:
            value = response_headers.get(key)
        except Exception:
            value = None
        if value:
            headers[key] = _redact(value, api_key)

    diagnostic = details if details is not None else raw_body
    if isinstance(diagnostic, (dict, list)):
        diagnostic = json.dumps(diagnostic, ensure_ascii=False)
    qualified_type = type(exc).__module__ + "." + type(exc).__name__
    return {
        "status": status_code or 0,
        "reason": _redact(reason, api_key),
        "message": _redact(message, api_key),
        "response_body": _redact(diagnostic, api_key) if diagnostic is not None else "",
        "response_headers": headers,
        "response_url": response_url,
        "response_method": response_method,
        "exception_type": qualified_type,
        "exception_attributes": sorted(str(key) for key in exception_state.keys())[:40],
        "response_type": (
            type(response).__module__ + "." + type(response).__name__
            if response is not None else ""
        ),
        "interaction_status": str(getattr(exc, "interaction_status", "") or ""),
        "interaction_id": str(getattr(exc, "interaction_id", "") or "")[:48],
        "poll_count": int(getattr(exc, "poll_count", 0) or 0),
        "elapsed_seconds": float(getattr(exc, "elapsed_seconds", 0) or 0),
    }

def run_request(payload: dict[str, Any], client_factory=None) -> dict[str, Any]:
    installed = importlib.metadata.version("google-genai")
    if installed != REQUIRED_SDK_VERSION:
        raise RuntimeError(
            f"google-genai {REQUIRED_SDK_VERSION} is required; found {installed}."
        )

    api_key = os.environ.get("GEMINI_API_KEY", "")
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured.")

    request = build_request(payload)
    factory = client_factory or genai.Client
    client = factory(
        api_key=api_key,
        http_options={
            "api_version": "v1beta",
            # Disable SDK retries so Devora can distinguish exhausted quota
            # from transient 429s and apply its own bounded retry policy.
            "retry_options": {"attempts": 1},
        },
    )
    try:
        resume_interaction_id = str(payload.get("interaction_id") or "").strip()
        if resume_interaction_id:
            # A background interaction may outlive one polling window. Resume
            # polling the same Google interaction rather than creating a
            # duplicate continuation from the same previous_interaction_id.
            current = client.interactions.get(id=resume_interaction_id)
            response = current.model_dump(mode="json", by_alias=True, exclude_none=True) if hasattr(current, "model_dump") else current
        else:
            created = client.interactions.create(
                agent=request["agent"],
                environment=request["environment"],
                agent_config=request["agent_config"],
                **({"previous_interaction_id": request["previous_interaction_id"]} if request.get("previous_interaction_id") else {}),
                background=True,
                system_instruction=request["system_instruction"],
                input=request["input"],
                tools=request["tools"],
            )
            response = created.model_dump(mode="json", by_alias=True, exclude_none=True) if hasattr(created, "model_dump") else created
        if not isinstance(response, dict):
            raise RuntimeError("Interactions API returned an unexpected response shape.")
        started_at = time.monotonic()
        poll_timeout = max(30.0, float(
            payload.get("poll_timeout_seconds")
            or os.environ.get("ANTIGRAVITY_POLL_TIMEOUT_SECONDS")
            or 240
        ))
        deadline = started_at + poll_timeout
        poll_count = 0
        poll_delay = 1.0
        while response.get("status") in {"queued", "in_progress", "running"}:
            elapsed = time.monotonic() - started_at
            if time.monotonic() >= deadline:
                status = str(response.get("status") or "unknown")
                interaction_id = str(response.get("id") or "")
                error = TimeoutError(
                    "Antigravity background interaction timed out after "
                    f"{elapsed:.1f}s; last_status={status}; polls={poll_count}; "
                    f"interaction_id={interaction_id[:48]}."
                )
                error.interaction_status = status
                error.interaction_id = interaction_id[:48]
                error.poll_count = poll_count
                error.elapsed_seconds = round(elapsed, 1)
                raise error
            time.sleep(min(poll_delay, max(0.1, deadline - time.monotonic())))
            current = client.interactions.get(id=response["id"])
            poll_count += 1
            response = current.model_dump(mode="json", by_alias=True, exclude_none=True) if hasattr(current, "model_dump") else current
            if not isinstance(response, dict):
                raise RuntimeError("Interactions API polling returned an unexpected response shape.")
            poll_delay = min(5.0, poll_delay * 1.5)
        return {
            "ok": True,
            "interaction": response,
            "sdk_version": installed,
        }
    except APIError as exc:
        return {"ok": False, "error": _error_payload(exc, api_key)}
    except Exception as exc:
        return {"ok": False, "error": _error_payload(exc, api_key)}
    finally:
        close = getattr(client, "close", None)
        if callable(close):
            close()


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        result = run_request(payload)
    except Exception as exc:
        result = {
            "ok": False,
            "error": {
                "status": 0,
                "reason": "CLIENT_CONFIGURATION_ERROR",
                "message": _redact(exc, os.environ.get("GEMINI_API_KEY")),
            },
        }
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
