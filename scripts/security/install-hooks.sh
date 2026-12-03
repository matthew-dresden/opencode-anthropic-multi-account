#!/bin/sh
# Installs the repo git hooks (githooks/) and verifies gitleaks is available.
# House rule: no secret-shaped material (real, test, or synthetic) in code or
# history, ever.
set -e

# The hooks plane is a development concern. Inside npm install/publish the
# tree is a packed or cloned copy without a .git directory, and demanding
# gitleaks there makes every consumer bootstrap a scanner it does not
# need. Install the hooks only in the dev checkout context.
if [ ! -d .git ]; then
  echo "install-hooks: no .git directory (the packed/install context); the hooks plane is skipped"
  exit 0
fi

if ! command -v gitleaks >/dev/null 2>&1; then
  cat >&2 <<'MSG'
ERROR: gitleaks is not on PATH. Install it before installing hooks:
  macOS: brew install gitleaks
  Linux: see https://github.com/gitleaks/gitleaks#installing
MSG
  exit 1
fi

git config core.hooksPath githooks
echo "Hooks installed (core.hooksPath=githooks); gitleaks $(gitleaks version) detected."
