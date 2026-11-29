# Stock system-prompt compilation

The system prompt each agent runs is **compiled** from layered fragments and
committed to the repo under `build/prompts/`. `green-roomz compile` is the build;
`build/prompts/` is the output; the git diff of that directory is the auditable
record of what changed in an agent's operating doctrine.

## The prose is the implementation

For a prompt-driven agent there is no runtime system sitting behind the prose.
The model reads *"treat what you know as passing through six states … containment
is not deletion … inherited memory keeps its origin"* and then it reasons that
way. The behaviour **is** the prose being followed. Compiling the
memory-feedback-loop fragment into a cognitive agent's system prompt and serving
it *is* installing the memory feedback loop — not a placeholder for a later
implementation.

Two things are often conflated (see the architecture plates,
`green-agentz/docs/architecture/memory-and-monitor.md`):

| | What it is | Status |
|---|---|---|
| **Plate 5** — the six-state loop | the cognitive model itself | **in place** once `compile` runs and a cognitive agent serves it — it is prose the model executes |
| **Plate 6** — the copy-on-write record store, append-only phase-event log | durability infrastructure for records that must outlive a context or a process | not built; staged in `green-agentz/systems/green-brainz/memory/` |
| Agentz → gateway "bounded context" | the injection seam (MFL-17) | **in place** — `SessionLedger` + `src/session-memory.mjs` clip/inject a compact working set on the next turn |

Plate 6 remains ahead of progress. Plate 5 and MFL-17 are not.

## Layers

Outermost (most general) to innermost (agent-specific), joined with a blank line
into one system message:

| Layer | File | Applies to |
|---|---|---|
| agency | `policies/frames/agency.md` | all except the nexus and the critical agents |
| use-prolog | `policies/frames/use-prolog.md` | all except the nexus and the critical agents (compiled from `green-agentz/skills/use_prolog/SKILL.md` per `REQ-SYS-07`) |
| memory feedback loop | `policies/frames/memory-feedback-loop.md` | the **cognitive agents** (see below) |
| confidence | `policies/frames/confidence.md` | all except the nexus and the critical agents |
| handoff | `policies/frames/handoff.md` | the **narrow-job agents** — code + the three transducers |
| kernel | `policies/<KERNEL_BASENAME[alias]>` | every agent — verbatim, innermost |

`FRAME_NAMES` in `src/compile-prompt.mjs` is the ordered list; `stockPromptLayers()`
picks the subset per alias.

### Standalone `/skill` ingestibility (firm requirement)

Every frame under `policies/frames/*.md` MUST be individually loadable as a
standalone `/skill` (carrying YAML frontmatter with `name`, `description`, and
`metadata`, plus any startup/lifetime flags such as `@soul lifetime immediate`
and full operational detail—never a stripped summary). `readFrame()` in
`src/compile-prompt.mjs` strips the leading YAML frontmatter block when
compiling `build/prompts/` so the same file serves both standalone `/skill`
loaders and the compiled system prompt (`green-agentz` `REQ-SYS-07`).

## Which agents get which frames

**Cognitive agents** reason over a working set across turns — a set of things
admitted to attention, ranked, recalled, carried forward. The
memory-feedback-loop frame is behaviour they can actually run, so they carry it.
This is a fact about the roster, not a rollout toggle: a future agent that
reasons over a working set is a cognitive agent by definition and gets the frame.

**Narrow-job agents** have a job specific enough that a wrong turn should be a
hard `HANDOFF`, not a best effort. The four here each previously carried an
identical inline preamble; it is now the `handoff` frame. `general-text` is the
catch-all and keeps its own softer "you may defer" language in its kernel; the
nexus emits a route, not a handoff.

| Alias | Frames | Why |
|---|---|---|
| `general-text-speculator` | agency + **memory** + confidence | the conversational catch-all; carries a working set across turns |
| `code-generation-agent` | agency + **memory** + confidence + **handoff** | working set of task/files/schema; narrow job |
| `vision-layout-agent` | agency + confidence + **handoff** | single-shot transducer: image → OCR, nothing recalled |
| `audio-transcription-agent` | agency + confidence + **handoff** | single-shot transducer: audio → text |
| `image-generation-agent` | agency + confidence + **handoff** | single-shot transducer: text → image |
| `tool-router-agent` (nexus) | **kernel only** | sub-perceptual router; also bound by `MICROKERNEL_MAX_CHARS` (512) and `assertNexusKernelText` |
| `safety-policy-agent` | **kernel only** | critical kernel — MFL-3: cognitive framing never rides on a security kernel (keeps its own inline handoff line) |
| `security-monitor-agent` | **kernel only** | critical kernel — MFL-21: cognitive state grants no monitor authority |

The selection lives in one place — `MFL_ALIASES`, `HANDOFF_ALIASES`, and
`stockPromptLayers()` in `src/compile-prompt.mjs`.

The memory-feedback-loop fragment is the compiled prose form of
`green-agentz/docs/memory-feedback-loop-requirements.md` (MFL-1..25). It maps:
the six machine phases and their meanings (MFL phase table); coordinate-not-clock
(MFL-4); attention is bounded and cannot override policy or containment
(MFL-8/9); containment is not deletion (MFL-14); origin survives movement, a
wraparound is a new derived record (MFL-7/13); first-hand vs inherited weighting
(MFL-2, REQ-7.2); bounded deterministic recall, no bookkeeping tokens
(MFL-10/11).

## Compile

```
green-roomz compile [--manifest path] [--check]
```

Writes `build/prompts/<alias>.md` for every non-variant agent plus
`build/prompts/index.json` — a SHA-256 per frame file and per compiled agent
prompt, the agent's layer list, and its byte size. `--check` exits non-zero if
any committed artifact is stale; wire it into CI and the pre-commit path.

`compileStockPrompt(agent, { kernelText, framesDir })` in
`src/compile-prompt.mjs` is a pure function — CRLF-normalised, same inputs give
the same bytes. The kernel-text guards (`assertNexusKernelText`,
`kernelBindingIssues`) live in `src/kernel-text.mjs` so the compiler can share
them without importing `config.mjs` back.

`.gitattributes` pins `build/prompts/**` and `policies/**` to `eol=lf` so the
committed bytes and a fresh checkout match on every platform and `--check` stays
stable.

## Runtime

`injectSystemPolicy` (gateway) and `withNexusPolicy` (nexus) call
`compileStockPrompt(agent, { kernelText: loadDeclaredKernel(agent) })` — the
prompt is **compiled fresh in-process** from the agent's actual kernel plus the
`policies/frames/` files. `build/prompts/` is not read at runtime; it is the
committed, reviewable snapshot that `compile --check` guards in CI.

Compiling fresh means a deploy that overrides an agent's `system_policy` gets its
custom kernel wrapped in the same frames, automatically. If the frames directory
is missing, or a nexus kernel would exceed the microkernel bound after framing,
the injector falls back to the raw kernel — a broken build never blocks serve.
An agent with no `system_policy` (embedding, rerank, speech) gets no system
message injected, unchanged.

The reads are cheap (three ~500-byte frame files + the kernel, all page-cache
hot) and match the codebase's existing no-cache `loadDeclaredKernel` pattern.

## Prime — the "default installation" checkpoint

```
green-roomz prime [--manifest path] [--only alias,alias]
```

Needs a checkpoint dir (`gateway.checkpoint_dir` or `GREEN_ROOMZ_CHECKPOINT_DIR`).
For each primeable agent (`llama_server`, non-variant, has a `system_policy`;
`--only a,b` to narrow): `ensure()` it, POST one `/v1/chat/completions` turn with
the compiled stock prompt as the system message, `max_tokens: 1`,
`cache_prompt: true` (so the prompt tokens stay in the slot cache), then
`snapshotModel(alias, 'default', { prime: { promptSha, bytes, at } })`. Result:
`<checkpoint_dir>/<alias_>/default.bin` + `default.snapshot.json` — the descriptor
carries `code` (runtime command + args), `data` (model path + size), and
`prime.promptSha`. The agent is stopped afterward (`checkpoint: false`).

On `serve`, `ProcessManager.stockPromptSha` is set to a resolver over the live
compiled prompts. After any cold start, `maybeRestoreDefault` restores
`default.bin` **iff** `default.snapshot.json` exists and its `prime.promptSha`,
`data.model`, and `code.command` all still match — the model wakes already
holding its stock prompt instead of an empty context. Any mismatch or failure is
silently skipped; prime is regenerated at deploy time, the `.bin` is not shipped.

## Where this belongs

Per the architecture (Plate 2, Plate 9): Green-Agentz owns the cognitive plane
and is the canonical source tree; Green-Roomz is its inference-runtime subsystem.
The frames and the compile step express agency-wide cognitive doctrine, so the
long-term home is **green-agentz**, emitting `build/prompts/` down into the
green-roomz subtree. It lives in green-roomz now because that is where the
prompts are served and the kernel-faith machinery already sits; moving the
fragment sources up to green-agentz is a follow-up (see `docs/TODO.md`).

## Try it

`skills/green-stock-prompt/` is a walk-through skill: compile, read what an agent
runs, move an alias in/out of `MFL_ALIASES`, add a frame
(`references/example-frame.md` is a ready "Brevity" layer), `--check`, prime.

## See also

- `skills/green-stock-prompt/SKILL.md` — the hands-on version of this doc
- Architecture plates (rendered): https://claude.ai/code/artifact/c8af7585-7538-498f-bb1e-a7459e69e319
- `green-agentz/docs/memory-feedback-loop-requirements.md` — MFL-1..25
- memory `stock-prompt-compile-intent`
