---
"@kyoli-gam/core": patch
"@kyoli-gam/gateway": patch
"@kyoli-gam/cli": patch
"opencode-multi-account-core": patch
"opencode-anthropic-multi-account": patch
"opencode-codex-multi-account": patch
---

Fix: the raw-parse-message doctrine lands repo-wide - error surfaces name path, cause-class, remediation; raw parse-message fragments of file content never reach a surface

JSON.parse failures were still handing V8's raw error message to error surfaces at five file-content sites and one credential-bearing response site. V8 parse errors quote a window of the input verbatim, so any `${error.message}` carries file content into logs/stderr - whatever that file later holds (file content drifts toward secrets; the surface cannot know tomorrow's schema). The plugin config (load and one-field update), the pool/chain config, the OpenCode account-import source, and the OAuth override file now fail with the fragment-free form: path + cause-class ("not valid JSON") + the sanitized parse position + the remediation. `opencode install` no longer lets a raw SyntaxError escape from a malformed opencode.json or auth.json - the auth file is credential-bearing, and the escaped parser message quoted a window of its content - those now fail typed with the same fragment-free form. The Anthropic token endpoint's invalid-JSON error no longer echoes the response body (`body=`/`details=`) - a malformed token response can carry credential material - and names url + cause-class + position + remediation instead. The parse-position extraction everywhere is now tail-anchored to V8's message-final "at position N (line L column C)" so payload digits the parser echoes verbatim (a file reading "position 4242" near the corruption) can never masquerade as a parser position; the helper lives in the new dependency-free `parse-error.ts` in multi-account-core and is byte-consistently mirrored in cli and anthropic-multi-account (no dependency between the packages). fs errno strings (ENOENT/EACCES) keep their interpolations - they name no file content. Deliberate provider-message FIELD extraction (e.g. the 429 enricher) is unchanged.
