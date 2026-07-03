import json
import os
import tempfile
import unittest

from zara_code import providers as P


def write(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)


class TestRegistry(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "providers.json")

    def tearDown(self):
        self.dir.cleanup()

    def test_missing_file_gives_empty_registry(self):
        reg = P.load_registry(self.path)
        self.assertEqual(reg, {"providers": {}, "default_model": ""})

    def test_corrupt_file_gives_empty_registry(self):
        with open(self.path, "w") as f:
            f.write("{not json")
        self.assertEqual(P.load_registry(self.path)["providers"], {})

    def test_load_roundtrip(self):
        write(self.path, {"default_model": "anthropic:claude-opus-4-8",
                          "providers": {"anthropic": {"type": "anthropic",
                                                      "key": "sk-x",
                                                      "models": ["claude-opus-4-8"]}}})
        reg = P.load_registry(self.path)
        self.assertEqual(reg["default_model"], "anthropic:claude-opus-4-8")
        self.assertIn("anthropic", reg["providers"])

    def test_save_provider_merges_and_chmods(self):
        write(self.path, {"providers": {"a": {"type": "anthropic", "key": "k1"}}})
        P.save_provider("b", {"type": "openai", "base_url": "https://x/v1",
                              "key": "k2", "models": ["m"]}, path=self.path)
        reg = P.load_registry(self.path)
        self.assertEqual(set(reg["providers"]), {"a", "b"})
        self.assertEqual(oct(os.stat(self.path).st_mode & 0o777), oct(0o600))

    def test_save_provider_redacts_key_in_return(self):
        out = P.save_provider("a", {"type": "anthropic", "key": "sk-secret",
                                    "models": ["m"]}, path=self.path)
        self.assertNotIn("sk-secret", json.dumps(out))
        self.assertTrue(out["providers"]["a"]["has_key"])

    def test_resolve_key_inline_env_and_missing(self):
        self.assertEqual(P.resolve_key("a", {"key": "sk-inline"}), "sk-inline")
        os.environ["ZC_TEST_KEY"] = "sk-env"
        try:
            self.assertEqual(P.resolve_key("a", {"key_env": "ZC_TEST_KEY"}), "sk-env")
        finally:
            del os.environ["ZC_TEST_KEY"]
        with self.assertRaises(P.ProviderError):
            P.resolve_key("anthropic", {"key_env": "ZC_NOPE"})

    def test_split_model_id(self):
        reg = {"providers": {"anthropic": {"type": "anthropic"},
                             "groq": {"type": "openai"}}, "default_model": ""}
        self.assertEqual(P.split_model_id("anthropic:claude-opus-4-8", reg),
                         ("anthropic", "claude-opus-4-8"))
        self.assertEqual(P.split_model_id("groq:llama-3.3-70b", reg),
                         ("groq", "llama-3.3-70b"))
        self.assertEqual(P.split_model_id("ollama:qwen2.5-coder:latest", reg),
                         (None, "qwen2.5-coder:latest"))
        # bare Ollama tags contain ':' — must NOT be treated as a provider prefix
        self.assertEqual(P.split_model_id("qwen2.5-coder:latest", reg),
                         (None, "qwen2.5-coder:latest"))


if __name__ == "__main__":
    unittest.main()
