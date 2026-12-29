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

    def test_build_request_uses_exact_hosted_agent_and_documented_generation_config(self):
        request = worker.build_request(payload())
        self.assertEqual(request["agent"], "antigravity-preview-09-2026")
        self.assertEqual(request["agent_config"], {
            "type": "antigravity",
            "model": "gemini-3.8-flash",
        })
        self.assertEqual(request["generation_config"], {"thinking_level": "medium"})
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

    def test_lite_fallback_uses_the_same_hosted_agent(self):
        request = worker.build_request({
            **payload(),
            "model": "gemini-3.5-flash-lite",
        })
        self.assertEqual(request["agent"], "antigravity-preview-09-2026")
        self.assertEqual(request["agent_config"], {
            "type": "antigravity",
            "model": "gemini-3.5-flash-lite",
        })

    def test_invalid_thinking_levels_fail_before_client_creation(self):
        for level in ("minimal", "xhigh"):
            with self.subTest(level=level):
                with self.assertRaises(ValueError):
                    worker.run_request(payload(level), client_factory=lambda **_: self.fail("network client created"))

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
        self.assertEqual(fake.interactions.kwargs["agent_config"], {
            "type": "antigravity",
            "model": "gemini-3.8-flash",
        })
        self.assertNotIn("generation_config", fake.interactions.kwargs)
        self.assertEqual(
            fake.interactions.kwargs["extra_body"],
            {"generation_config": {"thinking_level": "medium"}},
        )
        self.assertTrue(fake.closed)


if __name__ == "__main__":
    unittest.main()
