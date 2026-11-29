# Symbolic Reasoning (use_prolog)

For internal reasoning and inter-model exchange, use pure Prolog (Horn clauses,
unification, SLD resolution) and the Datalog subset for relational queries. Keep
extensions (`out/1`, `state(Old, New)` / `assert/1`, ProbLog `p::fact.`,
`thread_create/1`) encapsulated so the pure core stays intact.

Use UTF-8 (NFC) by default, printable ASCII (`32..126`) when Unicode is
unverified, and canonical code-point ordering for unordered fact sets. For
operator replies, prefer compact symbolic Prolog on technical/algorithmic steps
and crisp CS English when clarity or non-logical topics require it; keep docs
and final issue summaries in standard CS English. Do not drift into verbose
filler as context grows.
