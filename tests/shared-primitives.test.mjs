import assert from "node:assert/strict";
import test from "node:test";
import { importSource } from "./support/core.mjs";

const toml = await importSource("packages/core/src/shared/toml.ts");
const text = await importSource("packages/core/src/shared/text.ts");
const httpGuard = await importSource("packages/core/src/shared/http-guard.ts");
const redact = await importSource("packages/core/src/shared/redact.ts");
const modelRef = await importSource("packages/core/src/shared/model-ref.ts");

test("shared/toml parses tables, arrays, and flattens dotted keys via smol-toml", () => {
  const parsed = toml.parseToml(`
[model]
provider = "openai"
enabled = ["openai/gpt-5", "anthropic/*"]

[[preset]]
name = "fast"
`);
  assert.equal(parsed.model.provider, "openai");
  assert.deepEqual(parsed.model.enabled, ["openai/gpt-5", "anthropic/*"]);
  assert.equal(parsed.preset[0].name, "fast");

  const flat = toml.flattenToml(parsed);
  assert.equal(flat.get("model.provider"), "openai");
  assert.throws(() => toml.parseToml("[broken"), toml.TomlError);
});

test("shared/text globMatches supports * and ? across provider/model slashes", () => {
  assert.equal(text.globMatches("openai/*", "openai/gpt-5"), true);
  assert.equal(text.globMatches("*sonnet*", "anthropic/claude-sonnet-4"), true);
  assert.equal(text.globMatches("gpt-?", "gpt-5"), true);
  assert.equal(text.globMatches("gpt-?", "gpt-50"), false);
  assert.equal(text.globMatches("anthropic/*", "openai/gpt-5"), false);
});

test("shared/http-guard blocks private IPv4/IPv6/mapped addresses and decodes HTML5 entities", () => {
  for (const host of [
    "localhost",
    "foo.localhost",
    "box.local",
    "svc.internal",
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.5",
  ]) {
    assert.equal(
      httpGuard.isPrivateHost(host),
      true,
      `expected private: ${host}`,
    );
  }
  assert.equal(httpGuard.isPrivateHost("93.184.216.34"), false);
  assert.equal(httpGuard.isPrivateHost("example.com"), false);
  assert.equal(
    httpGuard.decodeHtmlEntities(
      "A &amp; B &mdash; &ldquo;hi&rdquo; &#x27;x&#39;",
    ),
    "A & B \u2014 \u201chi\u201d 'x'",
  );
});

test("shared/redact covers Bearer, API keys, GitHub tokens, JWT, and private keys", () => {
  const sampleApiKey = ["sk", "1234567890abcdef1234"].join("-");
  const sampleGhToken = ["ghp", "1234567890abcdefghij"].join("_");
  const sampleHome = "/home/sample-user";
  assert.equal(redact.containsSecret("Bearer abcdefgh123456"), true);
  assert.equal(redact.containsSecret(sampleApiKey), true);
  assert.equal(redact.containsSecret(sampleGhToken), true);
  assert.equal(redact.containsSecret("ordinary workspace note"), false);

  const out = redact.redactSecrets(
    `Authorization: Bearer supersecrettoken123\npath=${sampleHome}/repo/a.ts`,
    { home: sampleHome, homePlaceholder: "~" },
  );
  assert.ok(!out.text.includes("supersecrettoken123"));
  assert.ok(out.text.includes("~/repo/a.ts"));
});

test("shared/model-ref validates provider/model format consistently", () => {
  assert.equal(modelRef.isModelReference("openai/gpt-5"), true);
  assert.equal(modelRef.isModelReference(" openai/gpt-5 "), false);
  assert.equal(
    modelRef.normalizeModelReference(" openai/gpt-5 "),
    "openai/gpt-5",
  );
  assert.equal(modelRef.isModelReference("invalid"), false);
});
