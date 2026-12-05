import { select } from "./select";

// B-W7-144: escape and SIGINT resolve select to null - a cancellation
// signal, never a decision. It surfaces typed instead of masquerading
// as an explicit "No".
export class ConfirmCancelledError extends Error {
  constructor(message = "Confirm cancelled (escape or interrupt)") {
    super(message);
    this.name = "ConfirmCancelledError";
  }
}

export async function confirm(message: string, defaultYes = false): Promise<boolean> {
  const items = defaultYes
    ? [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ]
    : [
        { label: "No", value: false },
        { label: "Yes", value: true },
      ];

  const result = await select(items, { message });
  if (result === null) {
    // B-W7-144: null is a cancellation (escape/SIGINT/terminal failure),
    // not a choice - it rejects typed instead of resolving "No".
    throw new ConfirmCancelledError(`Confirm cancelled (escape or interrupt): ${message}`);
  }
  return result;
}
