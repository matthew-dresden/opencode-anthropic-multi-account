import { describe, expect, it } from "vitest";
import {
  createAccountManagerForProvider,
  loadConfig,
  readClaims,
  withDirectoryLock,
} from "../src/index";

describe("opencode-multi-account-core", () => {
  it("exposes the core's principal named exports", () => {
    expect(createAccountManagerForProvider).toBeTypeOf("function");
    expect(withDirectoryLock).toBeTypeOf("function");
    expect(loadConfig).toBeTypeOf("function");
    expect(readClaims).toBeTypeOf("function");
  });
});
