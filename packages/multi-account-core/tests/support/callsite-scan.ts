import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Programmatic discovery of every place the shipped sources format an error,
 * write a log/output line, build an Error message, or build an Authorization
 * header value (TypeScript AST over the real source files; no hand-written
 * list of call sites). Each discovered site is routed through the key-material
 * choke point (src/redact.ts) or it is reported as a violation.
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
  /** Every function that IS a log/audit sink wrapper (debugLog, createRequestLog): its body must apply the choke point. */
  sinkWrappers: SinkWrapper[];
  sinkCalls: number;
  errorFormatCandidates: number;
}

export interface ScanOptions {
  /** Repository root; every path in the result is relative to it. */
  root: string;
  /** Source directories to scan, relative to root (see discoverSourceDirs). */
  dirs: readonly string[];
  /** Files that ARE the choke point (relative to root): exempt from the scan. */
  exemptFiles?: readonly string[];
  /** Names of the choke-point functions a site may be routed through. */
  chokeNames: readonly string[];
}

/**
 * Every `src` directory of every workspace package (packages/* and
 * packages/providers/*), found by reading the tree: a package added later is
 * scanned without touching this file.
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
const CREDENTIAL_NAME = /(token|secret|apikey|api_key|authorization|bearer|password|credential|passphrase)/i;
// Names that carry credential words but never carry a credential value.
const NON_SECRET_SUFFIX = /(Url|Endpoint|Path|Count|Type|Ids?|Expires\w*|Expiry|Status|Name|Headers?|Limit\w*|Ttl|Source|Present|Missing|Kind|Scope\w*|Flag|Configured|Reason|Response|Request|Result|Schema|Hint|Label|Mode|Expired|Required|Message|Prefix|Error|Failure\w*|Refresh\w*|Bucket|Lifetime|Window|Format|Param\w*|Length|Valid|Age)$/i;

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

function isSinkCall(text: string): boolean {
  return /^console\.\w+$/.test(text)
    || /(^|\.)app\.log$/.test(text)
    || /(^|\.)(stderr|stdout)\.write$/.test(text)
    || /(^|\.)(response|res|socket|networkSocket|ws)\.(end|write|send|close)$/.test(text);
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

function containsChokeCall(node: ts.Node, choke: ReadonlySet<string>): boolean {
  let found = false;
  const walk = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && choke.has(child.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(child, walk);
  };
  walk(node);
  return found;
}

function delegatesToRoutedFunction(node: ts.Node, routedFunctions: ReadonlySet<string>): boolean {
  let found = false;
  const walk = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && routedFunctions.has(child.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(child, walk);
  };
  walk(node);
  return found;
}

function functionName(node: ts.Node): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.name.text;
  return undefined;
}

function hasBody(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.body !== undefined;
  return ts.isVariableDeclaration(node);
}

function identifierName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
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

  // Functions (by name, across the whole scanned tree) whose body applies the
  // choke point: a sink wrapper may delegate to one of them.
  const routedFunctions = new Set<string>();
  for (const file of files) {
    const collectRouted = (node: ts.Node): void => {
      const name = functionName(node);
      if (name && hasBody(node) && containsChokeCall(node, choke)) routedFunctions.add(name);
      ts.forEachChild(node, collectRouted);
    };
    collectRouted(parse(file));
  }

  for (const file of files) {
    const sf = parse(file);
    const rel = relative(options.root, file);
    if (options.exemptFiles?.includes(rel)) continue;

    const record = (kind: SiteKind, node: ts.Node, routed: boolean): void => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      sites.push({ kind, file: rel, line: line + 1, text: node.getText(sf).replace(/\s+/g, " ").slice(0, 120), routed });
    };

    const isRoutedThroughChoke = (node: ts.Node): boolean => {
      for (let current: ts.Node | undefined = node.parent; current && !ts.isSourceFile(current); current = current.parent) {
        if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && choke.has(current.expression.text)) return true;
        if (ts.isFunctionLike(current) && !ts.isArrowFunction(current)) return false;
      }
      return false;
    };

    // Scope-aware: an identifier is an error binding when its NEAREST
    // declaration is a catch variable or a parameter with an error-style name
    // (a same-named local const or a payload field is not).
    const isErrorBinding = (identifier: ts.Identifier): boolean => {
      const name = identifier.text;
      if (!ERROR_NAME.test(name)) return false;
      for (let cur: ts.Node | undefined = identifier.parent; cur; cur = cur.parent) {
        if (ts.isCatchClause(cur) && cur.variableDeclaration && ts.isIdentifier(cur.variableDeclaration.name) && cur.variableDeclaration.name.text === name) return true;
        if (ts.isFunctionLike(cur) && cur.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return true;
        if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur) || ts.isModuleBlock(cur)) {
          const statements = ts.isCaseClause(cur) || ts.isDefaultClause(cur) ? cur.statements : (cur as ts.Block).statements;
          for (const statement of statements) {
            if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) return false;
          }
        }
      }
      return false;
    };

    const insideSinkOrCtorArgs = (node: ts.Node): boolean => {
      for (let current: ts.Node = node; current.parent && !ts.isSourceFile(current.parent); current = current.parent) {
        const parent = current.parent;
        if (ts.isCallExpression(parent) && parent.arguments.includes(current as ts.Expression) && isSinkCall(calleeText(parent, sf))) return true;
        if (ts.isNewExpression(parent) && parent.arguments?.includes(current as ts.Expression) && isErrorConstructor(calleeText(parent, sf))) return true;
        if (ts.isThrowStatement(parent)) return true;
      }
      return false;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isSinkCall(calleeText(node, sf))) sinkCalls += 1;

      // error-format: stringifying use of an error-named binding.
      if (ts.isIdentifier(node) && isErrorBinding(node)) {
        const parent = node.parent;
        let formatted = false;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ["message", "stack", "cause", "toString"].includes(parent.name.text)) formatted = true;
        else if (ts.isTemplateSpan(parent) && parent.expression === node) formatted = true;
        else if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
          const callee = calleeText(parent, sf);
          if (callee === "String" || callee === "JSON.stringify" || /(^|\.)inspect$/.test(callee) || /^util\.format$/.test(callee) || isSinkCall(callee)) formatted = true;
        } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) formatted = true;
        // A caught value handed straight to the choke point is a routed use.
        if (!formatted && ts.isCallExpression(parent) && parent.arguments.includes(node) && ts.isIdentifier(parent.expression) && choke.has(parent.expression.text)) {
          errorFormatCandidates += 1;
          record("error-format", parent, true);
        }
        if (formatted) {
          errorFormatCandidates += 1;
          record("error-format", parent, isRoutedThroughChoke(node));
        }
      }

      // sink-argument: credential-named / response-body values inside sink or Error-ctor arguments.
      if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && ts.isIdentifier(node))) {
        const name = identifierName(node);
        const isPropertyNameOfAccess = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
        // `tokens.email`: the logged value is the property, not the object it hangs off.
        const isObjectOfAccess = ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
        if (name && !isPropertyNameOfAccess && !isObjectOfAccess && CREDENTIAL_NAME.test(name) && !NON_SECRET_SUFFIX.test(name) && !ts.isPropertyAssignment(node.parent) && insideSinkOrCtorArgs(node)) {
          if (!(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && NON_SECRET_SUFFIX.test(node.parent.name.text))) {
            record("sink-argument", node, isRoutedThroughChoke(node));
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "text" && node.arguments.length === 0 && insideSinkOrCtorArgs(node)) {
        record("sink-argument", node, isRoutedThroughChoke(node));
      }

      // authorization-header: `Bearer ${...}` outside the validated helper.
      if (ts.isTemplateExpression(node) && /^Bearer\s/i.test(node.head.text) && !isEqualityOperand(node)) {
        record("authorization-header", node, isRoutedThroughChoke(node));
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "bearerAuthorization") {
        record("authorization-header", node, true);
      }

      // log-sink: client.app.log(<entry>) must receive an entry that went through the choke point.
      if (ts.isCallExpression(node) && /(^|\.)app\.log$/.test(calleeText(node, sf))) {
        // The entry itself must BE a choke call (e.g. redactValue({...})): a choke call buried in one field would leave the others unscrubbed.
        const routed = node.arguments.length > 0 && node.arguments.every((arg) => ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && choke.has(arg.expression.text));
        record("log-sink", node, routed);
      }

      // sink wrappers: functions that ARE the shared log/audit sink.
      const wrapperName = functionName(node);
      if (wrapperName && SINK_WRAPPER_NAMES.test(wrapperName) && hasBody(node)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        sinkWrappers.push({ name: wrapperName, file: rel, line: line + 1, routed: containsChokeCall(node, choke) || delegatesToRoutedFunction(node, routedFunctions) });
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { files: files.map((f) => relative(options.root, f)), sites, sinkWrappers, sinkCalls, errorFormatCandidates };
}
