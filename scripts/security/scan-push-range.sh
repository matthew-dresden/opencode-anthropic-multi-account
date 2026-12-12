#!/bin/sh
# The pre-push secret scan, scoped to what the push adds (AzDO 2982, owner
# approved 2026-12-08): the commits the push transfers, against the same
# reviewed baseline (.gitleaks-baseline.json), with --redact. The
# full-history baselined scan stays in CI (.github/workflows/security.yml),
# so a missing local hook cannot skip the gate; range scoping here means
# unrelated tags and branches already carried by a shared clone no longer
# block a push.
#
# Reads git's pre-push stdin: "<local_ref> <local_sha> <remote_ref>
# <remote_sha>" per ref update. Deletions (an all-zeros local sha) transfer
# no content and are skipped.
#
# The scan range is the union over the pushed refs of what each transfers:
#   - an update (a known remote sha): the commits between the remote's sha
#     and the pushed sha, so commits already on the remote are not rescanned
#     and off-range history (an unrelated tag in a shared clone) is out of
#     scope;
#   - a creation (an all-zeros or unknown remote sha): the commits reachable
#     from the pushed sha minus every ref the push does not carry, so an
#     unrelated ref's findings stay out of scope while genuinely new commits
#     are scanned.
set -eu

top="$(git rev-parse --show-toplevel)"
baseline="$top/.gitleaks-baseline.json"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "scan-push-range: gitleaks is not on PATH. Install it (e.g. 'brew install gitleaks'), then retry." >&2
  exit 1
fi

if [ ! -f "$baseline" ]; then
  echo "scan-push-range: required baseline file is missing: $baseline" >&2
  echo "scan-push-range: refusing to scan without the reviewed baseline; see scripts/security/README.md." >&2
  exit 1
fi

push_input=$(cat)

tips=""
pushed_refs=""
while read -r local_ref local_sha remote_ref remote_sha; do
  # A deletion (all-zeros local sha) transfers no content: nothing to scan.
  case "$local_sha" in
    "" | *[!0]*) ;;
    *) continue ;;
  esac
  case "$local_sha" in
    *[!0-9a-f]*)
      echo "scan-push-range: malformed pre-push line: $local_ref $local_sha $remote_ref $remote_sha" >&2
      exit 1
      ;;
  esac
  tips="$tips $local_sha"
  pushed_refs="$pushed_refs $local_ref "
done <<EOF
$push_input
EOF

# Nothing is pushed (or every update is a deletion): nothing to scan.
[ -n "$tips" ] || exit 0

exclusions=""
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_sha" in
    "" | *[!0]*) ;;
    *) continue ;;
  esac
  if [ -n "$remote_sha" ] && git cat-file -e "$remote_sha" 2>/dev/null; then
    # Update: everything the remote already has for this ref is out of scope.
    exclusions="$exclusions $remote_sha"
  else
    # Creation (or an unknown remote base): every ref the push does not carry
    # is already-accepted territory for this clone.
    for ref in $(git for-each-ref --format='%(refname)'); do
      case "$pushed_refs" in
        *" $ref "*) continue ;;
      esac
      exclusions="$exclusions $ref"
    done
  fi
done <<EOF
$push_input
EOF

log_opts="--no-merges"
for sha in $tips; do
  log_opts="$log_opts $sha"
done
for exclusion in $exclusions; do
  log_opts="$log_opts --not $exclusion"
done

exec gitleaks detect --source "$top" --redact --verbose --baseline-path "$baseline" \
  --log-opts="$log_opts"
