import fingerprintData from "./fingerprint-data";

type TemplateTool = {
  name: string;
  [key: string]: unknown;
};

// B-W7-100: missing bundled fingerprint fields used to be fabricated as a
// plausible-but-wrong client identity (hardcoded version strings, user agents,
// beta headers) on every request. The identity-critical fields are now
// required: a bundled fingerprint without them is packaging corruption and
// fails typed at load, naming every missing field.
export class ClaudeCodeBundledFingerprintError extends Error {
  readonly missing: string[];

  constructor(message: string, options: { missing: string[] }) {
    super(message);
    this.name = "ClaudeCodeBundledFingerprintError";
    this.missing = options.missing;
  }
}

interface FingerprintTemplate {
  agent_identity?: string;
  anthropic_beta?: string;
  body_field_order?: string[];
  cc_version?: string;
  header_order?: string[];
  header_values?: Record<string, string>;
  system_prompt?: string;
  system_prompt_fable?: string;
  system_prompt_variants?: Record<string, string>;
  tool_names?: string[];
  tools: TemplateTool[];
}

const template = fingerprintData as FingerprintTemplate;
const toolNames = new Set(template.tools.map((tool) => tool.name));

const REQUIRED_HEADER_VALUES = [
  "user-agent",
  "x-app",
  "anthropic-version",
  "anthropic-dangerous-direct-browser-access",
  "x-stainless-timeout",
] as const;

/** The post-validation header-values shape (B-W7-100): the five identity-
 * critical headers are guaranteed present strings by the load gate below.
 * Declared literal keys exempt direct access from noUncheckedIndexedAccess,
 * so consumers (opencode-shared, the provider request path) read these as
 * `string` under both this package's and the anthropic integration's tsconfig
 * strictness - the types document that those consumers only ever run
 * post-validation. */
export interface ClaudeCodeValidatedBundledFingerprintHeaderValues {
  "user-agent": string;
  "x-app": string;
  "anthropic-version": string;
  "anthropic-dangerous-direct-browser-access": string;
  "x-stainless-timeout": string;
  [key: string]: string;
}

/** Collects a required string field for the load gate. Returns the value
 * when present; on the missing path it records the field name and returns a
 * placeholder that NEVER escapes - the gate below throws whenever `missing`
 * is non-empty, so the placeholder is dead outside the collector. This keeps
 * the gate's list-all-missing behavior while handing the compiler genuinely
 * narrowed strings (no assertions at the gate boundary). */
function requiredString(value: string | undefined, field: string, missing: string[]): string {
  if (typeof value !== "string" || value.length === 0) {
    missing.push(field);
    return "";
  }
  return value;
}

function requireBundledFingerprintFields(): {
  ccVersion: string;
  agentIdentity: string;
  systemPrompt: string;
  anthropicBeta: string;
  headerValues: ClaudeCodeValidatedBundledFingerprintHeaderValues;
} {
  const headerValues = template.header_values ?? {};
  const missing: string[] = [];
  const ccVersion = requiredString(template.cc_version, "cc_version", missing);
  const agentIdentity = requiredString(template.agent_identity, "agent_identity", missing);
  const systemPrompt = requiredString(template.system_prompt, "system_prompt", missing);
  const anthropicBeta = requiredString(template.anthropic_beta, "anthropic_beta", missing);
  const userAgent = requiredString(headerValues["user-agent"], 'header_values["user-agent"]', missing);
  const xApp = requiredString(headerValues["x-app"], 'header_values["x-app"]', missing);
  const anthropicVersion = requiredString(headerValues["anthropic-version"], 'header_values["anthropic-version"]', missing);
  const browserAccess = requiredString(headerValues["anthropic-dangerous-direct-browser-access"], 'header_values["anthropic-dangerous-direct-browser-access"]', missing);
  const stainlessTimeout = requiredString(headerValues["x-stainless-timeout"], 'header_values["x-stainless-timeout"]', missing);

  if (missing.length > 0) {
    throw new ClaudeCodeBundledFingerprintError(
      `the bundled claude code fingerprint is missing required client identity fields (${missing.join(", ")}) - the bundled fingerprint (packages/providers/claude-code/src/fingerprint/data.json) is corrupted or incomplete; no plausible-wrong client identity is fabricated, so update the bundled fingerprint before serving requests`,
      { missing },
    );
  }

  return {
    ccVersion,
    agentIdentity,
    systemPrompt,
    anthropicBeta,
    headerValues: {
      ...headerValues,
      "user-agent": userAgent,
      "x-app": xApp,
      "anthropic-version": anthropicVersion,
      "anthropic-dangerous-direct-browser-access": browserAccess,
      "x-stainless-timeout": stainlessTimeout,
    },
  };
}

const validatedBundledFingerprint = requireBundledFingerprintFields();

export function getClaudeCodeTemplateTools(): TemplateTool[] {
  return template.tools.map((tool) => ({ ...tool }));
}

export function isClaudeCodeTemplateToolName(name: string): boolean {
  return toolNames.has(name);
}

export function getClaudeCodeTemplateMetadata(): {
  agentIdentity: string;
  anthropicBeta: string;
  bodyFieldOrder?: string[];
  ccVersion: string;
  headerValues: ClaudeCodeValidatedBundledFingerprintHeaderValues;
  headerOrder?: string[];
  systemPrompt: string;
  systemPromptFable?: string;
  systemPromptVariants?: Record<string, string>;
  toolNames: string[];
} {
  return {
    agentIdentity: validatedBundledFingerprint.agentIdentity,
    anthropicBeta: validatedBundledFingerprint.anthropicBeta,
    bodyFieldOrder: template.body_field_order ? [...template.body_field_order] : undefined,
    ccVersion: validatedBundledFingerprint.ccVersion,
    headerValues: validatedBundledFingerprint.headerValues,
    headerOrder: template.header_order ? [...template.header_order] : undefined,
    systemPrompt: validatedBundledFingerprint.systemPrompt,
    systemPromptFable: template.system_prompt_fable,
    systemPromptVariants: template.system_prompt_variants
      ? { ...template.system_prompt_variants }
      : undefined,
    toolNames: template.tool_names ? [...template.tool_names] : template.tools.map((tool) => tool.name),
  };
}
