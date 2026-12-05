import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkClaudeCodeTemplateDrift } from "../src/template-drift";
import bundledFingerprintData from "../src/fingerprint-data";

const tempDirs: string[] = [];
const previousEnv = {
  claudePath: process.env.KYOLI_CLAUDE_CODE_PATH,
};

afterEach(async () => {
  if (previousEnv.claudePath === undefined) {
    delete process.env.KYOLI_CLAUDE_CODE_PATH;
  } else {
    process.env.KYOLI_CLAUDE_CODE_PATH = previousEnv.claudePath;
  }
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

const bundled = bundledFingerprintData as unknown as {
  cc_version?: string;
  agent_identity: string;
  system_prompt: string;
  tools: Array<Record<string, unknown>>;
};

const CAPTURE_BODY = JSON.stringify({
  model: "claude-sonnet-4-5",
  system: [
    `x-anthropic-billing-header: cc_version=${bundled.cc_version ?? "0.0.0"}.abc; cch=00000;`,
    bundled.agent_identity,
    bundled.system_prompt,
  ],
  tools: bundled.tools,
  messages: [{ role: "user", content: "canary-bw7104" }],
  max_tokens: 32,
});

// A fake claude CLI (.mjs, spawned through process.execPath) that presents a
// capture request to the loopback capture server advertised via
// ANTHROPIC_BASE_URL, then fails (or exits) as scripted.
function fakeClaudeScript(options: { body: string; stderr?: string; exitCode: number }): string {
  return `
const body = ${JSON.stringify(options.body)};
if (${JSON.stringify(options.stderr ?? "")}) {
  console.error(${JSON.stringify(options.stderr ?? "")});
}
try {
  await fetch(\`\${process.env.ANTHROPIC_BASE_URL}/v1/messages\`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
} catch {
  // never let a fetch failure mask the scripted exit code
}
process.exit(${options.exitCode});
`;
}

async function installFakeClaude(dir: string, script: string): Promise<void> {
  const fake = join(dir, "fake-claude.mjs");
  await writeFile(fake, script, "utf-8");
  process.env.KYOLI_CLAUDE_CODE_PATH = fake;
}

describe("B-W7-104: the drift-check spawn reads the exit code and stderr - a crashed child is never a trusted capture", () => {
  it("a child that captures a request but exits non-zero fails the capture check typed, naming the exit code and stderr", async () => {
    const dir = await makeTempDir("bw7104-exit7");
    await installFakeClaude(
      dir,
      fakeClaudeScript({
        body: CAPTURE_BODY,
        stderr: "drift-check child exploded mid-capture",
        exitCode: 7,
      }),
    );

    const report = await checkClaudeCodeTemplateDrift({ timeoutMs: 8_000 });
    const captureCheck = report.checks.find((check) => check.name === "capture");

    expect(captureCheck?.ok).toBe(false);
    expect(captureCheck?.detail).toContain("exit code 7");
    expect(captureCheck?.detail).toContain("drift-check child exploded mid-capture");
    expect(report.drifted).toBe(true);
  });
});

describe("B-W7-102: a drift-check capture-server 500 surfaces the server-side reason", () => {
  it("a malformed presented request names the capture-server rejection in the failed check", async () => {
    const dir = await makeTempDir("bw7102-drift-500");
    await installFakeClaude(
      dir,
      fakeClaudeScript({ body: "{ this is not json", exitCode: 0 }),
    );

    const report = await checkClaudeCodeTemplateDrift({ timeoutMs: 8_000 });
    const captureCheck = report.checks.find((check) => check.name === "capture");

    expect(captureCheck?.ok).toBe(false);
    expect(captureCheck?.detail).toContain("capture server rejected the presented request");
    expect(report.drifted).toBe(true);
  });

  it("a matching capture still reports every check ok (the healthy drift-check is unchanged)", async () => {
    const dir = await makeTempDir("bw7104-healthy");
    // Capture a body identical to the bundled template and exit 0: the
    // capture check must pass; only scripted differences fail other checks.
    await installFakeClaude(
      dir,
      fakeClaudeScript({ body: CAPTURE_BODY, exitCode: 0 }),
    );

    const report = await checkClaudeCodeTemplateDrift({ timeoutMs: 8_000 });
    const captureCheck = report.checks.find((check) => check.name === "capture");
    expect(captureCheck?.ok).toBe(true);
    expect(report.captured).toBe(true);
  });
});
