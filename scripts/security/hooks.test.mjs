// Tests for the baselined secret-scan gate: scripts/security/scan-history.sh,
// githooks/pre-push and scripts/security/install-hooks.sh.
//
// Every test builds a throwaway git repo under os.tmpdir(). All secret-shaped
// material is generated at runtime; no secret-shaped literal exists in this
// file. Requires gitleaks on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const scanScript = join(here, "scan-history.sh");
const installScript = join(here, "install-hooks.sh");
const prePushHook = join(repoRoot, "githooks", "pre-push");

const BASELINE_FILE = ".gitleaks-baseline.json";
// gitleaks exits 1 when it reports findings.
const LEAKS_FOUND_EXIT = 1;

const created = [];

function hermeticEnv(home) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Gate Test",
    GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Gate Test",
    GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

function run(command, args, { cwd, env }) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8" });
}

function mustRun(command, args, ctx) {
  const result = run(command, args, ctx);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
  );
  return result;
}

async function makeTempDir(label) {
  const dir = await mkdtemp(join(tmpdir(), `gate-test-${label}-`));
  created.push(dir);
  return dir;
}

function shannonEntropy(value) {
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// A fresh runtime-generated generic-api-key-shaped value. Regenerated until its
// entropy is comfortably above the rule threshold so the finding is certain.
function generateSecretValue() {
  for (;;) {
    const value = randomBytes(24).toString("base64url");
    if (shannonEntropy(value) >= 4.2) return value;
  }
}

function secretLine(value) {
  return `api_key = "${value}"\n`;
}

async function makeRepo(label) {
  const dir = await makeTempDir(label);
  const home = await makeTempDir(`${label}-home`);
  const ctx = { cwd: dir, env: hermeticEnv(home) };
  mustRun("git", ["init", "--quiet", "--initial-branch=main"], ctx);
  mustRun("git", ["config", "commit.gpgsign", "false"], ctx);
  return { dir, ctx };
}

function commitFile(repo, relPath, content, message) {
  return writeFile(join(repo.dir, relPath), content).then(() => {
    mustRun("git", ["add", relPath], repo.ctx);
    mustRun("git", ["commit", "--quiet", "-m", message], repo.ctx);
  });
}

function generateBaseline(repo) {
  const result = run(
    "gitleaks",
    [
      "detect",
      "--source",
      repo.dir,
      "--redact",
      "--no-banner",
      "--exit-code",
      "0",
      "--report-format",
      "json",
      "--report-path",
      join(repo.dir, BASELINE_FILE),
    ],
    repo.ctx,
  );
  assert.equal(result.status, 0, `baseline generation failed: ${result.stderr}`);
}

// A repo whose history holds one runtime-generated finding, baselined.
async function makeBaselinedRepo(label) {
  const repo = await makeRepo(label);
  const value = generateSecretValue();
  await commitFile(repo, "app.conf", secretLine(value), "add config");
  generateBaseline(repo);
  return { repo, value };
}

function scan(repo) {
  return run("sh", [scanScript], repo.ctx);
}

function output(result) {
  return `${result.stdout}${result.stderr}`;
}

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("scan-history.sh", () => {
  it("passes when every finding in history is baselined", async () => {
    const { repo } = await makeBaselinedRepo("baselined");
    const result = scan(repo);
    assert.equal(result.status, 0, output(result));
  });

  it("blocks a new, different secret-shaped string and never prints it", async () => {
    const { repo } = await makeBaselinedRepo("new-finding");
    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: 1/);
    assert.ok(!output(result).includes(fresh), "scan output must not contain the secret value");
  });

  it("blocks the baselined string re-added on a different line and commit", async () => {
    const { repo, value } = await makeBaselinedRepo("re-added");
    await commitFile(repo, "app.conf", `# changed\n${secretLine(value)}${secretLine(value)}`, "re-add line");
    const result = scan(repo);
    assert.equal(result.status, LEAKS_FOUND_EXIT, output(result));
    assert.match(output(result), /leaks found: [1-9]/);
    assert.ok(!output(result).includes(value), "scan output must not contain the secret value");
  });

  it("fails fast naming the missing baseline file and performs no scan", async () => {
    const repo = await makeRepo("no-baseline");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const result = scan(repo);
    assert.notEqual(result.status, 0, output(result));
    assert.notEqual(result.status, LEAKS_FOUND_EXIT, "must fail before scanning, not by finding leaks");
    assert.ok(output(result).includes(BASELINE_FILE), output(result));
    assert.doesNotMatch(output(result), /leaks found|no leaks found|scanned/);
  });
});

describe("githooks/pre-push", () => {
  it("passes on the baselined state and blocks after a new finding", async () => {
    const { repo } = await makeBaselinedRepo("hook");
    const clean = run("sh", [prePushHook], repo.ctx);
    assert.equal(clean.status, 0, output(clean));

    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const blocked = run("sh", [prePushHook], repo.ctx);
    assert.equal(blocked.status, 1, output(blocked));
    assert.match(output(blocked), /PUSH BLOCKED/);
    assert.ok(!output(blocked).includes(fresh), "hook output must not contain the secret value");
  });
});

describe("install-hooks.sh", () => {
  function hooksPath(ctx) {
    const result = run("git", ["config", "--get", "core.hooksPath"], ctx);
    return result.status === 0 ? result.stdout.trim() : null;
  }

  it("installs from a plain clone", async () => {
    const origin = await makeRepo("clone-origin");
    await commitFile(origin, "readme.txt", "hello\n", "init");
    const cloneDir = join(await makeTempDir("clone-dest"), "clone");
    mustRun("git", ["clone", "--quiet", origin.dir, cloneDir], origin.ctx);
    const ctx = { cwd: cloneDir, env: origin.ctx.env };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.equal(hooksPath(ctx), "githooks");
  });

  it("installs from a git worktree where .git is a file", async () => {
    const repo = await makeRepo("worktree-main");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const worktreeDir = join(await makeTempDir("worktree-dest"), "wt");
    mustRun("git", ["worktree", "add", "--quiet", "-b", "wt-branch", worktreeDir], repo.ctx);
    const ctx = { cwd: worktreeDir, env: repo.ctx.env };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.equal(hooksPath(ctx), "githooks");
    assert.match(output(result), /shared/i);
  });

  it("skips and sets nothing when there is no .git", async () => {
    const dir = await makeTempDir("no-git");
    await mkdir(join(dir, "pkg"));
    const ctx = { cwd: join(dir, "pkg"), env: hermeticEnv(dir) };
    const result = run("sh", [installScript], ctx);
    assert.equal(result.status, 0, output(result));
    assert.match(output(result), /skipped/);
    assert.equal(hooksPath(ctx), null);
  });
});
