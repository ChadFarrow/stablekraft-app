#!/usr/bin/env bash
# The review gate's checks for stablekraft-app (vibe-kit skills/review-gate/SKILL.md).
#
#   bash checks.sh            # from the repo root (or a worktree's root)
#
# The gate runs the copy of this file on origin/main, from the job folder, with
# the worktree as the current directory — so nothing here may find a file
# relative to $0. Every path is relative to the current directory. CI runs it
# too (.github/workflows/ci.yml), after `npm ci` and `prisma generate`.
#
# Set up a new worktree once (these download, so this file never runs them):
#   npm ci            # also runs `prisma generate` through @prisma/client
#   npx prisma generate   # again after every change to prisma/schema.prisma
#
# What it runs, in order, and why each is here:
#   1. deps       Node 24 (production runs node:24-alpine, and the relay sockets'
#                 behaviour is Node's undici); node_modules matches
#                 package-lock.json; the generated Prisma client was generated
#                 from this prisma/schema.prisma. A stale install or client
#                 typechecks and tests against old code. Refuses with the
#                 command that fixes it; never installs or generates.
#   2. prisma     prisma validate on the schema, against a dead loopback
#                 DATABASE_URL: it connects to nothing.
#   3. typecheck  npm run typecheck (tsc --noEmit), with its tsbuildinfo in a
#                 temp folder, so every run is a full check and the worktree is
#                 not written.
#   4. test       npm run test:all (node:test + tsx over lib/*.test.ts and
#                 lib/*/*.test.ts). FAILS when a tracked test file sits where
#                 those two globs do not reach, when no test ran, and on any
#                 skip, todo or cancel but the one below.
#   5. blob-cache npm run test:blob-cache (scripts/test-audio-blob-cache.ts):
#                 the Android blob prefetch. test:all does not reach scripts/.
#   6. lint       next lint with --max-warnings 38 and --no-cache (the cache
#                 does not notice a plugin upgrade; see CLAUDE.md).
# Steps 2-6 run side by side and all run even when one fails, so one gate round shows every failure. Each prints
# its output when it and the steps before it are done.
#
# The one allowed skip: lib/feed-fetch.test.ts asks the real resolver for
# 127.0.0.1.nip.io and skips "no DNS for nip.io here" without DNS. Where DNS is
# blocked (below), that test must not PASS: if it did, a lookup got out. (A
# branch older than the test, 2026-11-24, does not have it, and that is fine.)
#
# The --max-warnings 38 is a RATCHET, not a target. CI used to run a bare
# `npx next lint`, which exits 0 no matter how many warnings it prints — so CI
# was green with 80 of them and could not catch a new one. The count is pinned:
# any added warning fails, and the number only ever goes down. The ones that
# remain are all `react-hooks/exhaustive-deps`, left deliberately: a wrong
# dependency array is not a style problem but a render loop or a stale closure,
# and each needs its own judgment with the app running, not a bulk edit. Lower
# this number as they go (37 remained on 2026-11-28).
#
# What it leaves out (each is named again in the PR that added this file):
#   - next build: next/font/google fetches the fonts at build time, it takes
#     minutes and writes .next, and it collides with a running dev server.
#     Railway builds the Docker image after each merge to main.
#   - every e2e:* script and the lib/*.browser-probe.mjs probes: each needs a
#     running app and Chrome, and some a local relay or a database. They stay
#     the builder's rule 10 test, recorded in the job's notes.md.
#   - check:conformance: it runs the suite in ../PC20-Nostr, another repo.
#   - migrations against the schema (prisma migrate diff): it needs a shadow
#     database. Railway runs no migration on deploy (CLAUDE.md).
#   - check-env, the perf:* and db:* scripts, test-rss-parser, test-add-playlist
#     and the rest of scripts/: env files, a database, production or the network.
#   - npm audit: it asks the registry. deps-check.mjs runs it every week.
#
# No network: on macOS every step runs under `sandbox-exec` with outbound
# traffic denied except to localhost, and DNS denied too (the mDNSResponder
# socket: getaddrinfo goes through it, not through an IP rule). So a check that
# starts to reach the internet FAILS here instead of passing on a good day.
# Elsewhere (the Linux sandbox, CI), or when sandbox-exec refuses to start (a
# shell that is already sandboxed), the steps run as they are, and the summary
# says so.
#
# No secrets, no production: the gate passes the agent's environment through,
# and .env.local in a checkout points DATABASE_URL at PRODUCTION. This file
# unsets every secret and mode switch the code reads, and sets DATABASE_URL to
# a dead loopback address. A variable that is set beats every env file (Prisma,
# dotenv and @next/env never overwrite one).
#
# Exit 0: every step passed. Exit 1: a step failed, or the folder is not ready.

set -u

export TZ=UTC
export NO_UPDATE_NOTIFIER=1 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
export NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1

unset NODE_ENV PORT VERCEL AWS_LAMBDA_FUNCTION_NAME CHROME_PATH WALLET_ROWS PC20_NOSTR_DIR \
  ENABLE_SERVER_SIDE_FETCH NEXT_DIST_DIR TEST_DATABASE_URL DIRECT_URL SHADOW_DATABASE_URL
for v in $(compgen -v | grep -E '^(ADMIN_|SESSION_|DATABASE_|PODCAST_?INDEX_|BOOSTBOX_|CORS_|PROXY_|RATE_LIMIT_|SHARED_FAVORITES_|FEED_FETCH_|NEXT_PUBLIC_|RAILWAY_|PROBE_|NWC|NOSTR_|PG)'); do
  unset "$v"
done
export DATABASE_URL='postgresql://checks:checks@127.0.0.1:9/checks'

if [ ! -f package.json ] || ! grep -q '"name": "podcast-music-site"' package.json || [ ! -f prisma/schema.prisma ]; then
  echo "checks.sh: run me from the stablekraft-app repo root (cwd is $(pwd))."
  exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/sk-checks.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
# Ctrl-C reaches the steps too: they are in this script's process group.

# The mDNSResponder rule must come first: with it last, the localhost allow
# stops matching and every test server on 127.0.0.1 gets EPERM (measured
# 2026-11-28 on macOS 27).
NO_NET='(version 1)(allow default)(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))'
if [ "$(uname -s)" = Darwin ] && [ -x /usr/bin/sandbox-exec ] && /usr/bin/sandbox-exec -p "$NO_NET" /usr/bin/true 2>/dev/null; then
  net="blocked (sandbox-exec: localhost only, no DNS)"
  blocked=1
  run() { /usr/bin/sandbox-exec -p "$NO_NET" "$@"; }
elif [ "$(uname -s)" = Darwin ]; then
  # A process already inside a sandbox cannot start another one.
  net="NOT blocked: sandbox-exec is missing or refused (already sandboxed?)"
  blocked=0
  run() { "$@"; }
else
  net="NOT blocked on $(uname -s): no sandbox-exec"
  blocked=0
  run() { "$@"; }
fi

names=() results=() secs=() logs=() pids=() started=()
begin() { # begin <name> <command...>: run it in the background, its output in its own log
  local name=$1; shift
  local log="$tmp/$name.log"
  { local t0=$SECONDS rc
    run "$@" >"$log" 2>&1 < /dev/null
    rc=$?
    echo $((SECONDS - t0)) >"$tmp/$name.secs"
    exit $rc; } &
  started+=("$name") pids+=($!)
}
finish() { # wait for every step that began, and show them in the order that they began
  local i rc name
  for i in "${!started[@]}"; do
    name=${started[$i]}
    echo "=== $name" # before the wait: a run that the time limit stops then still names the step that hung
    wait "${pids[$i]}"; rc=$?
    cat "$tmp/$name.log"
    names+=("$name") secs+=("$(cat "$tmp/$name.secs" 2>/dev/null || echo '?')") logs+=("$tmp/$name.log")
    if [ $rc -eq 0 ]; then results+=(PASS); else results+=("FAIL (exit $rc)"); fi
    echo
  done
  started=() pids=()
}

summary() {
  local i failed=0
  for i in "${!names[@]}"; do
    case ${results[$i]} in
      PASS) ;;
      *) failed=1
         # node:test lists every failure again under "failing tests"; any other
         # step's error is at its end.
         if grep -q '^✖ failing tests:' "${logs[$i]}"; then
           echo "--- failing tests in ${names[$i]} ---"
           sed -n '/^✖ failing tests:/,$p' "${logs[$i]}" | head -n 60
         else
           echo "--- last lines of ${names[$i]} ---"
           tail -n 25 "${logs[$i]}"
         fi
         echo ;;
    esac
  done
  echo "=== checks.sh summary (network: $net)"
  for i in "${!names[@]}"; do
    printf '%-10s %-14s %4ss\n' "${names[$i]}" "${results[$i]}" "${secs[$i]}"
  done
  echo "total ${SECONDS}s"
  if [ $failed -eq 0 ]; then echo "CHECKS: PASS"; else echo "CHECKS: FAIL"; fi
  return $failed
}

# ---- helper scripts, written to the temp folder ------------------------------

# Node 24; every package the lockfile installs is in node_modules at the locked
# version, and nothing installed is missing from the lockfile (optional packages
# the lockfile names for other platforms are not installed, so only what npm
# installed is compared both ways); the Prisma client in node_modules was
# generated from this schema (prisma generate copies the schema beside it).
cat >"$tmp/deps.js" <<'JS'
const fs = require("node:fs");
const bad = [];
const major = Number(process.versions.node.split(".")[0]);
if (major !== 24) bad.push(`Node ${process.version}: production runs node:24-alpine and package.json wants ^24.22.1. Use Node 24.`);
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")).packages; } catch { return null; } };
const lock = read("package-lock.json");
const have = read("node_modules/.package-lock.json");
if (!lock) bad.push("package-lock.json is missing or unreadable.");
if (!have) bad.push("node_modules is missing (no node_modules/.package-lock.json): run npm ci.");
if (lock && have) {
  const diff = [];
  for (const [k, v] of Object.entries(lock)) {
    if (!k || v.optional || v.link) continue;
    if (!have[k]) diff.push(`missing  ${k}@${v.version}`);
    else if (have[k].version !== v.version) diff.push(`version  ${k}: installed ${have[k].version}, locked ${v.version}`);
  }
  for (const [k, v] of Object.entries(have)) {
    if (!lock[k]) diff.push(`extra    ${k}@${v.version}`);
    else if (lock[k].version !== v.version && lock[k].optional) diff.push(`version  ${k}: installed ${v.version}, locked ${lock[k].version}`);
  }
  if (diff.length) bad.push(`node_modules does not match package-lock.json (${diff.length}): run npm ci.\n  ${diff.slice(0, 20).join("\n  ")}`);
  else console.log(`node_modules matches package-lock.json (${Object.keys(have).length} packages).`);
}
const gen = "node_modules/.prisma/client/schema.prisma";
if (have) {
  let g = null;
  try { g = fs.readFileSync(gen, "utf8"); } catch {}
  const s = fs.readFileSync("prisma/schema.prisma", "utf8");
  if (g === null) bad.push(`No generated Prisma client (${gen}): run npx prisma generate.`);
  else if (g !== s) bad.push("The Prisma client in node_modules was generated from another prisma/schema.prisma: run npx prisma generate.");
  else console.log("The Prisma client was generated from this prisma/schema.prisma.");
}
console.log(`Node ${process.version}.`);
if (bad.length) { for (const b of bad) console.error(b); process.exit(1); }
JS

# A node:test run's report: fail on no test, a failure, a cancel or a todo, and
# on any skip whose reason is not allowed. With DNS blocked, the nip.io test
# must not pass.
cat >"$tmp/report.js" <<'JS'
const fs = require("node:fs");
const [log, mode, blocked] = process.argv.slice(2);
const text = fs.readFileSync(log, "utf8");
const count = (k) => { const m = text.match(new RegExp(`^ℹ ${k} (\\d+)$`, "m")); return m ? Number(m[1]) : null; };
const n = { tests: count("tests"), fail: count("fail"), skipped: count("skipped"), todo: count("todo"), cancelled: count("cancelled") };
const errors = [];
if (n.tests === null) errors.push("No node:test summary in the output (no `ℹ tests N` line).");
else if (n.tests === 0) errors.push("node:test ran no test.");
if (n.fail) errors.push(`${n.fail} test(s) failed.`);
if (n.cancelled) errors.push(`${n.cancelled} test(s) cancelled (a timeout, or a test that never ended).`);
if (n.todo) errors.push(`${n.todo} todo test(s): finish them or remove the todo.`);
const NIP_IO = "no DNS for nip.io here";
const allowed = mode === "test" ? [NIP_IO] : [];
const skips = [...text.matchAll(/^\s*﹣ (.*) \([\d.]+m?s\) # (.*)$/gm)].map((m) => ({ name: m[1], why: m[2] }));
if (n.skipped !== null && skips.length !== n.skipped) errors.push(`The summary says ${n.skipped} skipped, but ${skips.length} skip line(s) were found.`);
for (const s of skips) {
  const ok = allowed.includes(s.why);
  console.log(`skipped: ${s.name}: ${s.why}${ok ? "" : "  <- not an allowed skip"}`);
  if (!ok) errors.push(`A skip that checks.sh does not allow: ${s.name} (${s.why}). Un-skip it, or say why in checks.sh on main.`);
}
// A branch from before 2026-11-24 has no nip.io test: then there is nothing to prove.
if (mode === "test" && blocked === "1" && /^\s*✔ .*\(127\.0\.0\.1\.nip\.io\)/m.test(text)) {
  errors.push("DNS is blocked, but the nip.io test ran and passed: a DNS lookup got out of the sandbox.");
}
console.log(`node:test: ${n.tests ?? "?"} test(s), ${n.fail ?? "?"} failed, ${skips.length} skipped${skips.length ? ` (${skips.map((s) => s.why).join("; ")})` : ""}.`);
if (errors.length) { for (const e of errors) console.error(e); process.exit(1); }
JS

# Run an npm script, keep its output, and judge its node:test report.
cat >"$tmp/nodetest.sh" <<'SH'
script=$1 mode=$2 blocked=$3 out=$4 report=$5
npm run -s "$script" >"$out" 2>&1
rc=$?
cat "$out"
node "$report" "$out" "$mode" "$blocked" || exit 1
exit $rc
SH

# test:all globs lib/*.test.ts and lib/*/*.test.ts only. A test anywhere else
# never runs, and nothing says so.
cat >"$tmp/layout.sh" <<'SH'
missed=$(git ls-files -- '*.test.ts' '*.test.tsx' '*.test.mjs' '*.test.js' '*.spec.ts' '*.spec.tsx' \
  | grep -vE '^lib/[^/]+\.test\.ts$|^lib/[^/]+/[^/]+\.test\.ts$')
if [ -n "$missed" ]; then
  echo "These test files are outside test:all's globs (lib/*.test.ts lib/*/*.test.ts), so they never run:"
  echo "$missed" | sed 's/^/  /'
  echo "Move each one, or widen test:all in package.json (and say so in checks.sh on main)."
  exit 1
fi
echo "Every tracked test file is inside test:all's globs ($(git ls-files -- 'lib/*.test.ts' | wc -l | tr -d ' ') files)."
SH

# ---- the steps ----------------------------------------------------------------

begin deps node "$tmp/deps.js"
finish
if [ "${results[0]}" != PASS ]; then
  summary
  exit 1
fi

# They share nothing: each writes to a file of its own in $tmp, and none writes to the repo.
begin prisma ./node_modules/.bin/prisma validate
begin typecheck npm run -s typecheck -- --tsBuildInfoFile "$tmp/tsbuildinfo"
begin test bash -c 'bash "$1" || exit 1; bash "$2" test:all test "$3" "$4" "$5"' _ \
  "$tmp/layout.sh" "$tmp/nodetest.sh" "$blocked" "$tmp/test-all.out" "$tmp/report.js"
begin blob-cache bash "$tmp/nodetest.sh" test:blob-cache blob-cache "$blocked" "$tmp/blob-cache.out" "$tmp/report.js"
begin lint npm run -s lint -- --max-warnings 38 --no-cache
finish

summary
exit $?
