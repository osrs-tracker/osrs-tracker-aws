#!/usr/bin/env bash
# Runs the verify checks for the Lambdas a change touches, plus the root checks (Prettier, knip, jscpd, ShellCheck), all
# at once (none waits for or stops at another's failure). Then prints each failed check's log and a summary line per
# check. Exits 1 when any check failed. Run from the checkout's root.
#
#   verify.sh                 checks what `git diff --cached` touches (before a commit)
#   verify.sh --all-changes   adds unstaged changes (verifying without a commit)
set -u
# Plain output: the logs are read by Claude, not a terminal
export NO_COLOR=1 FORCE_COLOR=0

# Every Lambda folder; lambda/shared is code they bundle, not a Lambda
lambdas=()
for dir in lambda/*/; do
  dir=${dir%/}
  [ -f "$dir/package.json" ] && [ "$dir" != lambda/shared ] && lambdas+=("${dir#lambda/}")
done

changed=$(git diff --cached --name-only)
if [ "${1:-}" = --all-changes ]; then
  changed+=$'\n'$(git diff --name-only)
fi

# Each check: a name, the folder it runs in and its command
names=() dirs=() commands=() summary=()
add() { names+=("$1") dirs+=("$2") commands+=("$3"); }

add prettier . 'npm run prettier:ci'
# Whole-workspace checks, as CI's root job: every change can add an unused export or a copy of another Lambda's code
add knip . 'npm run knip'
add jscpd . 'npm run jscpd'
# A system binary, not an npm package: where it isn't installed, only CI runs it
if command -v shellcheck >/dev/null; then
  add shellcheck . 'shellcheck infra/*.sh .claude/hooks/*.sh .claude/skills/*/*.sh'
else
  summary+=('skipped shellcheck: not installed, so only CI runs it')
fi

for lambda in "${lambdas[@]}"; do
  # every Lambda bundles lambda/shared, extends lambda/tsconfig.lambda.json and installs from the root workspace, as in
  # CI
  if grep -qE "^(lambda/(($lambda|shared)/|tsconfig\.lambda\.json$)|package(-lock)?\.json$)" <<<"$changed"; then
    dir=lambda/$lambda
    add "$lambda lint" "$dir" 'npm run lint'
    # esbuild doesn't type-check; this also checks the shared files the Lambda imports
    add "$lambda types" "$dir" 'npx tsc --noEmit -p .'
    add "$lambda build" "$dir" 'npm run build'
    compgen -G "$dir/vitest.config.*" > /dev/null && add "$lambda test" "$dir" 'npx vitest run'
  fi
done

# A worktree has no node_modules of its own, and would otherwise resolve the main checkout's (with its workspace links).
# npm writes .package-lock.json at the end of an install, so this also installs after an interrupted one, or when the
# folder holds only a tool's cache
if [ ! -f node_modules/.package-lock.json ]; then
  echo "npm ci"
  npm ci --no-audit --no-fund >/dev/null || { echo "npm ci failed"; exit 1; }
fi

out=$(mktemp -d)
for i in "${!names[@]}"; do
  (
    start=$SECONDS
    cd "${dirs[$i]}" && bash -c "${commands[$i]}" >"$out/$i.log" 2>&1
    echo "$? $((SECONDS - start))" >"$out/$i.status"
  ) &
done
wait

failed=0
for i in "${!names[@]}"; do
  read -r code secs <"$out/$i.status"
  line="${names[$i]} (${secs}s): ${dirs[$i]}: ${commands[$i]}"
  if [ "$code" -eq 0 ]; then
    summary+=("passed  $line")
  else
    failed=1
    summary+=("FAILED  $line")
    echo "=== ${names[$i]} failed: ${dirs[$i]}: ${commands[$i]}"
    if [ "$(wc -l <"$out/$i.log")" -gt 60 ]; then
      echo "(last 60 lines; full log: $out/$i.log)"
      tail -n 60 "$out/$i.log"
    else
      cat "$out/$i.log"
    fi
    echo
  fi
done

echo '=== Summary'
printf '%s\n' "${summary[@]}"
# Keep the logs a failure points to
[ "$failed" -eq 0 ] && rm -rf "$out"
exit "$failed"
