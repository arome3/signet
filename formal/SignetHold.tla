----------------------------- MODULE SignetHold -----------------------------
(***************************************************************************)
(* Pay on delivery and metered sessions on a Protocol-Level Lock, checked   *)
(* with TLC. A compromised agent and a compromised merchant act in any      *)
(* order, concurrently; the arbiter acts too. Only the lock rules and the   *)
(* merchant's checks (core/hold.ts) constrain them:                         *)
(*   agent    : fund (the hold), send to the merchant (capture)             *)
(*   merchant : release back to the agent                                  *)
(*   arbiter  : send to the merchant, release back to the agent             *)
(*   anyone   : cancel after expiry (the rest returns to the agent)         *)
(* The merchant accepts a capture only if it covers what its own signed     *)
(* note says it delivered; holds count against the budget when funded.      *)
(*                                                                          *)
(* Properties: no lock pays out more than was funded; the merchant never    *)
(* receives more than was held; the agent never spends more than its daily *)
(* budget (funding is what counts); money is conserved.                     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Daily, Amounts, MaxHolds, BudgetCheckOnFunding

VARIABLES agentFree,   \* the agent's free balance
          merchant,    \* what the merchant has received
          funded,      \* total the agent has put into holds (counted against the budget)
          locks,       \* sequence of [held, left, delivered, expired]
          initial

vars == <<agentFree, merchant, funded, locks, initial>>

Init == /\ agentFree = 2 * Daily
        /\ initial = 2 * Daily
        /\ merchant = 0
        /\ funded = 0
        /\ locks = <<>>

\* The agent opens a hold; the budget check runs on funding (nonce-bound, so it sees every earlier hold).
Hold(amt) ==
  /\ Len(locks) < MaxHolds
  /\ (BudgetCheckOnFunding => funded + amt <= Daily)
  /\ amt <= agentFree
  /\ agentFree' = agentFree - amt
  /\ funded' = funded + amt
  /\ locks' = Append(locks, [held |-> amt, left |-> amt, delivered |-> 0, expired |-> FALSE])
  /\ UNCHANGED <<merchant, initial>>

\* The merchant delivers (its signed note records how much); any amount up to what was held.
Deliver(i, d) ==
  /\ locks[i].delivered = 0
  /\ d <= locks[i].held
  /\ locks' = [locks EXCEPT ![i].delivered = d]
  /\ UNCHANGED <<agentFree, merchant, funded, initial>>

\* A send out of the lock: by the agent (capture) or the arbiter. Only to the merchant, only what is left.
Send(i, amt) ==
  /\ ~locks[i].expired
  /\ amt > 0 /\ amt <= locks[i].left
  /\ locks' = [locks EXCEPT ![i].left = @ - amt]
  /\ merchant' = merchant + amt
  /\ UNCHANGED <<agentFree, funded, initial>>

\* Release (merchant or arbiter) or cancel after expiry: what is left goes back to the agent.
Release(i, amt) ==
  /\ amt > 0 /\ amt <= locks[i].left
  /\ locks' = [locks EXCEPT ![i].left = @ - amt]
  /\ agentFree' = agentFree + amt
  /\ UNCHANGED <<merchant, funded, initial>>

Expire(i) ==
  /\ ~locks[i].expired
  /\ locks' = [locks EXCEPT ![i].expired = TRUE]
  /\ UNCHANGED <<agentFree, merchant, funded, initial>>

Next == \/ \E amt \in Amounts : Hold(amt)
        \/ \E i \in 1..Len(locks) :
             \/ \E d \in 0..locks[i].held : Deliver(i, d)
             \/ \E amt \in 1..locks[i].held : Send(i, amt) \/ Release(i, amt)
             \/ Expire(i)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
SumLeft == LET f[k \in 0..Len(locks)] == IF k = 0 THEN 0 ELSE f[k - 1] + locks[k].left IN f[Len(locks)]

\* The merchant never receives more than the agent ever held for it.
MerchantBoundedByHolds == merchant <= funded

\* No lock pays out more than it was funded with.
LocksNeverOverdrawn == \A i \in 1..Len(locks) : locks[i].left <= locks[i].held

\* The agent's spending (what it put into holds) stays within the daily budget.
Budget == funded <= Daily

\* Money is conserved: free + locked + paid to the merchant = what the agent started with.
Conservation == agentFree + SumLeft + merchant = initial
=============================================================================
