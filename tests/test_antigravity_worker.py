import inspect
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "infra"))
import antigravity_worker as worker


def payload(thinking_level="medium"):
    return {
        "model": "gemini-3.8-flash",
        "thinking_level": thinking_level,
        "messages": [
            {"role": "system", "content": "Be a coding agent."},
            {"role": "user", "content": "Inspect the repository."},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": {
                        "name": "github_get_repository",
                        "arguments": "{\"repository_full_name\":\"octo/demo\"}",
                    },
                }],
            },
            {
                "role": "tool",
                "tool_call_id": "call_1",
                "content": "{\"default_branch\":\"main\"}",
            },
        ],
        "tools": [{
            "type": "function",
            "function": {
                "name": "github_get_repository",
                "description": "Read repository metadata.",
                "parameters": {
                    "type": "object",
                    "properties": {"repository_full_name": {"type": "string"}},
                    "required": ["repository_full_name"],
                },
            },
        }],
    }


class FakeResponse:
    def model_dump(self, **kwargs):
        return {
            "id": "interaction_test",
            "status": "requires_action",
            "steps": [{
                "type": "function_call",
                "id": "call_2",
                "name": "github_get_repository",
                "arguments": {"repository_full_name": "octo/demo"},
            }],
        }


class FakeInteractions:
    def __init__(self):
        self.kwargs = None

    def create(self, **kwargs):
        self.kwargs = kwargs
        return FakeResponse()


class FakeClient:
    def __init__(self, **kwargs):
        self.client_kwargs = kwargs
        self.interactions = FakeInteractions()
        self.closed = False

    def close(self):
        self.closed = True


class AntigravityWorkerTests(unittest.TestCase):
    def test_installed_sdk_client_and_interaction_method_signatures(self):
        from google import genai

        client = genai.Client(
            api_key="test-key",
            http_options={
                "api_version": "v1beta",
                "retry_options": {"attempts": 1},
            },
        )
        try:
            create_parameters = inspect.signature(
                client.interactions.create
            ).parameters
            get_parameters = inspect.signature(
                client.interactions.get
            ).parameters
            cancel_parameters = inspect.signature(
                client.interactions.cancel
            ).parameters
            # Runtime implementation accepts generated operation fields via **body;
            # overloads document agent/agent_config/generation_config; extra_body remains available.
            self.assertIn("body", create_parameters)
            self.assertEqual(
                create_parameters["body"].kind,
                inspect.Parameter.VAR_KEYWORD,
            )
            self.assertIn("extra_body", create_parameters)
            self.assertIn("id", get_parameters)
            self.assertIn("id", cancel_parameters)
            self.assertTrue(hasattr(client.interactions, "delete"))
        finally:
            client.close()

    def test_build_request_uses_documented_managed_agent_shape(self):
        request = worker.build_request(payload())
        self.assertEqual(request["agent"], "antigravity-preview-09-2026")
        self.assertEqual(request["environment"], "remote")
        self.assertEqual(request["agent_config"], {"type": "antigravity", "model": "gemini-3.8-flash"})
        self.assertNotIn("generation_config", request)
        self.assertNotIn("thinking_level", request)
        self.assertEqual(request["tools"][0]["type"], "function")
        self.assertEqual(request["tools"][0]["name"], "github_get_repository")

    def test_history_maps_calls_and_results_to_interaction_steps(self):
        request = worker.build_request(payload())
        self.assertEqual(request["system_instruction"], "Be a coding agent.")
        self.assertEqual(
            [step["type"] for step in request["input"]],
            ["user_input", "function_call", "function_result"],
        )
        self.assertEqual(request["input"][1]["arguments"], {
            "repository_full_name": "octo/demo"
        })
        self.assertEqual(request["input"][2]["call_id"], "call_1")
        self.assertEqual(request["input"][2]["result"], {"default_branch": "main"})

    def test_model_override_is_not_sent_to_managed_agent(self):
        request = worker.build_request({**payload(), "model": "gemini-3.5-flash-lite"})
        self.assertEqual(request["agent"], "antigravity-preview-09-2026")
        self.assertEqual(request["agent_config"]["model"], "gemini-3.5-flash-lite")

    def test_tool_result_resumes_previous_interaction_without_replaying_history(self):
        messages = [
            {"role": "system", "content": "Be a coding agent."},
            {"role": "user", "content": "Commit a file."},
            {
                "role": "assistant",
                "content": "",
                "_antigravityInteractionId": "interaction_123",
                "tool_calls": [{
                    "id": "call_123",
                    "type": "function",
                    "function": {
                        "name": "github_commit_files",
                        "arguments": '{"path":"test.txt"}',
                    },
                }],
            },
            {
                "role": "tool",
                "tool_call_id": "call_123",
                "content": '{"success":true,"commit_sha":"abc123"}',
            },
        ]
        request = worker.build_request({
            "model": "gemini-3.8-flash",
            "messages": messages,
            "tools": payload()["tools"],
        })
        self.assertEqual(request["previous_interaction_id"], "interaction_123")
        self.assertEqual([step["type"] for step in request["input"]], ["function_result"])
        self.assertEqual(request["input"][0]["call_id"], "call_123")
        self.assertEqual(request["input"][0]["name"], "github_commit_files")
    def test_structured_interactions_error_body_is_classified(self):
        class Response:
            status_code = 400

            def json(self):
                return {}

        class Error:
            response = Response()
            body = {
                "error": {
                    "status": "INVALID_ARGUMENT",
                    "message": "Unsupported generation setting.",
                }
            }

        result = worker._error_payload(Error(), "test-secret")
        self.assertEqual(result["status"], 400)
        self.assertEqual(result["reason"], "INVALID_ARGUMENT")
        self.assertEqual(result["message"], "Unsupported generation setting.")

    def test_error_diagnostics_extract_httpx_response_and_redact_secrets(self):
        class Response:
            status_code = 404
            headers = {
                "content-type": "application/json",
                "x-goog-request-id": "req-test-123",
                "authorization": "must-not-be-copied",
            }
            text = '{"error":{"status":"NOT_FOUND","message":"agent unavailable"}}'
            url = "https://generativelanguage.googleapis.com/v1beta1/interactions?key=secret"
            request = type("Request", (), {"method": "POST"})()

        class SDKError(Exception):
            def __init__(self):
                super().__init__("Error code: 404")
                self.response = Response()
                self.request = object()

        result = worker._error_payload(SDKError(), "test-secret")
        self.assertEqual(result["status"], 404)
        self.assertEqual(result["reason"], "NOT_FOUND")
        self.assertEqual(result["message"], "agent unavailable")
        self.assertIn('"status": "NOT_FOUND"', result["response_body"])
        self.assertEqual(result["response_headers"]["x-goog-request-id"], "req-test-123")
        self.assertNotIn("authorization", result["response_headers"])
        self.assertIn("response", result["exception_attributes"])
        self.assertTrue(result["response_type"].endswith(".Response"))
        self.assertEqual(result["response_method"], "POST")
        self.assertEqual(result["response_url"], "https://generativelanguage.googleapis.com/v1beta1/interactions")

    def test_background_interaction_is_polled_until_completed(self):
        class PollResponse:
            def __init__(self, status):
                self.status = status

            def model_dump(self, **kwargs):
                return {"id": "interaction_poll", "status": self.status, "steps": []}

        class PollInteractions:
            def __init__(self):
                self.polls = 0

            def create(self, **kwargs):
                return PollResponse("queued")

            def get(self, id):
                self.polls += 1
                return PollResponse("completed")

        fake = FakeClient()
        fake.interactions = PollInteractions()

        def factory(**kwargs):
            return fake

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False), \
             patch.object(worker.time, "sleep", return_value=None):
            result = worker.run_request(payload(), client_factory=factory)

        self.assertTrue(result["ok"])
        self.assertEqual(result["interaction"]["status"], "completed")
        self.assertEqual(fake.interactions.polls, 1)
        self.assertTrue(fake.closed)

    def test_resume_polling_fetches_existing_interaction_without_creating_duplicate(self):
        class ExistingInteraction:
            def model_dump(self, **kwargs):
                return {
                    "id": "interaction_resume",
                    "status": "completed",
                    "output_text": "Finished",
                    "steps": [],
                }

        class ResumeInteractions:
            def __init__(self):
                self.get_ids = []
                self.create_calls = 0

            def get(self, id):
                self.get_ids.append(id)
                return ExistingInteraction()

            def create(self, **kwargs):
                self.create_calls += 1
                raise AssertionError("Resume must not create a duplicate interaction")

        fake = FakeClient()
        fake.interactions = ResumeInteractions()
        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False):
            result = worker.run_request(
                {**payload(), "interaction_id": "interaction_resume"},
                client_factory=lambda **kwargs: fake,
            )

        self.assertTrue(result["ok"])
        self.assertEqual(result["interaction"]["status"], "completed")
        self.assertEqual(fake.interactions.get_ids, ["interaction_resume"])
        self.assertEqual(fake.interactions.create_calls, 0)

    def test_error_payload_preserves_full_interaction_id_for_resume(self):
        class TimeoutErrorWithInteraction(TimeoutError):
            interaction_status = "in_progress"
            interaction_id = "v1_" + "x" * 90
            poll_count = 49
            elapsed_seconds = 240.2

        result = worker._error_payload(TimeoutErrorWithInteraction("poll timeout"), "test-key")
        self.assertEqual(result["interaction_id"], "v1_" + "x" * 90)

    def test_poll_timeout_is_configurable_and_reports_last_state(self):
        source = Path(worker.__file__).read_text(encoding="utf-8")
        self.assertIn('os.environ.get("ANTIGRAVITY_POLL_TIMEOUT_SECONDS")', source)
        self.assertIn('or 240', source)
        self.assertIn('error.interaction_status = status', source)
        self.assertIn('error.poll_count = poll_count', source)
        self.assertIn('error.elapsed_seconds = round(elapsed, 1)', source)

    def test_sdk_client_and_interaction_request_configuration(self):
        fake = FakeClient()

        def factory(**kwargs):
            fake.client_kwargs = kwargs
            return fake

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False):
            result = worker.run_request(payload(), client_factory=factory)

        self.assertTrue(result["ok"])
        self.assertEqual(fake.client_kwargs["api_key"], "test-key")
        self.assertEqual(fake.client_kwargs["http_options"]["api_version"], "v1beta")
        self.assertEqual(fake.client_kwargs["http_options"]["retry_options"], {"attempts": 1})
        self.assertEqual(fake.interactions.kwargs["agent"], "antigravity-preview-09-2026")
        self.assertEqual(fake.interactions.kwargs["environment"], "remote")
        self.assertEqual(fake.interactions.kwargs["agent_config"], {"type": "antigravity", "model": "gemini-3.8-flash"})
        self.assertTrue(fake.interactions.kwargs["background"])
        self.assertNotIn("generation_config", fake.interactions.kwargs)
        self.assertNotIn("thinking_level", fake.interactions.kwargs)
        self.assertTrue(fake.closed)


if __name__ == "__main__":
    unittest.main()
