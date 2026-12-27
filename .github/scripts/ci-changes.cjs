// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|cursor|vscode|devcontainer|macroscope|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
];

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

// W9 gateway and bots are zero-dependency Node code outside the pnpm workspace.
// They have their own fast-lane workflow (.github/workflows/w9-fast-ci.yml), so a
// change there must not pull in the workspace's full rebuild.
const W9_SCOPE = "w9";
const W9 = [/^apps\/w9-gateway\//, /^bots\//];

// Includes cross-package reads absent from package.json dependencies.
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web", "t3"]],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@t3tools/scripts"]],
  [/^native\/browser-secret\//, ["@t3tools/desktop"]],
  [/^native\/kde-snap-shot\//, ["@t3tools/desktop"]],
  [/^native\/libghostty-vt\//, ["@t3tools/web", "@t3tools/mobile-nitro"]],
  // apps/server/src/cloud/ConnectReachability.test.ts checks the guide's headings.
  [/^docs\/user\/t3-connect-troubleshooting\.md$/, ["t3"]],
  // apps/mobile-nitro imports/bundles/symlinks shared catalogs, assets, browser streams, and native sources from apps/mobile.
  [/^apps\/mobile\/gt\.config\.json$/, ["@t3tools/mobile-nitro"]],
  [/^apps\/mobile\/src\/i18n\/translations\//, ["@t3tools/mobile-nitro"]],
  [/^apps\/mobile\/assets\//, ["@t3tools/mobile-nitro"]],
  [
    /^apps\/mobile\/src\/features\/(browser\/preview-stream|devices\/device-stream)\.browser\.ts$/,
    ["@t3tools/mobile-nitro"],
  ],
  [/^apps\/mobile\/modules\/(t3-highlights|t3-terminal)\//, ["@t3tools/mobile-nitro"]],
  [
    /^apps\/mobile\/modules\/t3-preview-tunnel\/ios\/T3SocksListener\.swift$/,
    ["@t3tools/mobile-nitro"],
  ],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text.
  "@t3tools/evals": ["t3"],
  "@t3tools/provider-pi": ["@t3tools/client-runtime"],
  "@t3tools/scripts": [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/web",
    "t3",
    "@t3tools/provider-cursor",
  ],
};
// The server bundles the web build without importing it.
const BUILD_ONLY_DEPS = { t3: ["@t3tools/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//s;

// Startup, migration, settlement, and sidebar paths that decide whether an upgraded user's
// threads show after launch. Build runs scripts/smoke-desktop-app.ts for them, so they do not
// first fail in the release launch check.
const DESKTOP_LAUNCH = [
  /^apps\/desktop\/src\/((main|boot|compileCache|serverCompileCache)\.ts$|(app|backend|window)\/)/,
  /^apps\/desktop\/src\/electron\/(ElectronApp|ElectronProtocol|ElectronWindow)\.ts$/,
  /^apps\/web\/src\/((main|AppRoot|appInit)\.tsx|(bootstrap|router)\.ts)$/,
  /^apps\/web\/src\/.*sidebar/is,
  /^apps\/server\/src\/(bin|binMain|server|serverRuntimeStartup)\.ts$/,
  /^apps\/server\/src\/persistence\/Migrations/,
  /^apps\/server\/src\/orchestration-v2\/((ThreadSettlementService|ProjectionStore)\.ts$|legacy\/)/,
  /^packages\/contracts\/src\/settings\.ts$/,
  /^scripts\/(smoke-desktop-app\.ts|fixtures\/desktop-launch\/)/,
];

const OWN_TEST_JOB = new Set(["t3", "@t3tools/web", "@t3tools/monorepo"]);

function readWorkspace() {
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages && line.match(/^\s+-\s+["']?([^"'\s]+)/);
    if (entry) patterns.push(entry[1]);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

// [] means inert; null means unknown and requires every job.
function ownersOf(file, roots) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // Checked before package.json: a manifest inside these directories stays in the
  // W9 fast lane, which owns their dependencies and tests.
  if (W9.some((pattern) => pattern.test(file))) return [W9_SCOPE, ...extra];
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  let end = file.lastIndexOf("/");
  while (end > 0) {
    const owner = roots.get(file.slice(0, end));
    if (owner) return [owner.name, ...extra];
    end = file.lastIndexOf("/", end - 1);
  }
  return extra.length > 0 ? extra : null;
}

function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  const roots = new Map(packages.map((pkg) => [pkg.dir, pkg]));
  let affected = new Set();
  let everything = full || files === null;
  let rust = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    const owners = ownersOf(file, roots);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) affected.add(owner);
    }
  }

  // Release smoke reads scripts/ itself, not what the scripts tests read.
  let scriptsChanged = everything;
  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    scriptsChanged = affected.has("@t3tools/scripts");
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const has = (name) => affected.has(name);
  const desktopLaunch =
    everything ||
    files.some(
      (file) => !/\.test\.tsx?$/.test(file) && DESKTOP_LAUNCH.some((pattern) => pattern.test(file)),
    );

  return {
    affected: [...affected].sort(),
    outputs: {
      build: has("@t3tools/desktop") || has("t3") || has("@t3tools/web") || desktopLaunch,
      desktop_launch: desktopLaunch,
      test: tested.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_web: has("@t3tools/web"),
      test_server: has("t3"),
      rust: everything || rust,
      release_smoke: scriptsChanged,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
      // W9 gateway/bots scope: tested by w9-fast-ci.yml, not by the workspace jobs.
      w9: everything || has(W9_SCOPE),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  // NUL-separated (`git diff -z`): newline-separated output quotes unusual paths.
  const files =
    pathsIndex === -1
      ? null
      : fs
          .readFileSync(args[pathsIndex + 1], "utf8")
          .split("\0")
          .filter(Boolean);
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { readWorkspace, decide };

// `node .github/scripts/ci-changes.cjs --self-test` runs the regression tests for
// the W9 scope. The W9 fast-lane workflow (.github/workflows/w9-fast-ci.yml) runs
// them on every W9 change; the workspace CI keeps running its own script tests.
function selfTest() {
  const assert = require("node:assert/strict");
  const { test } = require("node:test");
  const packages = readWorkspace();
  const run = (files, full = false) => {
    const logged = [];
    const original = console.error;
    console.error = (line) => logged.push(String(line));
    try {
      return { ...decide(files, packages, full), logged };
    } finally {
      console.error = original;
    }
  };
  const w9Only = {
    affected: ["w9"],
    outputs: {
      build: false,
      desktop_launch: false,
      test: false,
      test_packages: "",
      test_web: false,
      test_server: false,
      rust: false,
      release_smoke: false,
      mobile_native: false,
      w9: true,
    },
  };

  test("W9 gateway and bots files are an independent W9 scope, not a full rebuild", () => {
    for (const file of [
      "apps/w9-gateway/server.mjs",
      "apps/w9-gateway/v3/db.mjs",
      "apps/w9-gateway/v3/db.test.mjs",
      "apps/w9-gateway/v3-prod-smoke.test.mjs",
      "bots/chief-of-staff/AGENTS.md",
      "bots/chief-of-staff/scripts/ops-check.sh",
    ]) {
      const { affected, outputs, logged } = run([file]);
      assert.deepEqual(affected, w9Only.affected, file);
      assert.deepEqual(outputs, w9Only.outputs, file);
      assert.deepEqual(logged, [], `${file} must not log "Runs everything"`);
    }
  });

  test("W9 changes combine with workspace changes without widening to every package", () => {
    const web = run(["apps/w9-gateway/server.mjs", "apps/web/src/App.tsx"]);
    assert.deepEqual(web.affected, ["@t3tools/scripts", "@t3tools/web", "w9"]);
    assert.equal(web.outputs.build, true);
    assert.equal(web.outputs.test, true);
    assert.equal(web.outputs.test_web, true);
    assert.equal(web.outputs.test_server, false);
    assert.equal(web.outputs.rust, false);
    assert.equal(web.outputs.release_smoke, false);
    assert.equal(web.outputs.w9, true);
    assert.deepEqual(web.logged, []);
  });

  test("workspace, root config, and unknown paths keep their existing decisions", () => {
    const web = run(["apps/web/src/components/captains/v3Client.test.mjs"]);
    assert.deepEqual(web.affected, ["@t3tools/scripts", "@t3tools/web"]);
    assert.equal(web.outputs.test_web, true);
    assert.equal(web.outputs.w9, false);

    const server = run(["apps/server/src/server.ts"]);
    assert.deepEqual(server.affected, ["@t3tools/evals", "@t3tools/scripts", "t3"]);
    assert.equal(server.outputs.test_server, true);
    assert.equal(server.outputs.test_web, false);
    assert.equal(server.outputs.w9, false);

    const docs = run(["docs/readme.md"]);
    assert.deepEqual(docs.affected, []);
    assert.equal(docs.outputs.test, false);
    assert.equal(docs.outputs.w9, false);
    assert.deepEqual(docs.logged, []);

    for (const file of [
      "package.json",
      "pnpm-workspace.yaml",
      "random/unknown.txt",
      "packages/shared/src/HostProcess.ts",
    ]) {
      const full = run([file]);
      assert.equal(full.affected.length, packages.length, file);
      assert.equal(full.outputs.test_packages, "", file);
      assert.equal(full.outputs.test_web, true, file);
      assert.equal(full.outputs.test_server, true, file);
      assert.equal(full.outputs.rust, true, file);
      assert.equal(full.outputs.release_smoke, true, file);
      assert.equal(full.outputs.w9, true, file);
      assert.ok(
        full.logged.some((line) => line.startsWith("Runs everything:")),
        `${file} must log "Runs everything"`,
      );
    }
  });

  test("W9 files still run every job when mixed with a root config edit or forced full", () => {
    for (const [files, full] of [
      [["apps/w9-gateway/server.mjs", "package.json"], false],
      [["bots/chief-of-staff/AGENTS.md"], true],
      [null, false],
    ]) {
      const { affected, outputs } = run(files, full);
      assert.equal(affected.length, packages.length);
      assert.equal(outputs.test_packages, "");
      assert.equal(outputs.test_web, true);
      assert.equal(outputs.test_server, true);
      assert.equal(outputs.w9, true);
    }
  });
}

if (require.main === module) {
  if (process.argv.includes("--self-test")) selfTest();
  else main();
}
