import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Discovery of call sites in the `src` directory of the packages under
 * packages/* and packages/providers/* (see discoverSourceDirs for what is not
 * read), by walking the TypeScript syntax tree of the real source files (there
 * is no hand-written list of call sites). Detection is syntax-tree based,
 * with name matching in these places: ERROR_NAME (parameter names treated as
 * caught errors), LOG_LIKE (the callee-text pattern for log-like calls),
 * CREDENTIAL_NAME with NON_SECRET_SUFFIX (credential-named values), the
 * choke-point names (a choke call is matched by the callee's identifier text),
 * AUTH_HEADER (header names), and the sink-wrapper names debugLog and
 * createRequestLog. It looks for:
 *   - a caught error read as .message / .stack / .cause / .toString, or put in
 *     a template, a `+`, a joined array, String(), JSON.stringify, inspect,
 *     util.format or .concat. A caught error is a catch-clause binding (its
 *     name is not matched; destructured too), a `.catch` / `.then` rejection callback
 *     parameter, or a parameter whose name matches ERROR_NAME (e / err /
 *     error / cause / reason / *Error / *Err); seen through `as`, `!`,
 *     parentheses and `?.`.
 *   - a caught error passed as an argument to a log-like callee (a callee
 *     whose text matches LOG_LIKE) or to an output callee (isOutputCallee).
 *   - inside the arguments of an output call (console.*, *.app.log, stream and
 *     socket writes, sendWebSocketError, writeUpgradeError, jsonResponse) or
 *     `new Response(...)`: a `.message` / `.stack` / `.detail` read and a
 *     zero-argument `.text()` call (also reported inside `new Error(...)` /
 *     `new XError(...)` and a `throw`); and a credential-named value
 *     (CREDENTIAL_NAME, minus NON_SECRET_SUFFIX) inside an output call other
 *     than jsonResponse, a `new Error(...)` / `new XError(...)` or a `throw`.
 *     The credential-named rule is NOT applied inside jsonResponse(...) or
 *     new Response(...).
 *   - an Authorization value: a `Bearer` template, `+`, array join or concat
 *     outside a choke call, and a raw value set into an authorization /
 *     proxy-authorization / x-api-key header.
 *   - a `*.app.log(...)` argument that is not itself a choke call, and a
 *     debugLog / createRequestLog wrapper with a parameter use that is not
 *     scrubbed.
 * A site is routed when it sits inside a call to an identifier named like a
 * choke-point function (src/redact.ts CHOKE_POINT_EXPORTS, plus any routed
 * names the caller extends the set with - today the gateway's timing-safe
 * bearer comparison helper, trusted and pinned by
 * tests/callsite-routing.test.ts) within the same
 * non-arrow function; otherwise it is reported. A member call such as
 * `redact.scrub(x)` is not recognised as a choke call (reported unrouted, probed).
 * What it does NOT see (probed and missed): a caught error nested in an object
 * literal passed to a logger, Response.json or new Response(JSON.stringify(...));
 * an array spread; `const { message } = error`; a `.message` read through an
 * alias variable (`const alias = error`) inside `new Error(...)` (probed: not
 * reported); a helper with a non-error-named parameter; a secret that flows
 * through a variable with an arbitrary name into a message; a value formatted
 * in a function other than the one holding the caught binding. It trusts the
 * choke-point NAME: a locally defined no-op `scrub` counts as routed (probed).
 */

export type SiteKind =
  | "error-format" // a caught/err-named value stringified (.message/.stack/String()/template/JSON.stringify/.cause)
  | "sink-argument" // a credential-named or response-body value inside a log/output/Error-constructor argument
  | "authorization-header" // a `Bearer ...` value built outside the validated helper
  | "log-sink"; // client.app.log(...) whose entry did not pass through the choke point

export interface Site {
  kind: SiteKind;
  file: string;
  line: number;
  text: string;
  routed: boolean;
}

export interface SinkWrapper {
  name: string;
  file: string;
  line: number;
  routed: boolean;
}

export interface ScanResult {
  files: string[];
  sites: Site[];
  /** The functions that are a log/audit sink wrapper (debugLog, createRequestLog): the body must apply the choke point. */
  sinkWrappers: SinkWrapper[];
  sinkCalls: number;
  errorFormatCandidates: number;
}

export interface ScanOptions {
  /** Repository root; the paths in the result are relative to it. */
  root: string;
  /** Source directories to scan, relative to root (see discoverSourceDirs). */
  dirs: readonly string[];
  /** Files that ARE the choke point (relative to root): exempt from the scan. */
  exemptFiles?: readonly string[];
  /** Names of the choke-point functions a site may be routed through. */
  chokeNames: readonly string[];
}

/**
 * The `src` directory of the packages under packages/* and
 * packages/providers/*, found by reading the tree: a package added under
 * those two globs is scanned without touching this file. Not read: the
 * `apps/*` glob that pnpm-workspace.yaml also lists (no apps/ directory exists
 * today), and the directories of a package other than its `src`.
 */
export function discoverSourceDirs(root: string): string[] {
  const dirs: string[] = [];
  const packagesDir = join(root, "packages");
  const visitPackageDir = (dir: string): void => {
    const src = join(dir, "src");
    if (existsSync(src) && statSync(src).isDirectory()) dirs.push(relative(root, src));
  };
  for (const entry of readdirSync(packagesDir)) {
    const dir = join(packagesDir, entry);
    if (!statSync(dir).isDirectory()) continue;
    if (entry === "providers") {
      for (const provider of readdirSync(dir)) {
        const providerDir = join(dir, provider);
        if (statSync(providerDir).isDirectory()) visitPackageDir(providerDir);
      }
    } else {
      visitPackageDir(dir);
    }
  }
  return dirs.sort();
}

const ERROR_NAME = /^(e|err|error|cause|reason|\w+Error|\w+Err)$/;
// Callees that write somewhere an operator or a client can read.
const LOG_LIKE = /log|warn|debug|info|trace|print|emit/i;
const CREDENTIAL_NAME = /(token|secret|apikey|api_key|authorization|bearer|password|credential|passphrase)/i;
// Names that carry credential words but are not treated as a credential value.
const NON_SECRET_SUFFIX = /(Url|Endpoint|Path|Count|Type|Ids?|Expires\w*|Expiry|Status|Name|Headers?|Limit\w*|Ttl|Source|Present|Missing|Kind|Scope\w*|Flag|Configured|Reason|Response|Request|Result|Schema|Hint|Label|Mode|Expired|Required|Message|Prefix|Error|Failure\w*|Refresh\w*|Bucket|Lifetime|Window|Format|Param\w*|Length|Valid|Age)$/i;
const AUTH_HEADER = /^(authorization|proxy-authorization|x-api-key)$/i;

function listSources(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      listSources(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
}

export function discoverSourceFiles(root: string, dirs: readonly string[]): string[] {
  const files: string[] = [];
  for (const dir of dirs) listSources(join(root, dir), files);
  return files.sort();
}

function calleeText(call: ts.CallExpression | ts.NewExpression, sf: ts.SourceFile): string {
  return call.expression.getText(sf).replace(/\s+/g, "");
}

function isChokeCall(node: ts.Node, choke: ReadonlySet<string>): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && choke.has(node.expression.text);
}

// Where output goes to a reader: a log line, a stream, a client response, a WebSocket error frame.
function isOutputCallee(text: string): boolean {
  return /^console\.\w+$/.test(text)
    || /(^|\.)app\.log$/.test(text)
    || /(^|\.)(stderr|stdout)\.write$/.test(text)
    || /(^|\.)(response|res|socket|networkSocket|ws)\.(end|write|send|close)$/.test(text)
    || /(^|\.)(sendWebSocketError|writeUpgradeError|jsonResponse)$/.test(text);
}

function isLogLikeCallee(text: string): boolean {
  return LOG_LIKE.test(text);
}

function isErrorConstructor(text: string): boolean {
  return /(^|\.)(Error|\w+Error)$/.test(text);
}

// `header === `Bearer ${expected}`` COMPARES an inbound header; it builds no outbound value.
function isEqualityOperand(node: ts.Node): boolean {
  const parent = node.parent;
  return ts.isBinaryExpression(parent)
    && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind);
}

const SINK_WRAPPER_NAMES = /^(debugLog|createRequestLog)$/;

function isTransparent(node: ts.Node): boolean {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);
}

// The expression an identifier effectively is: `(error as Error)!` -> the outermost wrapper.
function effectiveExpression(node: ts.Node): ts.Node {
  let top = node;
  while (top.parent && isTransparent(top.parent)) top = top.parent;
  return top;
}

function bindsName(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  return pattern.elements.some((element) => !ts.isOmittedExpression(element) && bindsName(element.name, name));
}

function isRejectionCallback(fn: ts.Node): boolean {
  const parent = fn.parent;
  if (!parent || !ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression)) return false;
  const method = parent.expression.name.text;
  return (method === "catch" && parent.arguments[0] === fn) || (method === "then" && parent.arguments[1] === fn);
}

function functionName(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.name.text;
  return undefined;
}

function functionBody(node: ts.Node): ts.Node | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.body;
  if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.initializer.body;
  return undefined;
}

function functionParameters(node: ts.Node): readonly ts.ParameterDeclaration[] {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.parameters;
  if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.initializer.parameters;
  return [];
}

function identifierName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

// A parameter reference a sink wrapper may keep: inside a choke call, used as
// a handle (`client.app.log(...)`: the object of a call chain), or passed to a
// function that is itself routed.
function isRoutedParameterUse(reference: ts.Identifier, choke: ReadonlySet<string>, routedFunctions: ReadonlySet<string>): boolean {
  for (let current: ts.Node | undefined = reference.parent; current; current = current.parent) {
    if (isChokeCall(current, choke)) return true;
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && routedFunctions.has(current.expression.text)) return true;
  }
  let chain: ts.Node = reference;
  while (chain.parent && ts.isPropertyAccessExpression(chain.parent) && chain.parent.expression === chain) chain = chain.parent;
  return chain !== reference && !!chain.parent && ts.isCallExpression(chain.parent) && chain.parent.expression === chain;
}

function everyParameterUseRouted(fn: ts.Node, choke: ReadonlySet<string>, routedFunctions: ReadonlySet<string>): boolean {
  const body = functionBody(fn);
  if (!body) return false;
  const names = new Set<string>();
  const collect = (pattern: ts.BindingName): void => {
    if (ts.isIdentifier(pattern)) names.add(pattern.text);
    else for (const element of pattern.elements) if (!ts.isOmittedExpression(element)) collect(element.name);
  };
  for (const parameter of functionParameters(fn)) collect(parameter.name);
  let routed = true;
  const walk = (node: ts.Node): void => {
    if (!routed) return;
    if (ts.isIdentifier(node) && names.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) {
      if (!isRoutedParameterUse(node, choke, routedFunctions)) routed = false;
    }
    ts.forEachChild(node, walk);
  };
  walk(body);
  return routed;
}

export function scanSources(options: ScanOptions): ScanResult {
  const files = discoverSourceFiles(options.root, options.dirs);
  const choke = new Set(options.chokeNames);
  const sites: Site[] = [];
  const sinkWrappers: SinkWrapper[] = [];
  let sinkCalls = 0;
  let errorFormatCandidates = 0;

  const parse = (file: string): ts.SourceFile =>
    ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.ESNext, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const parsed = new Map(files.map((file) => [file, parse(file)] as const));

  // Functions (by name, across the scanned files) that apply the choke
  // point to the uses of their parameters: a sink wrapper may delegate to one
  // of them. Iterated for at most three passes, so a wrapper may delegate to a
  // wrapper, but a long delegation chain can be reported as unrouted (a false
  // positive: probed, with the helpers declared after the wrapper, a chain of
  // three helpers was routed and a chain of four was not).
  const routedFunctions = new Set<string>();
  for (let pass = 0; pass < 3; pass += 1) {
    const before = routedFunctions.size;
    for (const sf of parsed.values()) {
      const collectRouted = (node: ts.Node): void => {
        const name = functionName(node);
        if (name && functionBody(node) && everyParameterUseRouted(node, choke, routedFunctions)) {
          const body = functionBody(node)!;
          let usesChoke = false;
          const find = (child: ts.Node): void => {
            if (isChokeCall(child, choke) || (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && routedFunctions.has(child.expression.text))) usesChoke = true;
            else ts.forEachChild(child, find);
          };
          find(body);
          if (usesChoke) routedFunctions.add(name);
        }
        ts.forEachChild(node, collectRouted);
      };
      collectRouted(sf);
    }
    if (routedFunctions.size === before) break;
  }

  for (const file of files) {
    const sf = parsed.get(file)!;
    const rel = relative(options.root, file);
    if (options.exemptFiles?.includes(rel)) continue;

    const record = (kind: SiteKind, node: ts.Node, routed: boolean): void => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      sites.push({ kind, file: rel, line: line + 1, text: node.getText(sf).replace(/\s+/g, " ").slice(0, 120), routed });
    };

    const isRoutedThroughChoke = (node: ts.Node): boolean => {
      for (let current: ts.Node | undefined = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
        if (isChokeCall(current, choke)) return true;
        if (ts.isFunctionLike(current) && !ts.isArrowFunction(current)) return false;
      }
      return false;
    };

    // Syntax-tree based, with a name match for parameters (ERROR_NAME): an
    // identifier is an error binding when its nearest declaration is a
    // catch-clause binding (its name is not matched; destructured or not), a
    // parameter of a `.catch` / `.then(_, onRejected)` callback (its name is not
    // matched), or a parameter with an error-style name. A same-named local const
    // or payload field shadows it and is not.
    const isErrorBinding = (identifier: ts.Identifier): boolean => {
      const name = identifier.text;
      for (let cur: ts.Node | undefined = identifier.parent; cur; cur = cur.parent) {
        if (ts.isCatchClause(cur) && cur.variableDeclaration && bindsName(cur.variableDeclaration.name, name)) return true;
        if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindsName(p.name, name))) return isRejectionCallback(cur) || ERROR_NAME.test(name);
        if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur) || ts.isModuleBlock(cur)) {
          const statements = ts.isCaseClause(cur) || ts.isDefaultClause(cur) ? cur.statements : (cur as ts.Block).statements;
          for (const statement of statements) {
            if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((d) => bindsName(d.name, name))) return false;
          }
        }
      }
      return false;
    };

    // `credentialValues`: the credential-named rule skips client RESPONSES (the runner credential API returns an access token on purpose).
    const insideOutputArgs = (node: ts.Node, includeErrorConstructors: boolean, credentialValues = false): boolean => {
      for (let current: ts.Node = node; current.parent && !ts.isSourceFile(current.parent); current = current.parent) {
        const parent = current.parent;
        if (ts.isCallExpression(parent) && parent.arguments.includes(current as ts.Expression) && isOutputCallee(calleeText(parent, sf))
          && !(credentialValues && /(^|\.)jsonResponse$/.test(calleeText(parent, sf)))) return true;
        if (ts.isNewExpression(parent) && parent.arguments?.includes(current as ts.Expression)) {
          const callee = calleeText(parent, sf);
          if ((callee === "Response" && !credentialValues) || (includeErrorConstructors && isErrorConstructor(callee))) return true;
        }
        if (includeErrorConstructors && ts.isThrowStatement(parent)) return true;
      }
      return false;
    };

    const isJoinOrConcatReceiver = (array: ts.Node): boolean =>
      !!array.parent && ts.isPropertyAccessExpression(array.parent) && array.parent.expression === array && array.parent.name.text === "join";

    const visit = (node: ts.Node): void => {
      if ((ts.isCallExpression(node) && isOutputCallee(calleeText(node, sf))) || (ts.isNewExpression(node) && calleeText(node, sf) === "Response")) sinkCalls += 1;

      // error-format: a stringifying use of a caught value, and a raw hand-off to a log-like call.
      if (ts.isIdentifier(node) && isErrorBinding(node)) {
        const top = effectiveExpression(node);
        const parent = top.parent;
        let formatted = false;
        if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === top) {
          const member = ts.isPropertyAccessExpression(parent) ? parent.name.text : ts.isStringLiteralLike(parent.argumentExpression) ? parent.argumentExpression.text : "";
          if (["message", "stack", "cause", "toString"].includes(member)) formatted = true;
        } else if (ts.isTemplateSpan(parent) && parent.expression === top) formatted = true;
        else if (ts.isCallExpression(parent) && parent.arguments.includes(top as ts.Expression)) {
          const callee = calleeText(parent, sf);
          if (callee === "String" || callee === "JSON.stringify" || /(^|\.)inspect$/.test(callee) || /^util\.format$/.test(callee) || /\.concat$/.test(callee) || isLogLikeCallee(callee) || isOutputCallee(callee)) formatted = true;
        } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) formatted = true;
        else if (ts.isArrayLiteralExpression(parent) && isJoinOrConcatReceiver(parent)) formatted = true;
        if (!formatted && ts.isCallExpression(parent) && parent.arguments.includes(top as ts.Expression) && isChokeCall(parent, choke)) {
          // A caught value handed straight to the choke point is a routed use.
          errorFormatCandidates += 1;
          record("error-format", parent, true);
        }
        if (formatted) {
          errorFormatCandidates += 1;
          record("error-format", parent, isRoutedThroughChoke(top));
        }
      }

      // sink-argument: credential-named values, response bodies and `.message`/`.stack` of an object inside output arguments.
      if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && ts.isIdentifier(node))) {
        const name = identifierName(node);
        const isPropertyNameOfAccess = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        // `tokens.email`: the logged value is the property, not the object it hangs off.
        const isObjectOfAccess = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
        if (name && !isPropertyNameOfAccess && !isObjectOfAccess && CREDENTIAL_NAME.test(name) && !NON_SECRET_SUFFIX.test(name) && !ts.isPropertyAssignment(node.parent) && insideOutputArgs(node, true, true)) {
          if (!(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && NON_SECRET_SUFFIX.test(node.parent.name.text))) {
            record("sink-argument", node, isRoutedThroughChoke(node));
          }
        }
        if (ts.isPropertyAccessExpression(node) && ["message", "stack", "detail"].includes(node.name.text) && insideOutputArgs(node, false)) {
          record("sink-argument", node, isRoutedThroughChoke(node));
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "text" && node.arguments.length === 0 && insideOutputArgs(node, true)) {
        record("sink-argument", node, isRoutedThroughChoke(node));
      }

      // authorization-header: a Bearer value built outside the validated helper.
      const bearerLiteral = (candidate: ts.Node): boolean => ts.isStringLiteralLike(candidate) && /^Bearer(\s|$)/i.test(candidate.text);
      if (ts.isTemplateExpression(node) && /^Bearer(\s|$)/i.test(node.head.text) && !isEqualityOperand(node)) {
        record("authorization-header", node, isRoutedThroughChoke(node));
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (bearerLiteral(node.left) || bearerLiteral(node.right)) && !isEqualityOperand(node)) {
        record("authorization-header", node, isRoutedThroughChoke(node));
      }
      if (ts.isArrayLiteralExpression(node) && isJoinOrConcatReceiver(node) && node.elements.length > 0 && bearerLiteral(node.elements[0]!)) {
        record("authorization-header", node, isRoutedThroughChoke(node));
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "concat" && bearerLiteral(node.expression.expression)) {
        record("authorization-header", node, isRoutedThroughChoke(node));
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "bearerAuthorization") {
        record("authorization-header", node, true);
      }

      // authorization-header: a raw value written into an Authorization / x-api-key header.
      const headerValueOk = (value: ts.Expression): boolean =>
        ts.isStringLiteralLike(value) || (ts.isIdentifier(value) && value.text === "undefined") || isChokeCall(value, choke);
      const flagHeaderValue = (value: ts.Expression): void => {
        if (!headerValueOk(value)) record("authorization-header", value, false);
      };
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["set", "append"].includes(node.expression.name.text)
        && node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[0]!) && AUTH_HEADER.test((node.arguments[0] as ts.StringLiteralLike).text)) {
        flagHeaderValue(node.arguments[1]!);
      }
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && AUTH_HEADER.test(node.name.text)) {
        flagHeaderValue(node.initializer);
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = node.left;
        const key = ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression.text
          : ts.isPropertyAccessExpression(target) ? target.name.text : undefined;
        if (key !== undefined && AUTH_HEADER.test(key)) flagHeaderValue(node.right);
      }

      // log-sink: client.app.log(<entry>) must receive an entry that went through the choke point.
      if (ts.isCallExpression(node) && /(^|\.)app\.log$/.test(calleeText(node, sf))) {
        // The entry itself must BE a choke call (e.g. redactValue({...})): a choke call buried in one field would leave the others unscrubbed.
        const routed = node.arguments.length > 0 && node.arguments.every((arg) => isChokeCall(arg, choke));
        record("log-sink", node, routed);
      }

      // sink wrappers: functions that are the shared log/audit sink. A use of a
      // parameter must be scrubbed (or be the sink handle).
      const wrapperName = functionName(node);
      if (wrapperName && SINK_WRAPPER_NAMES.test(wrapperName) && functionBody(node)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        sinkWrappers.push({ name: wrapperName, file: rel, line: line + 1, routed: everyParameterUseRouted(node, choke, routedFunctions) });
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { files: files.map((f) => relative(options.root, f)), sites, sinkWrappers, sinkCalls, errorFormatCandidates };
}
