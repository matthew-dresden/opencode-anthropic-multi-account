import fingerprintData from "./fingerprint-data";

type TemplateTool = {
  name: string;
  [key: string]: unknown;
};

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

const BUNDLED_IDENTITY_REQUIRED_FIELDS = [
  "ccVersion",
  "agentIdentity",
  "systemPrompt",
] as const;

validateBundledFingerprintIdentity({
  agentIdentity: template.agent_identity,
  ccVersion: template.cc_version,
  systemPrompt: template.system_prompt,
  // A missing header_values block IS the missing-user-agent case the
  // validator exists to catch - the empty object routes into it.
  headerValues: template.header_values ?? {},
});

export function getClaudeCodeTemplateTools(): TemplateTool[] {
  return template.tools.map((tool) => ({ ...tool }));
}

export function isClaudeCodeTemplateToolName(name: string): boolean {
  return toolNames.has(name);
}

// B-W7-100: the bundled fingerprint's client-identity fields are the
// package's own shipped asset - a missing field must fail typed at startup,
// never fabricate a plausible-wrong client identity on every request
// (the hard-coded fallbacks below are for a captured-fingerprint world, not
// for a broken asset).
export function validateBundledFingerprintIdentity(metadata: {
  agentIdentity?: string;
  ccVersion?: string;
  systemPrompt?: string;
  headerValues: Record<string, string>;
}): void {
  const missing = BUNDLED_IDENTITY_REQUIRED_FIELDS.filter(
    (field) => typeof metadata[field] !== "string" || (metadata[field] as string).length === 0,
  );
  const missingUserAgent = !metadata.headerValues["user-agent"];
  if (missing.length > 0 || missingUserAgent) {
    throw new Error(
      `the bundled claude code fingerprint is missing its client-identity fields (${[
        ...missing,
        ...(missingUserAgent ? ["user-agent"] : []),
      ].join(", ")}); fabricating a plausible-wrong client identity is disabled - remediation=restore the complete bundled fingerprint asset (packages/providers/claude-code/src/fingerprint-data)`,
    );
  }
}

export function getClaudeCodeTemplateMetadata(): {
  agentIdentity?: string;
  anthropicBeta?: string;
  bodyFieldOrder?: string[];
  ccVersion?: string;
  headerValues: Record<string, string>;
  headerOrder?: string[];
  systemPrompt?: string;
  systemPromptFable?: string;
  systemPromptVariants?: Record<string, string>;
  toolNames: string[];
} {
  return {
    agentIdentity: template.agent_identity,
    anthropicBeta: template.anthropic_beta,
    bodyFieldOrder: template.body_field_order ? [...template.body_field_order] : undefined,
    ccVersion: template.cc_version,
    headerValues: { ...template.header_values },
    headerOrder: template.header_order ? [...template.header_order] : undefined,
    systemPrompt: template.system_prompt,
    systemPromptFable: template.system_prompt_fable,
    systemPromptVariants: template.system_prompt_variants
      ? { ...template.system_prompt_variants }
      : undefined,
    toolNames: template.tool_names ? [...template.tool_names] : template.tools.map((tool) => tool.name),
  };
}
