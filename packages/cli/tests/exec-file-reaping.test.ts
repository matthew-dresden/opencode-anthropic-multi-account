import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAccountStore } from "@kyoli-gam/core";
import { runCodexE2EDoctor } from "../src/codex-smoke";
import { runInstalledOpenCode } from "../src/opencode-install";
import type { FakeChildRun } from "../../providers/claude-code/tests/helpers/fake-child-tree";
import { createFakeChildHarness, expectInvocationTreeGone, readTimeoutMs } from "./helpers/exec-child-harness";

// B-W7-151 follow-up (U1.11): the opencode and codex smoke children - and their
// descendants - must be gone whenever the call that spawned them settles.
// Every case drives the REAL production call sites with a fake binary that
// leaves a SIGTERM-ignoring grandchild behind, and also pins the output
// handling (stdout/stderr capture, the migration retry, the timeout message)
// that must survive the spawn-helper refactor.

const HANG_TIMEOUT_ENV = "KYOLI_TEST_EXEC_HANG_TIMEOUT_MS";
const SETTLE_TIMEOUT_ENV = "KYOLI_TEST_EXEC_SETTLE_TIMEOUT_MS";
// The child must have published its pids before the hang timeout fires, so the
// hang timeout is short but not tiny; the non-hang cases never hit a timeout.
const DEFAULT_HANG_TIMEOUT_MS = 4_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 60_000;
// Generous per-test ceiling: each case waits on real processes (and the
// readiness bounds in the shared liveness helper) on a possibly loaded host.
const TEST_TIMEOUT_MS = 120_000;

const EXPECTED_TEXT = "smoke-ok";
const MIGRATION_TEXT = "Database migration complete";
const FAILURE_STDERR = "simulated failure";
const FAILURE_STDOUT = "partial-output";

interface SiteOutcome {
  ok: boolean;
  detail: string;
}

interface Site {
  name: string;
  /** What a fake invocation must produce for this site to see success. */
  success: Pick<FakeChildRun, "stdout" | "cwdFiles">;
  successDetail: string;
  /**
   * True when a failing run's stdout/stderr reach the reported detail. The codex CLI stages put their (very
   * long) argument list in the failure message, which the 1200-character excerpt then truncates before the
   * captured output; for them only the message prefix is observable.
   */
  surfacesFailureOutput: boolean;
  /** True when the site retries once after a first failure that printed the migration banner. */
  retriesAfterMigration: boolean;
  /** Runs the real production call against the installed fake binary. */
  run: (binaryPath: string, timeoutMs: number) => Promise<SiteOutcome>;
}

const SMOKE_STDOUT = `${EXPECTED_TEXT}\n`;

function gatewayModelsFetch(): typeof fetch {
  return (async () =>
    Response.json({
      object: "list",
      data: [
        {
          id: "openai/gpt-5.3-codex",
          object: "model",
          owned_by: "codex",
          kyoli: {
            provider: "codex",
            upstream_id: "gpt-5.3-codex",
            display_name: "GPT-5.3 Codex",
            capabilities: ["responses", "tools", "reasoning", "codex"],
          },
        },
      ],
    })) as typeof fetch;
}

type DoctorStage = "includeOpenCode" | "includeCodexCli" | "includeCodexCliTools";

async function runDoctorStage(stage: DoctorStage, checkName: string, binaryPath: string, timeoutMs: number): Promise<SiteOutcome> {
  const store = new MemoryAccountStore();
  await store.create({
    provider: "codex",
    kind: "oauth",
    credentials: {
      accessToken: "access-reaping",
      refreshToken: "refresh-reaping",
      expiresAt: Date.now() + 60 * 60 * 1000,
    },
  });
  const report = await runCodexE2EDoctor(
    store,
    { host: "127.0.0.1", port: 2021 },
    {
      expectedText: EXPECTED_TEXT,
      timeoutMs,
      [stage]: true,
      openCodeCommand: binaryPath,
      codexCliCommand: binaryPath,
      fetch: async (input) => {
        if (String(input).startsWith("https://chatgpt.com/backend-api/codex/models")) {
          return Response.json({ models: [] });
        }
        return new Response(`data: {"delta":"${EXPECTED_TEXT}"}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  );
  const stageCheck = report.checks.find((check) => check.name === checkName);
  if (!stageCheck) throw new Error(`the doctor report has no "${checkName}" check: ${JSON.stringify(report.checks)}`);
  return { ok: stageCheck.status === "pass", detail: stageCheck.detail };
}

const SITES: Site[] = [
  {
    name: "runInstalledOpenCode",
    success: { stdout: SMOKE_STDOUT },
    successDetail: `saw ${EXPECTED_TEXT}`,
    surfacesFailureOutput: true,
    retriesAfterMigration: true,
    run: async (binaryPath, timeoutMs) => {
      const result = await runInstalledOpenCode(
        { host: "127.0.0.1", port: 2021 },
        { command: binaryPath, timeoutMs, fetch: gatewayModelsFetch() },
      );
      return { ok: result.ok, detail: result.detail };
    },
  },
  {
    name: "runCodexE2EDoctor opencode run stage",
    success: { stdout: SMOKE_STDOUT },
    successDetail: `saw ${EXPECTED_TEXT}`,
    surfacesFailureOutput: true,
    retriesAfterMigration: true,
    run: (binaryPath, timeoutMs) =>
      runDoctorStage("includeOpenCode", "OpenCode CLI openai Responses provider", binaryPath, timeoutMs),
  },
  {
    name: "runCodexE2EDoctor codex CLI stage",
    success: { stdout: SMOKE_STDOUT },
    successDetail: `saw ${EXPECTED_TEXT}`,
    surfacesFailureOutput: false,
    retriesAfterMigration: false,
    run: (binaryPath, timeoutMs) =>
      runDoctorStage("includeCodexCli", "Codex CLI backend-api Responses client", binaryPath, timeoutMs),
  },
  {
    name: "runCodexE2EDoctor codex CLI tool stage",
    success: { cwdFiles: { "result.txt": `${EXPECTED_TEXT}\n` } },
    successDetail: `result.txt=${EXPECTED_TEXT}`,
    surfacesFailureOutput: false,
    retriesAfterMigration: false,
    run: (binaryPath, timeoutMs) =>
      runDoctorStage("includeCodexCliTools", "Codex CLI tool read/write client", binaryPath, timeoutMs),
  },
];

const KYOLI_DISABLE_MODELS_FETCH = "KYOLI_DISABLE_MODELS_FETCH";
const harness = createFakeChildHarness();
let savedModelsFetch: string | undefined;

beforeEach(() => {
  harness.begin();
  savedModelsFetch = process.env[KYOLI_DISABLE_MODELS_FETCH];
  process.env[KYOLI_DISABLE_MODELS_FETCH] = "true";
});

afterEach(async () => {
  if (savedModelsFetch === undefined) delete process.env[KYOLI_DISABLE_MODELS_FETCH];
  else process.env[KYOLI_DISABLE_MODELS_FETCH] = savedModelsFetch;
  await harness.end();
});

const hangTimeoutMs = (): number => readTimeoutMs(HANG_TIMEOUT_ENV, DEFAULT_HANG_TIMEOUT_MS);
const settleTimeoutMs = (): number => readTimeoutMs(SETTLE_TIMEOUT_ENV, DEFAULT_SETTLE_TIMEOUT_MS);

describe.each(SITES)("$name reaps its spawned child tree", { timeout: TEST_TIMEOUT_MS }, (site) => {
  it("after a clean exit that leaves a grandchild behind, and still surfaces the child's stdout", async () => {
    const fake = await harness.install([{ mode: "exit-clean", ...site.success }]);
    const outcome = await site.run(fake.binaryPath, settleTimeoutMs());
    expect(outcome).toEqual({ ok: true, detail: site.successDetail });
    await expectInvocationTreeGone(fake);
  });

  it("after the child exits non-zero, and still surfaces its exit code (and its output where the site shows it)", async () => {
    const fake = await harness.install([
      { mode: "exit-error", stdout: `${FAILURE_STDOUT}\n`, stderr: `${FAILURE_STDERR}\n` },
    ]);
    const outcome = await site.run(fake.binaryPath, settleTimeoutMs());
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("Command failed with code 3");
    if (site.surfacesFailureOutput) {
      expect(outcome.detail).toContain(FAILURE_STDOUT);
      expect(outcome.detail).toContain(FAILURE_STDERR);
    }
    await expectInvocationTreeGone(fake);
  });

  it("after the call times out, and still reports the timeout message", async () => {
    const fake = await harness.install([{ mode: "hang" }]);
    const timeoutMs = hangTimeoutMs();
    const outcome = await site.run(fake.binaryPath, timeoutMs);
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain(`Command timed out after ${timeoutMs}ms: ${fake.binaryPath}`);
    await expectInvocationTreeGone(fake);
  });

  it("after the call times out and the child ignores SIGTERM", async () => {
    const fake = await harness.install([{ mode: "hang-ignore-sigterm" }]);
    const timeoutMs = hangTimeoutMs();
    const outcome = await site.run(fake.binaryPath, timeoutMs);
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain(`Command timed out after ${timeoutMs}ms: ${fake.binaryPath}`);
    await expectInvocationTreeGone(fake);
  });
});

describe.each(SITES.filter((site) => site.retriesAfterMigration))(
  "$name retries after the database migration banner",
  { timeout: TEST_TIMEOUT_MS },
  (site) => {
    it("and reaps the child tree of both invocations", async () => {
      const fake = await harness.install([
        { mode: "exit-error", stdout: `${MIGRATION_TEXT}\n` },
        { mode: "exit-clean", ...site.success },
      ]);
      const outcome = await site.run(fake.binaryPath, settleTimeoutMs());
      expect(outcome).toEqual({ ok: true, detail: site.successDetail });
      await expectInvocationTreeGone(fake, 1);
      await expectInvocationTreeGone(fake, 2);
    });
  },
);
