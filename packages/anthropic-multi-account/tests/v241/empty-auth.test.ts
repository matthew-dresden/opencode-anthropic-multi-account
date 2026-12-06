import { describe, expect, test } from "vitest";
import { METHOD_ID } from "../../src/v241/integration-registration";

// Both AccountManager.create call sites (the authorize callback and the pool
// accessors) construct the manager with "no current credential". The shape lives in
// ONE place so the two cannot drift (the pool accessors' copy once lacked methodID).

describe("createEmptyPoolAuth", () => {
  test("is an OAuth credential with the plugin's methodID and no token material", async () => {
    const { createEmptyPoolAuth } = await import("../../src/v241/empty-auth");

    expect(createEmptyPoolAuth()).toEqual({
      type: "oauth",
      methodID: METHOD_ID,
      refresh: "",
      access: "",
      expires: 0,
    });
  });

  test("returns a fresh object per call so a manager mutating its seed cannot leak into the next one", async () => {
    const { createEmptyPoolAuth } = await import("../../src/v241/empty-auth");

    const first = createEmptyPoolAuth();
    first.refresh = "mutated";

    expect(createEmptyPoolAuth().refresh).toBe("");
  });
});
