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

function requireBundledFingerprintFields(): void {
  const headerValues = template.header_values ?? {};
  const missing: string[] = [];
  if (typeof template.cc_version !== "string" || template.cc_version.length === 0) {
    missing.push("cc_version");
  }
  if (typeof template.agent_identity !== "string" || template.agent_identity.length === 0) {
    missing.push("agent_identity");
  }
  if (typeof template.system_prompt !== "string" || template.system_prompt.length === 0) {
    missing.push("system_prompt");
  }
  if (typeof template.anthropic_beta !== "string" || template.anthropic_beta.length === 0) {
    missing.push("anthropic_beta");
  }
  for (const headerName of REQUIRED_HEADER_VALUES) {
    const value = headerValues[headerName];
    if (typeof value !== "string" || value.length === 0) {
      missing.push(`header_values["${headerName}"]`);
    }
  }

  if (missing.length > 0) {
    throw new ClaudeCodeBundledFingerprintError(
      `the bundled claude code fingerprint is missing required client identity fields (${missing.join(", ")}) - the bundled fingerprint (packages/providers/claude-code/src/fingerprint/data.json) is corrupted or incomplete; no plausible-wrong client identity is fabricated, so update the bundled fingerprint before serving requests`,
      { missing },
    );
  }
}

requireBundledFingerprintFields();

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
  headerValues: Record<string, string>;
  headerOrder?: string[];
  systemPrompt: string;
  systemPromptFable?: string;
  systemPromptVariants?: Record<string, string>;
  toolNames: string[];
} {
  return {
    agentIdentity: template.agent_identity as string,
    anthropicBeta: template.anthropic_beta as string,
    bodyFieldOrder: template.body_field_order ? [...template.body_field_order] : undefined,
    ccVersion: template.cc_version as string,
    headerValues: { ...template.header_values },
    headerOrder: template.header_order ? [...template.header_order] : undefined,
    systemPrompt: template.system_prompt as string,
    systemPromptFable: template.system_prompt_fable,
    systemPromptVariants: template.system_prompt_variants
      ? { ...template.system_prompt_variants }
      : undefined,
    toolNames: template.tool_names ? [...template.tool_names] : template.tools.map((tool) => tool.name),
  };
}
