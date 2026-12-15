// mint-app-token.mjs - THIS repository's caller-side GitHub App token mint,
// replacing the actions/create-github-app-token step. WHY: production run
// 49436184283's release-pr arm died on the mint with GitHub's 401
// "'Issuer' claim ('iss') must be an Integer" - the pinned action feeds the
// raw app-id input string straight into universal-github-app-jwt, which
// signs `iss: id` VERBATIM (a JSON string), and GitHub's App-JWT
// authentication rejects a string iss. A secret that is not a clean digit
// string therefore never mints, and the third-party action offers no
// coercion to fix it at the caller. This script owns the whole mint so the
// iss TYPE is owned here:
//
//   - the app id is coerced through a FAIL-CLOSED guard: digits-only
//     (after trimming) becomes a JS number and the JWT's iss claim a JSON
//     integer; anything else type-refuses BEFORE any JWT exists - a broken
//     JWT is never minted, the step fails loud with the repair;
//   - the JWT rides RS256 over the node:crypto surface (no dependency), the
//     same 30-second skew margin and 10-minute expiry the upstream mint
//     used;
//   - the installation is resolved per repository (GET
//     /repos/OWNER/REPO/installation) and the token minted with exactly the
//     permissions the arm asks for (POST
//     /app/installations/{id}/access_tokens) - the least-scope discipline
//     is unchanged;
//   - the token rides the GITHUB_OUTPUT file and the caller's env, never
//     argv, never stdout.
//
// Typed errors in the house format
// "mint-app-token <component>: <problem>; input=<input>; remediation=<remediation>".

import { createSign } from "node:crypto";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export class MintAppTokenError extends Error {
  constructor(component, problem, input, remediation) {
    super(`mint-app-token ${component}: ${problem}; input=${input}; remediation=${remediation}`);
    this.name = "MintAppTokenError";
    this.component = component;
  }
}

// The installation-token permission keys this repository's arms may ask for
// (the allowlist is the least-scope discipline made mechanical: a new scope
// is a reviewed code change, never a workflow-string edit).
const PERMISSION_ALLOWLIST = {
  contents: new Set(["read", "write"]),
  metadata: new Set(["read"]),
  pull_requests: new Set(["read", "write"]),
};

// coerceAppId - the fail-closed integer coercion. GitHub requires the App
// JWT's iss claim to be a JSON integer; a non-numeric id (a quoted value, a
// client-id form, stray control characters) must refuse HERE, never mint a
// JWT GitHub will answer with 401 "'Issuer' claim ('iss') must be an
// Integer". Trimming absorbs the secret-editor whitespace case; everything
// else is a loud typed refusal.
export function coerceAppId(appId) {
  if (typeof appId !== "string") {
    throw new MintAppTokenError("app-id", "the App id is not a string", String(appId), "export GH_APP_ID from the repository secret");
  }
  const trimmed = appId.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new MintAppTokenError(
      "app-id",
      "the App id is not a digits-only value (the JWT's iss claim must be an integer)",
      JSON.stringify(trimmed),
      "set the GH_APP_ID repository secret to the numeric App id (Settings > Developer settings > GitHub Apps), then re-run",
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new MintAppTokenError("app-id", "the App id exceeds the safe-integer range", JSON.stringify(trimmed), "the GH_APP_ID secret does not hold a GitHub App id; repair the secret");
  }
  return parsed;
}

// checkPermissions - the allowlist validator over the parsed map. Runs at
// both doors (the CLI parser and the mint itself) so a bad scope list is a
// typed refusal before any network happens.
export function checkPermissions(permissions) {
  const entries = Object.entries(permissions ?? {});
  if (entries.length === 0) {
    throw new MintAppTokenError("permissions", "the permission map is empty", "(no permissions)", "pass at least one scope, e.g. contents=write");
  }
  for (const [key, value] of entries) {
    const allowed = PERMISSION_ALLOWLIST[key];
    if (allowed === undefined) {
      throw new MintAppTokenError("permissions", "the permission scope is not on the allowlist", key, "extend PERMISSION_ALLOWLIST in mint-app-token.mjs by a reviewed change, then re-run");
    }
    if (!allowed.has(value)) {
      throw new MintAppTokenError("permissions", "the permission value is not allowed for the scope", `${key}=${value}`, `use one of: ${[...allowed].join(", ")}`);
    }
  }
  return permissions;
}

// parsePermissions - the CLI grammar over --permissions: a comma-separated
// list of scope=value pairs; hyphens canonicalize to underscores (the
// action's `pull-requests` spelling maps to GitHub's `pull_requests`).
export function parsePermissions(spec) {
  if (typeof spec !== "string" || spec.trim() === "") {
    throw new MintAppTokenError("permissions", "the permission spec is empty", String(spec), "pass --permissions as comma-separated scope=value pairs, e.g. contents=write,pull-requests=write");
  }
  const permissions = {};
  for (const pair of spec.split(",")) {
    const at = pair.indexOf("=");
    const key = (at === -1 ? pair : pair.slice(0, at)).trim().replaceAll("-", "_");
    const value = at === -1 ? "" : pair.slice(at + 1).trim();
    if (key === "" || value === "") {
      throw new MintAppTokenError("permissions", "a permission pair is not scope=value", JSON.stringify(pair), "pass scope=value pairs, e.g. contents=write,pull-requests=write");
    }
    if (key in permissions) {
      throw new MintAppTokenError("permissions", "a permission scope appears twice", key, "pass each scope once");
    }
    permissions[key] = value;
  }
  return checkPermissions(permissions);
}

// buildAppJwtPayload - the payload THIS bug is about: iss is the COERCED
// integer (never the raw string), iat carries the same 30-second skew margin
// and exp the same 10-minute lifetime the upstream mint used.
export function buildAppJwtPayload({ appId, nowSeconds }) {
  if (!Number.isInteger(nowSeconds) || nowSeconds < 0) {
    throw new MintAppTokenError("clock", "nowSeconds is not a non-negative integer", String(nowSeconds), "pass the current unix time in seconds");
  }
  return {
    iss: coerceAppId(appId),
    iat: nowSeconds - 30,
    exp: nowSeconds + 60 * 10,
  };
}

const base64url = (text) => Buffer.from(text, "utf8").toString("base64url");

// signAppJwt - the compact JWS: base64url(header).base64url(payload) over
// RS256 with the App's private key. The key may carry escaped newlines (the
// secret-editor \\n shape) like the upstream mint tolerated.
export function signAppJwt({ appId, privateKey, nowSeconds }) {
  if (typeof privateKey !== "string" || privateKey.trim() === "") {
    throw new MintAppTokenError("private-key", "the App private key is empty", "(the GH_APP_PRIVATE_KEY environment)", "export GH_APP_PRIVATE_KEY from the repository secret");
  }
  const normalizedKey = privateKey.replace(/\\n/g, "\n");
  const payload = buildAppJwtPayload({ appId, nowSeconds });
  const signingInput = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(payload))}`;
  let signature;
  try {
    signature = createSign("RSA-SHA256").update(signingInput).sign(normalizedKey).toString("base64url");
  } catch (error) {
    throw new MintAppTokenError("private-key", "the App private key is not a readable RSA PEM key", error.message, "set the GH_APP_PRIVATE_KEY repository secret to the App's PEM private key (literal newlines or \\n escapes both work)");
  }
  return `${signingInput}.${signature}`;
}

// mintAppToken - the exchange: the App JWT buys the repository installation
// (GET /repos/OWNER/REPO/installation), the installation id buys the scoped
// token (POST /app/installations/{id}/access_tokens). fetchImpl and
// nowSeconds are injectable, so the tests exercise the real control flow
// over fakes without network. The token is returned to the caller, never
// logged.
export async function mintAppToken({
  repo,
  appId,
  privateKey,
  permissions,
  apiBase = "https://api.github.com",
  nowSeconds = Math.floor(Date.now() / 1000),
  fetchImpl = globalThis.fetch,
}) {
  const makeError = (component, problem, input, remediation) => new MintAppTokenError(component, problem, input, remediation);
  if (typeof repo !== "string" || repo.split("/").length !== 2 || repo.split("/").some((part) => part === "")) {
    throw makeError("input", "the repository is not OWNER/REPO", String(repo), "pass --repo \"$GITHUB_REPOSITORY\"");
  }
  checkPermissions(permissions);
  const jwt = signAppJwt({ appId, privateKey, nowSeconds });
  const headers = {
    authorization: `bearer ${jwt}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "opencode-anthropic-multi-account-release",
  };

  const installationResponse = await fetchImpl(`${apiBase}/repos/${repo}/installation`, { headers });
  const installationBody = await installationResponse.json().catch(() => null);
  if (installationResponse.status === 404) {
    throw makeError("installation", "the App is not installed on the repository", repo, "install the release bot App on this repository, then re-run");
  }
  if (!installationResponse.ok) {
    throw makeError("installation", `the installation read failed with HTTP ${installationResponse.status}`, installationBody?.message ?? "(no message)", "check the App credentials and the repository, then re-run");
  }
  const installationId = installationBody?.id;
  if (!Number.isInteger(installationId)) {
    throw makeError("installation", "the installation response does not carry an integer id", JSON.stringify(installationBody)?.slice(0, 200) ?? "(no body)", "check the App credentials, then re-run");
  }

  const tokenResponse = await fetchImpl(`${apiBase}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers,
    body: JSON.stringify({ permissions }),
  });
  const tokenBody = await tokenResponse.json().catch(() => null);
  if (!tokenResponse.ok) {
    throw makeError("token", `the installation-token mint failed with HTTP ${tokenResponse.status}`, tokenBody?.message ?? "(no message)", "check the App credentials and the requested permissions, then re-run");
  }
  if (typeof tokenBody?.token !== "string" || tokenBody.token === "") {
    throw makeError("token", "the installation-token response does not carry a token", JSON.stringify(tokenBody)?.slice(0, 200) ?? "(no body)", "check the App credentials and the requested permissions, then re-run");
  }
  return { token: tokenBody.token, installationId, expiresAt: tokenBody.expires_at ?? null };
}

// the CLI: --repo, --permissions (comma-separated scope=value pairs),
// --output (GITHUB_OUTPUT), --api-url (defaults to github.com). The App
// credentials ride the GH_APP_ID/GH_APP_PRIVATE_KEY environments (never an
// argv); the token rides the output file, never stdout.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1];
  };
  try {
    const repo = value("--repo");
    const spec = value("--permissions");
    const output = value("--output");
    const apiBase = value("--api-url");
    if (repo === undefined || spec === undefined) {
      throw new MintAppTokenError("input", "a required argument is missing", "(arguments)", "pass --repo, --permissions (comma-separated scope=value pairs) and --output (GITHUB_OUTPUT)");
    }
    const appId = process.env.GH_APP_ID;
    if (appId === undefined || appId.trim() === "") {
      throw new MintAppTokenError("app-id", "the GH_APP_ID environment is empty", "(the GH_APP_ID environment)", "wire env: GH_APP_ID: ${{ secrets.GH_APP_ID }} on the mint step");
    }
    const privateKey = process.env.GH_APP_PRIVATE_KEY;
    if (privateKey === undefined || privateKey.trim() === "") {
      throw new MintAppTokenError("private-key", "the GH_APP_PRIVATE_KEY environment is empty", "(the GH_APP_PRIVATE_KEY environment)", "wire env: GH_APP_PRIVATE_KEY: ${{ secrets.GH_APP_PRIVATE_KEY }} on the mint step");
    }
    const permissions = parsePermissions(spec);
    const minted = await mintAppToken({ repo, appId, privateKey, permissions, apiBase: apiBase ?? undefined });
    process.stdout.write(`minted an installation token for ${repo} (installation ${minted.installationId}, expires ${minted.expiresAt ?? "unknown"})\n`);
    if (output !== undefined) {
      appendFileSync(output, `token=${minted.token}\n`);
    }
  } catch (error) {
    const line = error instanceof MintAppTokenError ? error.message : `mint-app-token input: ${error.message}; input=(see the script header); remediation=pass --repo, --permissions and --output with GH_APP_ID/GH_APP_PRIVATE_KEY exported`;
    process.stderr.write(`${line}\n`);
    process.exit(1);
  }
}
