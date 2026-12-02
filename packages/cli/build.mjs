import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const CLI_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CLI_DIR, "..", "..");
const PROTOCOL_SRC_DIR = path.join(REPO_ROOT, "packages", "protocol", "src");
const CORE_SRC_DIR = path.join(REPO_ROOT, "packages", "core", "src");
const CLI_SRC_DIR = path.join(CLI_DIR, "src");
const require = createRequire(import.meta.url);

// Pi transitive packages that must remain external alongside direct runtime
// dependencies so CJS/ESM module singletons and native assets stay intact (D73).
const EXTRA_EXTERNALS = [
  "node-pty",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-codemode",
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function resolveGitCommit() {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha.length > 0 ? sha : "dev";
  } catch {
    return "dev";
  }
}

function resolveDependencyVersion(packageName) {
  const segments = packageName.split("/");
  for (const base of [CLI_DIR, REPO_ROOT]) {
    const candidate = path.join(
      base,
      "node_modules",
      ...segments,
      "package.json",
    );
    try {
      const pkg = readJson(candidate);
      if (typeof pkg.version === "string" && pkg.version.length > 0) {
        return pkg.version;
      }
    } catch {
      // Try next candidate.
    }
  }
  const pkgPath = require.resolve(`${packageName}/package.json`);
  const pkg = readJson(pkgPath);
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error(`unable to determine ${packageName} version`);
  }
  return pkg.version;
}

function deriveExternals(cliPkg) {
  const names = new Set([
    ...Object.keys(cliPkg.dependencies ?? {}),
    ...EXTRA_EXTERNALS,
  ]);
  const externals = [];
  for (const name of [...names].sort()) {
    externals.push(name);
    if (name !== "node-pty") {
      externals.push(`${name}/*`);
    }
  }
  return externals;
}

function parseBarrelExportMap(srcDir) {
  const indexSource = readFileSync(path.join(srcDir, "index.ts"), "utf8");
  const exportMap = new Map();
  const reExportPattern =
    /export\s+(type\s+)?\{([^}]+)\}\s+from\s+["'](\.[^"']+)["'];/gu;
  for (const match of indexSource.matchAll(reExportPattern)) {
    const isBlockType = match[1] !== undefined;
    const specifiers = match[2];
    const modulePath = path.resolve(srcDir, match[3]);
    if (isBlockType) {
      continue;
    }
    for (const raw of specifiers.split(",")) {
      const cleaned = raw.trim();
      if (cleaned.length === 0 || cleaned.startsWith("type ")) {
        continue;
      }
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(
        cleaned,
      );
      const original = asMatch ? asMatch[1] : cleaned;
      const exported = asMatch ? asMatch[2] : cleaned;
      exportMap.set(exported, { modulePath, original });
    }
  }
  return exportMap;
}

/**
 * Expands `import { ... } from "codepunk-core"` and `"codepunk-protocol"` in
 * CLI/core sources directly to their defining `packages/{core,protocol}/src/*`
 * submodules during bundling so esbuild's ESM splitter isolates lightweight
 * commands (e.g. `config`, `sessions`, `trust`, `memory`) from heavy runtime
 * dependencies like `@earendil-works/pi-coding-agent` and `typebox`. Source
 * code still imports only from the public package root exports.
 */
function expandCoreBarrelPlugin() {
  const barrels = new Map([
    ["codepunk-core", parseBarrelExportMap(CORE_SRC_DIR)],
    ["codepunk-protocol", parseBarrelExportMap(PROTOCOL_SRC_DIR)],
  ]);
  const importPattern =
    /^([ \t]*)import\s+\{([^}]+)\}\s+from\s+["'](codepunk-(?:core|protocol))["'];/gmu;
  return {
    name: "expand-internal-barrels",
    setup(build) {
      build.onLoad({ filter: /\.ts$/ }, (args) => {
        if (
          !args.path.startsWith(CLI_SRC_DIR + path.sep) &&
          !args.path.startsWith(CORE_SRC_DIR + path.sep)
        ) {
          return null;
        }
        const contents = readFileSync(args.path, "utf8");
        if (
          !contents.includes('"codepunk-core"') &&
          !contents.includes('"codepunk-protocol"')
        ) {
          return null;
        }
        let changed = false;
        const rewritten = contents.replace(
          importPattern,
          (fullMatch, indent, specifiers, pkgName) => {
            const exportMap = barrels.get(pkgName);
            const grouped = new Map();
            const unmapped = [];
            for (const raw of specifiers.split(",")) {
              const cleaned = raw.trim();
              if (cleaned.length === 0 || cleaned.startsWith("type ")) {
                continue;
              }
              const asMatch =
                /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/u.exec(cleaned);
              const imported = asMatch ? asMatch[1] : cleaned;
              const local = asMatch ? asMatch[2] : cleaned;
              const target = exportMap.get(imported);
              if (target === undefined) {
                unmapped.push(cleaned);
                continue;
              }
              if (!grouped.has(target.modulePath)) {
                grouped.set(target.modulePath, []);
              }
              grouped
                .get(target.modulePath)
                .push(
                  target.original === local
                    ? local
                    : `${target.original} as ${local}`,
                );
            }
            if (unmapped.length > 0) {
              return fullMatch;
            }
            changed = true;
            const lines = [];
            for (const [modulePath, items] of grouped) {
              lines.push(
                `${indent}import { ${items.join(", ")} } from ${JSON.stringify(modulePath)};`,
              );
            }
            return lines.join("\n");
          },
        );
        if (!changed) {
          return null;
        }
        return { contents: rewritten, loader: "ts" };
      });
    },
  };
}

function cleanStaleBundleOutputs(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "chunks") {
        rmSync(fullPath, { recursive: true, force: true });
      } else {
        cleanStaleBundleOutputs(fullPath);
      }
      continue;
    }
    if (entry.name.endsWith(".js") || entry.name.endsWith(".map")) {
      rmSync(fullPath, { force: true });
    }
  }
}

async function main() {
  const cliPkg = readJson(path.join(CLI_DIR, "package.json"));
  const srtVersion = resolveDependencyVersion("@anthropic-ai/sandbox-runtime");
  const piVersion = resolveDependencyVersion("@earendil-works/pi-coding-agent");
  const buildCommit = resolveGitCommit();
  const sourcemap = process.env["CODEPUNK_SOURCEMAP"] === "1";
  const define = {
    __CODEPUNK_VERSION__: JSON.stringify(cliPkg.version),
    __SRT_VERSION__: JSON.stringify(srtVersion),
    __PI_VERSION__: JSON.stringify(piVersion),
    __BUILD_COMMIT__: JSON.stringify(buildCommit),
  };

  cleanStaleBundleOutputs(path.join(CLI_DIR, "dist"));

  function externalizeRelativeImportPlugin(filter, targetPath) {
    return {
      name: `externalize-${targetPath}`,
      setup(build) {
        build.onResolve({ filter }, () => ({
          path: targetPath,
          external: true,
        }));
      },
    };
  }

  await esbuild.build({
    entryPoints: {
      index: path.join(CLI_DIR, "src", "index.ts"),
      "cli-main": path.join(CLI_DIR, "src", "cli-main.ts"),
      "acp-runtime": path.join(CLI_DIR, "src", "commands", "acp-runtime.ts"),
    },
    bundle: true,
    splitting: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap,
    allowOverwrite: true,
    outdir: path.join(CLI_DIR, "dist"),
    chunkNames: "chunks/[name]-[hash]",
    banner: {
      js: "import { createRequire as __nodeCreateRequire } from 'node:module'; const require = __nodeCreateRequire(import.meta.url);",
    },
    external: deriveExternals(cliPkg),
    plugins: [
      externalizeRelativeImportPlugin(/^\.\/acp-entry\.ts$/, "./acp-entry.js"),
      expandCoreBarrelPlugin(),
    ],
    define,
  });

  // Bundle the lightweight ACP server + fast session/model handshake into a
  // single self-contained file so `codepunk acp` avoids multi-chunk NTFS
  // waterfalls on Windows while keeping `acp-runtime.js` lazily loaded.
  await esbuild.build({
    entryPoints: [path.join(CLI_DIR, "src", "acp-entry.ts")],
    bundle: true,
    splitting: false,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap,
    allowOverwrite: true,
    outfile: path.join(CLI_DIR, "dist", "acp-entry.js"),
    banner: {
      js: "import { createRequire as __nodeCreateRequire } from 'node:module'; const require = __nodeCreateRequire(import.meta.url);",
    },
    external: deriveExternals(cliPkg),
    plugins: [
      externalizeRelativeImportPlugin(
        /^\.\/acp-runtime\.ts$/,
        "./acp-runtime.js",
      ),
      expandCoreBarrelPlugin(),
    ],
    define,
  });

  await esbuild.build({
    entryPoints: [
      path.join(REPO_ROOT, "packages", "core", "src", "plugin-host.ts"),
    ],
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap,
    outfile: path.join(CLI_DIR, "dist", "host-child.js"),
    plugins: [expandCoreBarrelPlugin()],
    define,
  });
}

await main();
