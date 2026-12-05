import { describe, expect, test, vi } from "vitest";

const selectMock = vi.fn();

vi.doMock("../src/ui/select", () => ({
  select: selectMock,
}));

const { confirm, ConfirmCancelledError } = await import("../src/ui/confirm");

// B-W7-144: escape and SIGINT resolve select to null - a cancellation
// signal, never a decision. confirm() must surface it typed instead of
// masquerading as an explicit "No".
describe("B-W7-144: a confirm cancellation is typed, never a silent No", () => {
  test("a null select resolution (escape/SIGINT) rejects with ConfirmCancelledError", async () => {
    selectMock.mockResolvedValue(null);

    const error: unknown = await confirm("Delete all accounts?").then(
      () => null,
      (rejected: unknown) => rejected,
    );

    expect(error).toBeInstanceOf(ConfirmCancelledError);
    expect((error as Error).name).toBe("ConfirmCancelledError");
  });

  test("an explicit No still resolves false", async () => {
    selectMock.mockResolvedValue(false);

    await expect(confirm("Delete all accounts?")).resolves.toBe(false);
  });

  test("an explicit Yes still resolves true", async () => {
    selectMock.mockResolvedValue(true);

    await expect(confirm("Delete all accounts?", true)).resolves.toBe(true);
  });
});
