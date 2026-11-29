# Gatekeeper — a memory retrieval system for memeval

[![make.fun](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![rank](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/ZhangHaozhi001/memeval-gatekeeper/rank.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![reward](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/ZhangHaozhi001/memeval-gatekeeper/reward.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)

An entry for the make.fun bounty **Memory Systems Challenge: Beat the Baselines on
memeval** — a system under test (SUT) for the
[memeval](https://github.com/bqx619/memory-eval) harness, in the bounty pack's
one-file-in / one-file-out form: `main.ts` reads one case from `/input/<id>.in`
(the events memeval would ingest, then one retrieval request) and writes the
ranked evidence ids to `/output/<id>.out` — or `[]` when nothing supports the
query.

## Method

PrecisionMemBench-style gold is a *rule*, not a vibe: an event can only be
evidence when it is the asking user's own, active (not superseded or archived),
unresolved, unpinned, not an open question, not a universal-scope persona
belief, and in a scope that shares a domain with the query. Gatekeeper applies
that rule as a hard gate, then identifies the query's topics against what
remains:

1. **Eligibility gate** — the filter above (aligned with memeval's own tiering
   semantics in `internal/adapter/baseline.go`).
2. **Budget eviction** — when a request carries `maxBeliefs`, the pinned facts
   and open questions that surface ahead of retrieved beliefs consume it; if
   they fill it, the correct answer is `[]`.
3. **Topic identification** — a query term identifies an event's topic when it
   is a canonical-name token, a single-token alias, or part of a multi-token
   alias whose every token appears in the query. Misspellings match topic
   tokens through a guarded fuzzy rule (character-trigram Jaccard ≥ 0.45, or a
   single Damerau–Levenshtein edit on a token of length ≥ 7 — so `eror` finds
   *error* and `typsecript` finds *typescript*, while `mango` never finds
   *mongo* and `k9s` never finds *k8s*). No identified topic and no overwhelming
   content coverage means the answer is `[]`.
4. **Ranking** — topic-matched events first (matched IDF mass, then BM25 in
   memeval's formulation over content + name + aliases), then eligible events
   linked to them through relation `participants`, then the rest by BM25.
   At most `top_k` (10) ids.
5. **Conversational fallback** — for cases whose events carry no attributes at
   all, a small lexical association table bridges common question words to the
   words a memory would use (*live* → *moved/based/…*), and a place question is
   answered by an event that names a place.

Everything is deterministic, standard-library only, and self-contained: no
network, no model files, nothing case-specific. The same input always produces
the same output, and renaming every id or shuffling the event array changes
nothing.

## Local results (public dev set, 77 cases, pack checker)

| system | score / 100 | cases passed |
| --- | ---: | ---: |
| null (always `[]`) | 41 | 33/77 |
| recent | 16 | 15/77 |
| bm25 (memeval baseline, ported) | 71 | 55/77 |
| fullcontext | 1 | 1/77 |
| **gatekeeper (this entry)** | **100** | **77/77** |

The baseline figures are faithful ports of memeval's built-in baselines graded
with the pack's own checker and pass rule (hit@10 / empty-result-correct); the
dev set is the public PMB retrieval suite plus the brief's two examples. The
final ranking uses a held-out suite in the same format, so the method is built
from the published gold rule and category semantics — nothing is tuned to
individual dev cases, and a parameter sweep (content-coverage threshold
0.6–0.9) leaves the dev score at 100.

## Running

Node.js 22, no dependencies:

```sh
# sandbox form: /input holds one <id>.in, the answer lands in /output/<id>.out
node main.ts

# local form:
MAKEFUN_INPUT_DIR=/path/to/in MAKEFUN_OUTPUT_DIR=/path/to/out node main.ts
```

Runtime per case is a few milliseconds of compute on top of Node startup —
far inside the 0.9 s per-case cap.

## License

MIT — see `LICENSE`.
