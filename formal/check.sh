#!/bin/sh
# Model-checks Signet.tla with TLC in four configurations and compares each verdict with the expected one.
#   own-TRUE      Signet before 18 Nov 2026: root does not count sub-agents (F1)      -> Budget violated
#   actual-TRUE   naive F1 fix: count every account's actual spending                -> Budget violated (cross-account race)
#   reserve-FALSE reservation without the nonce rule (F2)                            -> Budget violated
#   reserve-TRUE  reservation + payments bound to the next nonce                     -> all invariants hold
# SignetHold.tla (pay on delivery / metered on a lock, agent + merchant + arbiter in any order):
#   hold-TRUE     lock rules + budget checked when a hold is funded -> no overdraw, merchant <= held, budget, conservation
#   hold-FALSE    no budget check at funding                         -> Budget violated
# Needs Java and tla2tools.jar (TLA_JAR, default ~/.local/tla/tla2tools.jar).
cd "$(dirname "$0")" || exit 1
JAVA="${JAVA:-$(command -v java || echo /opt/homebrew/opt/openjdk/bin/java)}"
JAR="${TLA_JAR:-$HOME/.local/tla/tla2tools.jar}"
fail=0
for cfg in Signet:own-TRUE:violated Signet:actual-TRUE:violated Signet:reserve-FALSE:violated Signet:reserve-TRUE:holds SignetHold:hold-TRUE:holds SignetHold:hold-FALSE:violated; do
  spec=${cfg%%:*}; rest=${cfg#*:}; name=${rest%%:*}; want=${rest##*:}
  out=$("$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock -config "$name.cfg" -metadir "/tmp/signet-tlc-$name" "$spec.tla" 2>&1)
  if echo "$out" | grep -q "Invariant .* is violated"; then got=violated; inv=$(echo "$out" | grep -o "Invariant [A-Za-z]* is violated"); else got=holds; inv=""; fi
  states=$(echo "$out" | grep -o "[0-9,]* distinct states found" | head -1)
  if [ "$got" = "$want" ]; then mark=ok; else mark=UNEXPECTED; fail=1; fi
  printf '%-14s %-9s (%s) %s %s\n' "$name" "$got" "$states" "$inv" "$mark"
  [ -n "$VERBOSE" ] && echo "$out" | sed -n '/is violated/,/^Finished/p' | head -60
done
exit $fail
