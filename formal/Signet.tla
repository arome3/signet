------------------------------- MODULE Signet -------------------------------
(***************************************************************************)
(* Signet's shared budget under concurrency, checked exhaustively with TLC. *)
(*                                                                          *)
(* An owner's agent Kit may delegate a slice of its daily budget to a       *)
(* sub-agent Scout. Both are COMPROMISED: they sign any payment, on any     *)
(* nonce, at any time, to any number of merchants at once. Only merchants   *)
(* and the chain enforce anything:                                          *)
(*   - a merchant's check reads finalized chain state (spend proofs are     *)
(*     nonce-complete, so the agent cannot hide a finalized transaction);   *)
(*   - the chain finalizes an account transaction only at that account's   *)
(*     next nonce, and never twice.                                         *)
(*                                                                          *)
(* Mode is how merchants count the budget:                                  *)
(*   "own"     each payer's own account plus its ancestors (Signet before   *)
(*             18 Nov 2026: the root does not count its sub-agents; F1)     *)
(*   "actual"  every account of the tree, actual spending (the naive F1 fix)*)
(*   "reserve" a delegation reserves its slice out of the parent's budget,  *)
(*             as a transaction of the parent's own account; each check     *)
(*             reads only the payer's own account                           *)
(* NonceBinding: a payment must be signed for exactly the next nonce after  *)
(* the transactions its spend proof counts (the F2 fix, 18 Nov 2026).       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Daily,        \* the owner's daily limit for the whole tree
          Slice,        \* Scout's delegated daily slice
          Amounts,      \* payment amounts an agent may try
          MaxPays,      \* bound on signed payments (state space)
          Mode,         \* "own" | "actual" | "reserve"
          NonceBinding  \* TRUE | FALSE

Agents == {"kit", "scout"}

VARIABLES nonce,       \* next nonce of each account, as finalized on chain
          spent,       \* finalized spending of each account (today)
          delegated,   \* Scout's delegation link exists (a Kit transaction under "reserve")
          valid,       \* the delegation is within the budget when it finalized ("reserve")
          pays,        \* signed payments: [payer, amt, sn (signed nonce), st]
          settled      \* how many times each payment finalized

vars == <<nonce, spent, delegated, valid, pays, settled>>

Init == /\ nonce = [a \in Agents |-> 0]
        /\ spent = [a \in Agents |-> 0]
        /\ delegated = FALSE
        /\ valid = FALSE
        /\ pays = <<>>
        /\ settled = <<>>

Reserved == IF delegated /\ valid THEN Slice ELSE 0

\* A compromised agent signs a payment for any amount, on the next nonce or one ahead.
Sign(a, amt, ahead) ==
  /\ Len(pays) < MaxPays
  /\ (a = "scout" => delegated)
  /\ pays' = Append(pays, [payer |-> a, amt |-> amt, sn |-> nonce[a] + ahead, st |-> "signed"])
  /\ settled' = Append(settled, 0)
  /\ UNCHANGED <<nonce, spent, delegated, valid>>

\* Kit hands Scout its slice. Under "reserve" this is a Kit transaction (it takes Kit's next nonce), and it
\* only counts if Kit's budget still covers the slice at that point in Kit's own transaction order.
Delegate ==
  /\ ~delegated
  /\ delegated' = TRUE
  /\ IF Mode = "reserve"
       THEN /\ nonce' = [nonce EXCEPT !["kit"] = @ + 1]
            /\ valid' = (spent["kit"] + Slice <= Daily)
       ELSE /\ UNCHANGED nonce
            /\ valid' = TRUE
  /\ UNCHANGED <<spent, pays, settled>>

\* The merchant's budget rule for a payment by a, reading finalized chain state now.
Within(a, amt) ==
  CASE Mode = "own" /\ a = "kit"       -> spent["kit"] + amt <= Daily
    [] Mode = "own" /\ a = "scout"     -> spent["kit"] + spent["scout"] + amt <= Daily /\ spent["scout"] + amt <= Slice
    [] Mode = "actual"                 -> spent["kit"] + spent["scout"] + amt <= Daily /\ (a = "scout" => spent["scout"] + amt <= Slice)
    [] Mode = "reserve" /\ a = "kit"   -> spent["kit"] + Reserved + amt <= Daily
    [] Mode = "reserve" /\ a = "scout" -> valid /\ spent["scout"] + amt <= Slice

\* A merchant checks payment i (any number of merchants may check different payments concurrently).
Check(i) ==
  LET p == pays[i] IN
  /\ p.st = "signed"
  /\ pays' = [pays EXCEPT ![i].st =
       IF Within(p.payer, p.amt) /\ (NonceBinding => p.sn = nonce[p.payer]) THEN "checked" ELSE "refused"]
  /\ UNCHANGED <<nonce, spent, delegated, valid, settled>>

\* The chain finalizes a checked payment, only at its payer's next nonce (also blocks any replay).
Settle(i) ==
  LET p == pays[i] IN
  /\ p.st = "checked"
  /\ p.sn = nonce[p.payer]
  /\ nonce' = [nonce EXCEPT ![p.payer] = @ + 1]
  /\ spent' = [spent EXCEPT ![p.payer] = @ + p.amt]
  /\ settled' = [settled EXCEPT ![i] = @ + 1]
  /\ UNCHANGED <<delegated, valid, pays>>

Next == \/ \E a \in Agents, amt \in Amounts, ahead \in {0, 1} : Sign(a, amt, ahead)
        \/ Delegate
        \/ \E i \in 1..Len(pays) : Check(i) \/ Settle(i)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Safety.
TypeOK == /\ nonce \in [Agents -> Nat] /\ spent \in [Agents -> Nat]

\* The whole tree stays within the owner's daily limit; Scout within its slice.
Budget == /\ spent["kit"] + spent["scout"] <= Daily
          /\ spent["scout"] <= Slice

\* No signed payment finalizes twice (replays, resubmissions).
NoDoublePay == \A i \in 1..Len(settled) : settled[i] <= 1
=============================================================================
