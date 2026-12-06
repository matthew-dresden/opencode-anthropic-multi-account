import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeClaude, disposeFakeClaude, type FakeClaude } from "./helpers/fake-capture-claude";
import { captureLiveTemplateAsync } from "../src/fingerprint-capture";
import {
  CAPTURE_KILL_GRACE_ENV,
  CaptureChildError,
  readCaptureKillGraceMs,
} from "../src/capture-child";
import { FAKE_CHILD_ENV_KEYS } from "./helpers/fake-child-tree";
import { readChildTreePids } from "./helpers/process-liveness";

describe("the capture kill-grace bound is env-configured and typed", () => {
  it("is the documented default when unset", () => {
    expect(readCaptureKillGraceMs({})).toBe(2_000);
  });

  it.each([["0", 0], ["1", 1], ["2500", 2500]])("reads %s as %i ms", (raw, expected) => {
    expect(readCaptureKillGraceMs({ [CAPTURE_KILL_GRACE_ENV]: raw })).toBe(expected);
  });

  it.each(["", "abc", "-1", "1.5", "1e3", " 5", "99999999999"])(
    "fails typed for the malformed value %j, naming the variable and the value",
    (raw) => {
      let failure: unknown;
      try {
        readCaptureKillGraceMs({ [CAPTURE_KILL_GRACE_ENV]: raw });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(CaptureChildError);
      expect((failure as Error).message).toContain(`${CAPTURE_KILL_GRACE_ENV}="${raw}"`);
      expect((failure as Error).message).toMatch(/unset it to use the default/);
    },
  );
});

describe("a malformed grace value fails the capture before any child is spawned", () => {
  let fake: FakeClaude;
  const keys = ["KYOLI_CLAUDE_CODE_PATH", ...FAKE_CHILD_ENV_KEYS, CAPTURE_KILL_GRACE_ENV];
  let saved: Record<string, string | undefined>;

  beforeEach(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    fake = await createFakeClaude("hang");
    Object.assign(process.env, fake.env);
  });

  afterEach(async () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await disposeFakeClaude(fake);
  });

  it("rejects typed and never starts the fake claude", async () => {
    process.env[CAPTURE_KILL_GRACE_ENV] = "soon";
    await expect(captureLiveTemplateAsync(5_000)).rejects.toThrow(
      new RegExp(`${CAPTURE_KILL_GRACE_ENV}="soon" is not a non-negative integer`),
    );
    expect(await readChildTreePids(fake.dir)).toBeUndefined();
  });
});
