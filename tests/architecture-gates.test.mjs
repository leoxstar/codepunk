import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkCliLayerDag,
  checkCoreLayerDag,
  checkDuplicateFunctions,
} from "../scripts/checks/architecture.mjs";

async function withTempWorkspace(fn) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codepunk-arch-gate-"));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("checkCoreLayerDag rejects upward layer imports and internal cycles", async () => {
  await withTempWorkspace(async (root) => {
    const write = (rel, body) => {
      const full = path.join(root, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body, "utf8");
      return rel;
    };

    const files = [
      write(
        "packages/core/src/shared/a.ts",
        'import { b } from "../foundation/config/b.ts";\nexport const a = b;\n',
      ),
      write(
        "packages/core/src/foundation/config/b.ts",
        "export const b = 1;\n",
      ),
      write(
        "packages/core/src/state/x/index.ts",
        'import { y } from "../y/index.ts";\nexport const x = y;\n',
      ),
      write(
        "packages/core/src/state/y/index.ts",
        'import { x } from "../x/index.ts";\nexport const y = x;\n',
      ),
    ];

    const findings = [];
    await checkCoreLayerDag(root, files, (rule, rel, message) => {
      findings.push({ rule, rel, message });
    });

    assert.ok(
      findings.some(
        (f) =>
          f.rule === "core.layer" && f.rel === "packages/core/src/shared/a.ts",
      ),
      `expected core.layer finding, got: ${JSON.stringify(findings)}`,
    );
    assert.ok(
      findings.some(
        (f) => f.rule === "core.cycle" && f.message.includes("state/x"),
      ),
      `expected core.cycle finding, got: ${JSON.stringify(findings)}`,
    );
  });
});

test("checkDuplicateFunctions flags identical >=15-line function bodies across files", async () => {
  await withTempWorkspace(async (root) => {
    const body = [
      "export function duplicatedHelper(value: number): number {",
      "  let acc = value;",
      "  acc += 1;",
      "  acc += 2;",
      "  acc += 3;",
      "  acc += 4;",
      "  acc += 5;",
      "  acc += 6;",
      "  acc += 7;",
      "  acc += 8;",
      "  acc += 9;",
      "  acc += 10;",
      "  acc += 11;",
      "  acc += 12;",
      "  return acc;",
      "}",
    ].join("\n");

    const write = (rel, text) => {
      const full = path.join(root, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
      return rel;
    };

    const files = [
      write("packages/cli/src/a.ts", body),
      write(
        "packages/cli/src/b.ts",
        body.replace("duplicatedHelper", "otherCopy"),
      ),
    ];

    const findings = [];
    await checkDuplicateFunctions(root, files, (rule, rel, message) => {
      findings.push({ rule, rel, message });
    });

    assert.ok(
      findings.some(
        (f) => f.rule === "code.duplicate" && f.rel === "packages/cli/src/b.ts",
      ),
      `expected code.duplicate finding, got: ${JSON.stringify(findings)}`,
    );
  });
});

test("checkCliLayerDag rejects upward TUI layer imports and layer cycles", async () => {
  await withTempWorkspace(async (root) => {
    const write = (rel, body) => {
      const full = path.join(root, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body, "utf8");
      return rel;
    };

    const files = [
      write(
        "packages/cli/src/tui/components/a.ts",
        'import { b } from "../chrome/b.ts";\nexport const a = b;\n',
      ),
      write(
        "packages/cli/src/tui/chrome/b.ts",
        'import { a } from "../components/a.ts";\nexport const b = a;\n',
      ),
    ];

    const findings = [];
    await checkCliLayerDag(root, files, (rule, rel, message) => {
      findings.push({ rule, rel, message });
    });

    assert.ok(
      findings.some(
        (f) =>
          f.rule === "cli.layer" &&
          f.rel === "packages/cli/src/tui/components/a.ts",
      ),
      `expected cli.layer finding, got: ${JSON.stringify(findings)}`,
    );
    assert.ok(
      findings.some(
        (f) => f.rule === "cli.cycle" && f.message.includes("chrome"),
      ),
      `expected cli.cycle finding, got: ${JSON.stringify(findings)}`,
    );
  });
});
