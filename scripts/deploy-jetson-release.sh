#!/usr/bin/env bash
# One-command Jetson deploy for a reviewed mandate-v3 release, with the stop checks built in.
#
#   cd ~/portfolio-manager && bash scripts/deploy-jetson-release.sh <release-sha> [--yes] [--rollback <sha>]
#
# <release-sha> is the mandate-v3 head Sam C approved (short or full). Do NOT fast-forward the
# Jetson checkout first: the script pulls itself, and the commit running now is the rollback target.
#   --yes             skip the y/N question (for Claude or any run without a terminal)
#   --rollback <sha>  the commit running now, when the checkout was already moved to the release
# The script:
#   1. refuses a dirty tree, an unexpected origin/mandate-v3 head, or a Jetson older than 40ee20b
#   2. shows exactly what will ship and asks for a y to continue (the green light), unless --yes
#   3. pulls, runs npm test (rolls the checkout back on failure: nothing restarted)
#   4. db:migrate, signed deploy:restart, pm2 restart pitch-lab, health, sysloop, Pitch Lab snapshot
#   5. prints the report to send back to Sam C
# Release notes: the newest file under docs/releases/ (latest: 2026-12-03-tracked-metrics-shape.md)
set -euo pipefail

BRANCH=mandate-v3
FLOOR=40ee20b   # the oldest Jetson HEAD this release was written against
EXPECTED=""
YES=0
ROLLBACK_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) YES=1 ;;
    --rollback) shift; ROLLBACK_ARG="${1:-}"; [ -n "$ROLLBACK_ARG" ] || { echo "STOP: --rollback needs a SHA."; exit 1; } ;;
    -*) echo "STOP: unknown option $1"; exit 1 ;;
    *) [ -z "$EXPECTED" ] || { echo "STOP: one release SHA only."; exit 1; }; EXPECTED="$1" ;;
  esac
  shift
done
# Deploy the checkout you are standing in (the script may be run from /tmp).
REPO=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "STOP: run this from inside ~/portfolio-manager."; exit 1; }
cd "$REPO"
[ -f scripts/restart-with-pm2-deploy-marker.js ] || { echo "STOP: $REPO is not the portfolio-manager checkout."; exit 1; }
LOG="${TMPDIR:-/tmp}/pm-deploy-test.log"
# The commit this script last deployed, recorded only after a successful deploy. It is the
# rollback target even if someone moved the checkout to the new release before running this.
DEPLOYED_FILE="$(git rev-parse --absolute-git-dir)/pm-deployed-sha"

die() { echo; echo "STOP: $*"; echo "Nothing was restarted. Send this output to Sam C."; exit 1; }
step() { echo; echo "── $* ──"; }

[ -n "$EXPECTED" ] || die "usage: bash scripts/deploy-jetson-release.sh <release-sha from Sam C> [--yes] [--rollback <sha>]"

step "Preflight"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "the working tree has local changes (git status)."
git fetch -q origin
TARGET=$(git rev-parse "origin/$BRANCH")
case "$TARGET" in "$EXPECTED"*) ;; *) die "origin/$BRANCH is $(git rev-parse --short "$TARGET"), not the release SHA $EXPECTED. Ask Sam C which SHA to deploy." ;; esac

# Rollback target = the commit running now: --rollback, else the last deploy this script recorded,
# else HEAD. If HEAD is already the release, HEAD is NOT what is running: refuse to guess.
RECORDED=""
[ -f "$DEPLOYED_FILE" ] && RECORDED=$(git rev-parse --verify -q "$(tr -d '[:space:]' < "$DEPLOYED_FILE")^{commit}" || true)
if [ -n "$ROLLBACK_ARG" ]; then
  ROLLBACK=$(git rev-parse --verify -q "$ROLLBACK_ARG^{commit}") || die "--rollback $ROLLBACK_ARG is not a commit in this checkout."
  SOURCE="--rollback"
elif [ -n "$RECORDED" ] && [ "$RECORDED" != "$TARGET" ]; then
  ROLLBACK="$RECORDED"; SOURCE="last deploy recorded by this script"
elif [ "$(git rev-parse HEAD)" != "$TARGET" ]; then
  ROLLBACK=$(git rev-parse HEAD); SOURCE="current HEAD"
else
  die "HEAD is already the release $(git rev-parse --short "$TARGET"), so the commit running now is unknown. Rerun with --rollback <the SHA running before>, or move back first: git switch --detach <that SHA>."
fi
echo "Rollback target: $(git rev-parse --short "$ROLLBACK") ($SOURCE); checkout is on $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD))"
echo "$ROLLBACK" > "${TMPDIR:-/tmp}/pm-deploy-rollback-sha"
git merge-base --is-ancestor "$FLOOR" "$ROLLBACK" || die "this Jetson is older than $FLOOR, so deploying would also ship older, unreviewed releases."
git merge-base --is-ancestor "$ROLLBACK" "$TARGET" || die "the rollback target is not an ancestor of origin/$BRANCH (diverged checkout)."
git merge-base --is-ancestor HEAD "$TARGET" || die "HEAD is not an ancestor of origin/$BRANCH (diverged checkout)."

step "What ships (first-parent commits $(git rev-parse --short "$ROLLBACK")..origin/$BRANCH)"
git log --oneline --first-parent "$ROLLBACK..$TARGET"
echo
if [ "$YES" = 1 ]; then
  echo "Confirmed by --yes."
else
  [ -t 0 ] || die "no terminal to answer y/N. Read the list above, then rerun with --yes."
  read -r -p "Deploy $(git rev-parse --short "$TARGET") to this Jetson? [y/N] " ok || die "no answer to y/N. Rerun with --yes to confirm."
  [ "$ok" = "y" ] || [ "$ok" = "Y" ] || die "not confirmed."
fi

step "Pull"
git switch -q "$BRANCH"
git pull -q --ff-only origin "$BRANCH"
[ "$(git rev-parse HEAD)" = "$TARGET" ] || die "HEAD after pull is not $TARGET."

step "npm test (several minutes; a progress line every minute)"
( while sleep 60; do echo "  ...tests still running: $(grep -c '^ok ' "$LOG" 2>/dev/null || echo 0) passed so far ($(date +%H:%M))"; done ) &
TICKER=$!
trap 'kill "$TICKER" 2>/dev/null || true' EXIT
if ! npm test 2>&1 | tee "$LOG" | grep -E "^# (tests|pass|fail|cancelled)"; then :; fi
kill "$TICKER" 2>/dev/null || true
if ! grep -q "^# fail 0" "$LOG" || ! grep -q "^# cancelled 0" "$LOG"; then
  grep -E "^not ok" "$LOG" | head -20 || true
  git switch -q --detach "$ROLLBACK"
  die "tests failed; checkout rolled back to $(git rev-parse --short "$ROLLBACK"). Full log: $LOG"
fi

step "Migrate + restart"
npm run -s db:migrate
npm run -s deploy:restart || { echo "deploy:restart failed. Roll back: git switch --detach $ROLLBACK && npm run deploy:restart && pm2 restart pitch-lab"; exit 1; }
pm2 restart pitch-lab >/dev/null && echo "pitch-lab restarted"
git rev-parse HEAD > "$DEPLOYED_FILE"

step "Health"
sleep 5
HEALTH=$(curl -sS -m 10 http://localhost:3200/health || true)
echo "$HEALTH" | head -c 600; echo
echo "$HEALTH" | grep -q '"ok":true' || echo "WARNING: /health is not ok. Check before walking away."
npm run -s sysloop:check || echo "WARNING: sysloop:check reported problems (see above)."

step "Pitch Lab"
pm2 logs pitch-lab --lines 5 --nostream 2>/dev/null | tail -5 || true
node -e 'import("./lib/pitch-lab/schedule.js").then(m => console.log("next Mandate Review:", m.nextMandateReviewAt()))'
node jobs/pitch-lab-daily.js snapshot | tail -4 || echo "WARNING: snapshot republish failed (the site updates after Monday's run instead)."

step "Report for Sam C"
echo "Deployed $(git rev-parse --short HEAD) (was $(git rev-parse --short "$ROLLBACK"))"
grep -E "^# (tests|pass|fail)" "$LOG"
pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const p of JSON.parse(s))if(["portfolio-manager","pitch-lab"].includes(p.name))console.log(p.name,p.pm2_env.status,"restarts="+p.pm2_env.restart_time)})' || true
echo "Rollback if needed: git switch --detach $ROLLBACK && npm run deploy:restart && pm2 restart pitch-lab"
