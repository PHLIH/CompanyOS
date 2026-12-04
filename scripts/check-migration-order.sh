#!/bin/sh
# Migration-order guard: refuses a push whose branch adds a migration that does
# not sort after every migration on origin/dev.
#
# On dev, staging and prod, node-pg-migrate runs with checkOrder. It refuses a
# not-run migration that sorts before a run one, so the next deploy stops at
# migrate. On 2026-10-07 #9312 merged 20261006182246238_session_changed_notify
# after dev already had 20261007073001000_…; every Deploy Dev then failed at
# "Apply DB migrations to dev". The "Migrations are sequential" job in
# db-migrations.yml catches this only after the merge.
#
# The check is the same as that job: each migration the branch adds
# (origin/dev...<pushed sha>) needs a 17-digit timestamp above the newest one on
# origin/dev. Fetch origin/dev first; the guard reads the local tracking ref.
# In a fork checkout `origin` is the fork, which often has no `dev` (or a stale
# one), so the guard also reads `upstream/dev` and compares against the newer
# of the two. With neither ref it warns and allows the push: on 2026-10-07 a
# fork checkout with no origin/dev pushed a duplicate of an old migration past
# this guard without a word (#9360).
#
# A pull request into dev runs no CI (only label-gated workflows may), and a
# merge with `gh pr merge` runs no hook. So a branch pushed while dev's newest
# migration was older, then merged after dev got a newer one, passes this
# guard. Close that gap at merge time:
#   sh scripts/check-migration-order.sh --pr <number>   # before gh pr merge
#   sh scripts/check-migration-order.sh --head <rev>    # any commit
# Both fetch origin dev first and check the commit as if it were pushed. The
# contributing skill runs `--pr` before every merge that adds a migration.
#
# The guard also refuses a NEW migration whose timestamp is more than 10 minutes
# ahead of the current UTC time. On 2026-12-04 #13708 merged three migrations
# stamped in local time (UTC+05:30), about 5 h ahead of the merge. Until that
# time every later migration had to sort after them, and a fresh `date -u`
# timestamp could not. Date a migration from `date -u` or `pnpm migrate:create`,
# never from local time. MIGRATION_ORDER_NOW (epoch seconds) overrides "now"
# for tests.
#
# Usage: pre-push stdin ("<local ref> <local sha> <remote ref> <remote sha>"),
# or --head <rev>, or --pr <number>.
set -e
# Byte-wise character ranges: [A-Za-z0-9] must not match accented letters.
LC_ALL=C
export LC_ALL

zero=0000000000000000000000000000000000000000
dir=packages/db/migrations
case "${1:-}" in
  --pr|--head)
    [ -n "${2:-}" ] || { echo "migration-order: $1 needs a value" >&2; exit 2; }
    [ -n "${MIGRATION_ORDER_NO_FETCH:-}" ] || git fetch -q origin dev 2>/dev/null \
      || echo "migration-order: could not fetch origin dev; checking against the local ref" >&2
    if [ "$1" = --pr ]; then
      git fetch -q origin "refs/pull/$2/head" || { echo "migration-order: could not fetch pull request #$2" >&2; exit 2; }
      rev=$(git rev-parse FETCH_HEAD)
    else
      rev=$(git rev-parse --verify "$2^{commit}") || exit 2
    fi
    printf 'refs/heads/check %s refs/heads/check %s\n' "$rev" "$zero" | sh "$0"
    exit $?
    ;;
esac
newest() {
  git ls-tree --name-only "$1" -- "$dir/" \
    | sed -En 's#.*/([0-9]{17})_.*\.(sql|concurrent\.ts)$#\1#p' | sort -n | tail -1
}
base=""
base_max=""
for ref in refs/remotes/origin/dev refs/remotes/upstream/dev; do
  sha=$(git rev-parse -q --verify "$ref") || continue
  max=$(newest "$sha")
  [ -n "$max" ] || continue
  if [ -z "$base_max" ] || [ "$max" -gt "$base_max" ]; then
    base=$sha
    base_max=$max
  fi
done
if [ -z "$base" ]; then
  echo "migration-order: no origin/dev or upstream/dev ref with migrations; check skipped." >&2
  echo "  Fetch the canonical dev branch (git fetch <kortix-ai/CompanyOS remote> dev) so this guard can run." >&2
  exit 0
fi

now=${MIGRATION_ORDER_NOW:-$(date -u +%s)}
slack=600

# Seconds the 17-digit UTC stamp $1 is ahead of $now (negative: in the past).
# Days-from-civil in POSIX awk: BSD and GNU date take different flags to parse a
# stamp, so do not call date. printf %.0f: mawk 1.3.4 20200120 (Debian 12,
# Ubuntu 22.04) prints a value of 2^31 or more as 2.30604e+09 with print.
ahead_of_now() {
  printf '%s %s\n' "$1" "$now" | awk '{
    y = substr($1, 1, 4) + 0; m = substr($1, 5, 2) + 0; d = substr($1, 7, 2) + 0
    if (m <= 2) y--
    era = int(y / 400); yoe = y - era * 400
    doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
    doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
    days = era * 146097 + doe - 719468
    printf "%.0f\n", days * 86400 + substr($1, 9, 2) * 3600 + substr($1, 11, 2) * 60 + substr($1, 13, 2) - $2
  }'
}
# A usable answer is an optional minus sign and digits, with no leading zero
# ($(( 08 )) is an octal error). 0 and -0 are valid.
is_int() {
  case $1 in ''|-|*[!0-9-]*|?*-*|0?*|-0?*) return 1 ;; esac
}

# A new path is data from a branch the guard does not trust. Before any other
# use it must be exactly packages/db/migrations/<17 digits>_<slug>.sql or
# .concurrent.ts, with the slug rule of packages/db/scripts/lint-migrations.ts
# ([A-Za-z0-9][A-Za-z0-9_-]*). A name with a space, a newline, a quote or a
# non-ASCII byte fails (git prints those quoted, with core.quotePath=true), so
# no file name reaches shell arithmetic or a pattern. case patterns, never eval.
# A file name is also never passed through echo (dash and macOS sh expand its
# backslash escapes back into control bytes): report lines use printf '%s'.
valid_name() {
  case $1 in "$dir"/*) n=${1#"$dir"/} ;; *) return 1 ;; esac
  case $n in
    *.concurrent.ts) b=${n%.concurrent.ts} ;;
    *.sql) b=${n%.sql} ;;
    *) return 1 ;;
  esac
  case $b in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_*) ;;
    *) return 1 ;;
  esac
  slug=${b#*_}
  case $slug in
    ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_-]*) return 1 ;;
  esac
}

# "<kind> <seconds ahead> <file>" per offending new migration, number first. A file that
# origin/dev already has is never new, so it is never listed.
found=$(while read -r _ local_sha remote_ref _; do
  [ -n "$local_sha" ] && [ "$local_sha" != "$zero" ] || continue
  [ "$remote_ref" != refs/heads/dev ] || continue
  git -c core.quotePath=true diff --no-renames --diff-filter=A --name-only "$base...$local_sha" -- \
    "$dir/*.sql" "$dir/*.concurrent.ts"
done | sort -u | while IFS= read -r f; do
  valid_name "$f" || { printf 'invalid 0 %s\n' "$f"; continue; }
  # origin/dev already runs this exact file (migrations are immutable): a
  # stage-fix branch that cherry-picks a dev fix onto staging adds nothing new.
  git cat-file -e "$base:$f" 2>/dev/null && continue
  ts=$(basename "$f" | sed -En 's#^([0-9]{17})_.*#\1#p')
  [ -n "$ts" ] || continue
  [ "$ts" -gt "$base_max" ] || printf 'order 0 %s\n' "$f"
  ahead=$(ahead_of_now "$ts" 2>/dev/null || true)
  is_int "$ahead" || { printf 'error 0 %s\n' "$f"; continue; }
  [ "$ahead" -le "$slack" ] || printf 'future %s %s\n' "$ahead" "$f"
done || true)

out=$(printf '%s\n' "$found" | sed -n 's/^order 0 /  /p')
future=$(printf '%s\n' "$found" | sed -n 's/^future //p')
broken=$(printf '%s\n' "$found" | sed -n 's/^error 0 /  /p')
invalid=$(printf '%s\n' "$found" | sed -n 's/^invalid 0 /  /p')

status=0
if [ -n "$out" ]; then
  echo "migration-order: these new migrations sort before origin/dev's newest ($base_max):" >&2
  printf '%s\n' "$out" >&2
  echo "  checkOrder on dev/staging/prod refuses them and the deploy stops at migrate." >&2
  base_ahead=$(ahead_of_now "$base_max" 2>/dev/null || true)
  if is_int "$base_ahead" && [ "$base_ahead" -gt 0 ]; then
    # A fresh date -u stamp cannot pass while dev's newest stamp is in the future.
    t=$(printf '%s' "$base_max" | sed -E 's/^(....)(..)(..)(..)(..)(..).*/\1-\2-\3 \4:\5:\6/')
    echo "  origin/dev's newest migration is dated ahead of UTC. Wait until after $t UTC," >&2
    echo "  then re-date each from date -u (date -u +%Y%m%d%H%M%S000) and re-run pnpm test." >&2
  else
    echo "  Rename each to a fresh timestamp (date -u +%Y%m%d%H%M%S000) and re-run pnpm test." >&2
  fi
  status=1
fi
if [ -n "$future" ]; then
  echo "migration-order: these new migrations are dated more than 10 minutes ahead of the current UTC time:" >&2
  # Minutes round up: 601 s prints "11 min", never "10 min" under this header.
  printf '%s\n' "$future" | while read -r secs f; do
    is_int "$secs" || continue
    mins=$(( (secs + 59) / 60 ))
    printf '  %s (%s h %s min ahead)\n' "$f" "$((mins / 60))" "$((mins % 60))" >&2
  done
  echo "  Every later migration must sort after them, so none can merge until that time." >&2
  echo "  Date a migration from date -u (date -u +%Y%m%d%H%M%S000) or pnpm migrate:create, never from local time." >&2
  status=1
fi
if [ -n "$invalid" ]; then
  echo "migration-order: invalid migration file name (need $dir/<17 digits>_<slug>.sql or .concurrent.ts, slug [A-Za-z0-9][A-Za-z0-9_-]*):" >&2
  # Backstop: git quotes control bytes, so this is printable ASCII already. Show
  # any other byte as ? so a file name never writes a terminal control byte.
  printf '%s\n' "$invalid" | tr -c '[:print:]\n' '?' >&2
  status=1
fi
if [ -n "$broken" ]; then
  echo "migration-order: could not compute the UTC time of these new migrations (is awk working?):" >&2
  printf '%s\n' "$broken" >&2
  status=1
fi
exit $status
