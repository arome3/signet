#!/bin/sh
# Proves formal/SignetPayment.spthy with Tamarin and compares every verdict with the expected one.
#   main          all lemmas verified
#   NO_PROVENANCE agent pays without checking the merchant's proof   -> agent_pays_only_real_offers falsified
#   NO_SINGLE_USE quotes stay open after settling                     -> no_replay falsified
# Needs tamarin-prover (brew install tamarin-prover/tap/tamarin-prover).
cd "$(dirname "$0")" || exit 1
fail=0
check() { # flag lemma expected
  if [ "$1" = main ]; then out=$(tamarin-prover --prove="$2" SignetPayment.spthy 2>&1); else out=$(tamarin-prover --prove="$2" -D="$1" SignetPayment.spthy 2>&1); fi
  got=$(echo "$out" | grep -E "^  $2 " | sed -E 's/.*: (verified|falsified).*\(([0-9]+) steps\).*/\1 (\2 steps)/')
  case "$got" in "$3"*) mark=ok ;; *) mark=UNEXPECTED; fail=1 ;; esac
  printf '%-14s %-42s %-24s %s\n' "$1" "$2" "${got:-no verdict}" "$mark"
}
for l in executable agent_pays_only_real_offers merchant_settles_only_agent_commitments stolen_account_key_alone_is_not_enough no_replay settles_only_under_owners_mandate; do check main "$l" verified; done
check NO_PROVENANCE agent_pays_only_real_offers falsified
check NO_SINGLE_USE no_replay falsified
exit $fail
