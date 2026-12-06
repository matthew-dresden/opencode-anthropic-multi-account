/**
 * Typed failure for a host-supplied value (plugin ctx domain, listing record, client)
 * that does not match the opencode 2.4.x contract this plane was written against.
 * Names the component, the failing input, and the remediation; never carries
 * credential material.
 */
export class HostContractError extends Error {
  readonly component: string;
  readonly input: string;
  readonly remediation: string;

  constructor(component: string, input: string, remediation: string, options?: { cause?: unknown }) {
    super(`${component}: ${input}. Remediation: ${remediation}`, options);
    this.name = "HostContractError";
    this.component = component;
    this.input = input;
    this.remediation = remediation;
    Object.setPrototypeOf(this, HostContractError.prototype);
  }
}
