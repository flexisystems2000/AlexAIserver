"""One-shot Google Antigravity Interactions API worker for Devora's Node host."""
from __future__ import annotations

import importlib.metadata
import json
import os
import re
import sys
from typing import Any

from google import genai
from google.genai import types
from google.genai.errors import APIError

AGENT = "antigravity-preview-09-2026"
ALLOWED_THINKING_LEVELS = {"low", "medium", "high"}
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
    thinking_level = str(payload.get("thinking_level") or "medium").lower()
    if thinking_level not in ALLOWED_THINKING_LEVELS:
        raise ValueError(
            "ANTIGRAVITY_THINKING_LEVEL must be one of: low, medium, high."
        )

    system_parts: list[str] = []
    steps: list[dict[str, Any]] = []
    call_names: dict[str, str] = {}

    for message in payload.get("messages") or []:
        role = message.get("role")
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

    request: dict[str, Any] = {
        "agent": AGENT,
        "environment": "remote",
        "system_instruction": "\n\n".join(system_parts),
        "input": steps,
        "tools": function_tools,
    }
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
    response = getattr(exc, "response", None)
    status_code = getattr(response, "status_code", None)
    if status_code is None:
        candidate = getattr(exc, "code", None)
        status_code = candidate if isinstance(candidate, int) else None

    details = getattr(exc, "details", None)
    if not isinstance(details, (dict, list)):
        body = getattr(exc, "body", None)
        if isinstance(body, str):
            try:
                body = json.loads(body)
            except (TypeError, ValueError):
                body = None
        details = body if isinstance(body, (dict, list)) else None
    if not isinstance(details, (dict, list)):
        data = getattr(exc, "data", None)
        details = data if isinstance(data, (dict, list)) else None

    raw_body = None
    if response is not None:
        try:
            raw_body = getattr(response, "text", None)
            if callable(raw_body):
                raw_body = raw_body()
        except Exception:
            raw_body = None
        if details is None:
            try:
                details = response.json()
            except Exception:
                details = None

    if details is None:
        for attr in ("body", "data", "content"):
            candidate = getattr(exc, attr, None)
            if isinstance(candidate, bytes):
                candidate = candidate.decode("utf-8", errors="replace")
            if isinstance(candidate, str) and candidate.strip():
                raw_body = raw_body or candidate
                try:
                    details = json.loads(candidate)
                except (TypeError, ValueError):
                    pass
                break

    reason = getattr(exc, "status", None)
    message = getattr(exc, "message", None) or str(exc)
    if isinstance(details, dict):
        error_data = details.get("error") if isinstance(details.get("error"), dict) else details
        reason = reason or error_data.get("status") or error_data.get("reason")
        message = error_data.get("message") or message

    headers = {}
    if response is not None:
        response_headers = getattr(response, "headers", {}) or {}
        for key in ("content-type", "x-request-id", "x-goog-request-id", "date"):
            try:
                value = response_headers.get(key)
            except Exception:
                value = None
            if value:
                headers[key] = _redact(value, api_key)

    diagnostic = details if details is not None else raw_body
    return {
        "status": int(status_code) if status_code is not None else 0,
        "reason": _redact(reason, api_key),
        "message": _redact(message, api_key),
        "response_body": _redact(json.dumps(diagnostic, ensure_ascii=False) if isinstance(diagnostic, (dict, list)) else diagnostic, api_key) if diagnostic is not None else "",
        "response_headers": headers,
        "exception_type": type(exc).__name__,
    }


def run_request(payload: dict[str, Any], client_factory=None) -> dict[str, Any]:
    thinking_level = str(payload.get("thinking_level") or "medium").lower()
    if thinking_level not in ALLOWED_THINKING_LEVELS:
        raise ValueError(
            "ANTIGRAVITY_THINKING_LEVEL must be one of: low, medium, high."
        )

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
            "api_version": "v1beta1",
            # Disable SDK retries so Devora can distinguish exhausted quota
            # from transient 429s and apply its own bounded retry policy.
            "retry_options": {"attempts": 1},
        },
    )
    try:
        response = client.interactions.create(
            agent=request["agent"],
            environment=request["environment"],
            system_instruction=request["system_instruction"],
            input=request["input"],
            tools=request["tools"],
        )
        if hasattr(response, "model_dump"):
            response = response.model_dump(mode="json", by_alias=True, exclude_none=True)
        if not isinstance(response, dict):
            raise RuntimeError("Interactions API returned an unexpected response shape.")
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
