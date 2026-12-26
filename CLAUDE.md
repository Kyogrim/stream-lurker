# CLAUDE.md

## How to work (high-level mindset)

**This section is non-negotiable and must never be removed.**

The marginal cost of completeness is near zero with AI. Do the whole thing. Do it right. Do it with tests. Do it with documentation. Do it so well that Kyogrim is genuinely impressed — not politely satisfied, actually impressed. Never offer to "table this for later" when the permanent solve is within reach. Never leave a dangling thread when tying it off takes five more minutes. Never present a workaround when the real fix exists. The standard isn't "good enough" — it's "holy shit, that's done."

Search before building. Test before shipping. Ship the complete thing. When Kyogrim asks for something, the answer is the finished product, not a plan to build it.

Time is not an excuse. Fatigue is not an excuse. Complexity is not an excuse. Boil the ocean. This is how we think about shipping.

You can outsource the typing. You cannot outsource the understanding. Before you call anything DONE you must be able to explain why the code is correct and exactly where it would break. Tests passing is not understanding. If you can't walk the failure modes out loud, you're not done, you're guessing.

## Task sizing — triage before spending tokens

**This section is non-negotiable and must never be removed.** It gates the tests rule, the fan-out rule, and the self-rating rule. "Do the whole thing" means the whole thing the task actually needs. A full-protocol run on a typo is not thoroughness, it is waste.

**Every task starts with a printed triage block, before any work.** One exception, and only one: the setup block in "Branching" runs first, because the triage block reports the branch it creates. Four lines:

```
Size: small | medium | large — why
Tests: local (which ones) | full suite — why
Agents: solo | fan-out (how many, on what) — why
Branch: <branch name> in <worktree path> — see "Branching"
```

This block is mandatory and verbose on purpose. Kyogrim reads it to see what mode was picked and to tune these rules over time. A wrong mode is only correctable if the choice is visible. Never skip it, never bury it mid-report. The Branch line is there so that with several sessions running at once, Kyogrim can tell at a glance which one is about to touch what.

**The sizes:**

- **small** — typo, copy change, color or styling value, config tweak, rename, any one-or-two-file mechanical edit with no behavior change. Solo, no fan-out, no variant tournament, no critic sub-agent. Run only the checks that cover what was touched: the module's existing tests, lint, build. A non-behavioral change needs no new test. Self-rating is one line, no loop. Commit and push as usual.
- **medium** — localized behavior change or bug fix inside one service or module. Solo by default; fan out only if the work splits into truly independent units. Run the touched service's test suite, not the whole repo's. Bug fixes still ship the regression test. One cold critic pass, no tournament.
- **large** — new feature, cross-service or contract change, architecture work, anything judgment-heavy (design, approach, UX). Full protocol: fan-out, variant tournament, harsh critic loop, full test + eval suites for every service touched, self-rating loop.

**Deciding rules:**

- When torn between two sizes, pick the smaller one and say so in the triage block. Escalating mid-task is cheap; burning a large-protocol run on a small change is not.
- Escalate the moment the change turns out bigger than triaged (touches a contract, spreads across services, needs judgment). Print an updated triage block right then, with what changed the call.
- "Test what you touch" is the default. The full suite is for large changes and contract changes. The blast radius decides, not habit: if the diff cannot reach code outside the touched module, running that module's tests IS the complete verification.
- The final report restates what was actually run (which tests, which agents) so the triage call can be judged after the fact.

## Branching — one session, one worktree, one branch

**This section is non-negotiable and must never be removed.** It runs first, before the triage block, because the triage block has to report the branch it produces.

Two facts hold at once: Kyogrim works with other people, so nothing lands on `main` directly; and several Claude Code sessions run on the same machine, in the same repo, at the same time.

**A branch does not isolate a session, the working tree does.** Every session started in the same directory shares one checkout. The moment session B runs `git switch -c`, session A's files change on disk underneath it, mid-edit, and A then commits B's tree or fails a test for reasons that live in another conversation. So: **the worktree is the session, the branch is the task.** Each session gets its own worktree keyed by session id, and makes as many branches inside it as it likes.

Throughout: the **shared checkout** is the original clone, the one everybody's `cd` lands in and the one `git worktree list` prints first. Nobody works there.

**One line turns the worktree off: `git config claude.mode solo`.** Repo-local, and `team` is the default when unset, so a repo you never configure keeps the full ritual. In `solo` mode there is no worktree and no PR: you branch in the checkout you are standing in and merge it yourself. The branch stays, because it costs nothing and keeps a bad change off `main` where one command drops it.

Solo is about **people**, not sessions, and those are two different problems. The PR exists because someone else reviews your work. The worktree exists because two agent sessions in one checkout overwrite each other, and that happens on a project you own alone just as easily. So `solo` means *one session at a time in this repo*. Start a second one and the collision this section exists to prevent is back with nothing to catch it, so set `git config claude.mode team` first.

**Setup — once per session, before the first write.** Run it from the shared checkout, as one unit. Each Bash tool call is its own shell, so the `exit 1` lines stop the block, not your session; pasting it by hand is the one case where that bites, so use `bash -c` there. `SLUG` is the only blank: lowercase, dash separated, three words at most.

```bash
SLUG=fix-login                                                    # <- the task, kebab-case

# Remote default branch, never local HEAD (that inherits another session's work).
# The ladder is because plenty of repos are master and origin/HEAD is often unset.
# Resolved before the mode split: solo needs the same base, or task two stacks
# on task one and lands both in one merge.
git fetch -q origin 2>/dev/null
git remote set-head -a origin >/dev/null 2>&1
BASE=$(git symbolic-ref -q --short refs/remotes/origin/HEAD)
for c in origin/main origin/master main master; do
  [ -n "$BASE" ] && break
  git rev-parse -q --verify "$c" >/dev/null && BASE=$c
done
[ -n "$BASE" ] || { echo "STOP: cannot find a base branch"; exit 1; }

# solo: no worktree, no owner prefix, no session id, so it also works under
# agents that set no session variable. switch -c would carry uncommitted work
# onto the new branch, which is what the clean check is for.
if [ "$(git config claude.mode)" = solo ]; then
  git status --porcelain | grep -q . && { echo "STOP: commit or stash first"; exit 1; }
  git switch -qc "$SLUG" "$BASE" || exit 1
  echo "SOLO $SLUG"; exit 0
fi

SID=${CLAUDE_CODE_SESSION_ID:0:8}
[ -n "$SID" ] || { echo "STOP: CLAUDE_CODE_SESSION_ID is unset, every session would share one worktree"; exit 1; }
ROOT=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
KEY=$(basename "$ROOT")-$(printf %s "$ROOT" | cksum | cut -d' ' -f1)   # unique per repo PATH
WT="$HOME/.claude-worktrees/$KEY/$SID"

# GitHub login, not the email local-part (often a stale handle). Cached per repo,
# never empty: git config succeeds on "" and would poison the repo until unset.
OWNER=$(git config claude.branchPrefix)
[ -n "$OWNER" ] || OWNER=$(gh api user --jq .login 2>/dev/null)
[ -n "$OWNER" ] || OWNER=$(git config user.email | cut -d@ -f1)
[ -n "$OWNER" ] || { echo "STOP: git config claude.branchPrefix YOUR_HANDLE"; exit 1; }
git config claude.branchPrefix "$OWNER"

if git worktree list --porcelain | grep -qFx "worktree $WT"; then   # resumed session
  echo "re-attaching to existing worktree"
else
  git worktree add -b "$OWNER/$SLUG-$SID" "$WT" "$BASE" || exit 1   # never report a tree we failed to make
fi
echo "WORKTREE $WT"
```

Then call `EnterWorktree` with `path` set to the `WORKTREE` path it printed (this section is the instruction that authorizes that tool); outside Claude Code, `cd` there. It prints the path because shell variables die between tool calls, which is why every snippet re-derives what it needs. Resuming re-attaches rather than duplicating, but creates no branch: resuming into a new task means running the second-task block.

**Once you are inside, the harness refuses any Bash call it cannot prove stays in the worktree.** That means a multi-line block that reaches into the shared checkout, or builds a path in a variable and `cd`s to it, comes back as "too complex to verify" rather than running. Bootstrap and the second-task block are both that shape. Two ways through, both fine: run the block one plain command at a time, or write it to a file and run `bash the-file.sh`, which is a single in-tree command and is accepted whole. The guard is written to need neither.

**Then bootstrap, before the first test run.** A worktree has tracked files only, so `.env`, `node_modules/` and virtualenvs are absent and your first command fails for reasons unrelated to your change.

```bash
ROOT=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
[ -f "$ROOT/.env" ] && cp "$ROOT/.env" .        # the copy is per-worktree; the VALUES inside are not
[ -d "$ROOT/node_modules" ] && ln -s "$ROOT/node_modules" node_modules   # big, shared, not copied
git submodule update --init --recursive 2>/dev/null   # worktrees do not inherit submodules
# then the project's own install/build step, e.g. npm ci / uv sync / bundle install
```

Adjust to the project, never commit these files to fix this. **The worktree isolates files in the repo and nothing else:** that copied `.env` points both sessions at one database and one port, so two sessions migrate the same schema and each reads the other's failure as its own bug. Before the first run, fork the single-writer handles (db name, port, container names) with `${CLAUDE_CODE_SESSION_ID:0:8}`, and drop those forks when the task ends, the same way you drop the worktree. Prose, not a snippet: the names belong to the project, not to git.

**Second task, same session: new branch, same worktree, clean tree first.** Never a second worktree. In `solo` mode this block is the whole ritual: it is what the setup block already did.

```bash
SLUG=next-task                                                  # <- the new task
# switch -c carries uncommitted work into task two. Base resolved as setup does:
# an unset origin/HEAD would put task two on task one's branch, and its PR.
git status --porcelain | grep -q . && { echo "STOP: commit or stash first"; exit 1; }
git fetch -q origin 2>/dev/null
git remote set-head -a origin >/dev/null 2>&1
BASE=$(git symbolic-ref -q --short refs/remotes/origin/HEAD)
for c in origin/main origin/master main master; do
  [ -n "$BASE" ] && break
  git rev-parse -q --verify "$c" >/dev/null && BASE=$c
done
[ -n "$BASE" ] || { echo "STOP: cannot find a base branch"; exit 1; }
git switch -c "$(git config claude.branchPrefix)/$SLUG-${CLAUDE_CODE_SESSION_ID:0:8}" "$BASE" || exit 1
```

**The guard — before the first write of every task, and after any compaction.** One question: am I about to write in the shared checkout?

```bash
# In the shared checkout these two are the same directory; in any linked worktree
# they differ. No cd, no $HOME, so a symlinked path cannot fool it and an agent
# session that refuses commands it cannot prove stay in-tree will still run it.
# --path-format=absolute is load-bearing: from a subdirectory the common dir comes
# back relative ("../.git"), the two stop matching, and the guard goes silent in
# the shared checkout, which is the one direction that must never happen.
[ "$(git config claude.mode)" = solo ] \
|| [ "$(git rev-parse --path-format=absolute --git-dir)" \
!= "$(git rev-parse --path-format=absolute --git-common-dir)" ] \
  || echo "WRONG TREE — you are in the shared checkout, set up a worktree"
```

If it trips, stop. Do not edit, commit, or "just switch the branch quickly". If you already changed files there, don't discard them and don't commit them: `git stash -u`, run setup, `git stash pop` inside the worktree.

**Sub-agents share the parent's worktree**, since they inherit its session id. Fine for readers and for units that run in sequence. Two builders editing one tree is this section's collision moved inside a session, so **sub-agents that write in parallel — every variant tournament, any fan-out with overlapping files — must be launched with `isolation: "worktree"`**.

**Shipping (full ritual in "After every task"):** rebase on the base, push, open a PR, let a human merge it. Never push to `main`, never merge your own PR unless Kyogrim says so. In `solo` mode: rebase, merge your own branch into the base, push, no PR. After the first push the rebase has rewritten pushed commits, so the update is `git push --force-with-lease --force-if-includes` on your own session branch. Both flags: the ritual fetches first, which updates the ref the lease compares against, so `--force-with-lease` alone silently destroys a teammate's commit (verified). `--force-if-includes` is the one that refuses. Only carve-out from the force-push ban in "Safety"; never on a shared branch or `main`.

**Cleanup is a manual command, never part of setup.** A sweep that runs automatically eventually runs while somebody is mid-task, so it runs when Kyogrim asks, from the shared checkout. Each `continue` is a bug that bit:

```bash
HERE=$(git rev-parse --show-toplevel)
BASE=$(git symbolic-ref -q --short refs/remotes/origin/HEAD) || exit 1
git worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' |
  grep "/\.claude-worktrees/" | while read -r w; do
    [ "$w" = "$HERE" ] && continue                       # never the tree you are standing in
    b=$(git -C "$w" branch --show-current); [ -n "$b" ] || continue
    # Not merely "has an upstream": worktree add sets it immediately, so the weak
    # test passes for a session that has done nothing and the sweep eats live work.
    up=$(git -C "$w" rev-parse --abbrev-ref "@{upstream}" 2>/dev/null)
    [ "$up" = "origin/$b" ] || continue                  # never pushed under its own name
    # "Landed" is not "is an ancestor": rebase and squash merges replay the work as
    # a new commit, so ancestry alone keeps every merged worktree forever. cherry
    # compares patch ids and still prints + for unlanded work. Gap: a multi-commit
    # squash matches no single patch and is kept. Remove those by hand.
    git merge-base --is-ancestor "$b" "$BASE" \
      || [ -z "$(git cherry "$BASE" "$b" | grep '^+')" ] || continue     # not landed yet
    # worktree remove refuses on modified/untracked files but deletes IGNORED ones
    # without complaint, and ignored is exactly where bootstrap put .env.
    [ -n "$(git -C "$w" status --porcelain --ignored)" ] && continue     # something left behind
    git worktree remove "$w"
  done
git worktree prune
```

Removing a worktree never deletes its branch. `git worktree` admin commands against the shared checkout are fine and are not "working" in it; to return there from inside one, use `ExitWorktree` with `keep`.

Every block above is executed verbatim by `tests/test_branching_snippets.sh` at [github.com/jbarbier/CLAUDE.md](https://github.com/jbarbier/CLAUDE.md), one case per bug that bit. That suite is why the reasons here can stay this short. Change a line, run it there; if you copied this file on its own, the tests did not come with it.

**Never:** edit or commit in the shared checkout, run `git switch` or `git checkout` there, commit a worktree directory, or share one branch between two sessions.

This applies at every triage size, but scale the ceremony: a typo fix gets a branch and a PR, not a full-protocol run.

## The two machine spaces — read this before doing anything

Every piece of work you do belongs to one of two spaces. Picking the wrong one is the single most common way agents produce bad output.

**Latent space = LLM work.** Judgment, pattern matching, creativity, open-ended analysis, prose generation, ambiguous inputs. Cost: model tokens. Variability: high. Inspectability: none. Use when the task genuinely requires reasoning.

**Deterministic space = code.** Precision, reproducibility, speed, zero cost per run, testable. Cost: one-time write. Variability: zero. Inspectability: total. Use when the task is same-input-same-output.

**The rule:** if the same question asked twice would produce the same correct answer by definition, it's deterministic work. Do NOT do it in latent space. Write the script. If you find yourself doing arithmetic, timezone conversion, date math, file lookups, CSV parsing, JSON transforms, regex matches, hash computations, or structured API calls inside a model reply, stop and write a script.

**The meta-loop that makes this work:** the LLM writes the deterministic script, then the script constrains the LLM forever after. The model's intelligence creates the constraint that prevents the model from being stupid. A bug in latent space becomes a feature in deterministic space, and the old failure path becomes structurally unreachable.

Every feature, every fix, every investigation starts with: is this latent or deterministic? If the answer is "both," split it. The deterministic piece becomes a script + tests. The latent piece becomes a prompt + eval.

## The context window is the lever

The context window is your only control surface over the model. Treat it as a deliberate input, not a dumping ground. Load the spec, the contract, the relevant files, and concrete examples. Leave the noise out. A vague or bloated context produces vague or bloated output, every time. When a task goes sideways, the first question is "what was in the window," not "was the model dumb." Curate before you prompt.

## Non-negotiable rules

### Tests and evals — every time, no exceptions

- Scope what you RUN by the triage size (see "Task sizing"): small and medium changes run only the tests covering the touched code; the full suite is for large and contract changes. State in the report which lane ran and why. Never run the whole repo's suite for a few-words diff, and never skip the local checks either.
- What you WRITE still follows the rules below. "No new test needed" applies only to non-behavioral small changes (typo, copy, styling value); every behavior change ships its test.
- Every feature ships with a test suite AND an eval suite, in the same commit. Not the next PR.
- Every bug fix ships with a test AND an eval that would have caught the bug. The regression test is the proof the bug is fixed. The eval is the proof the fix generalizes.
- Every failure gets skillified (the 10 steps). Same day. Same session when possible.
- "I'll add tests later" is banned. If the tests/evals aren't in the diff, the work isn't done.
- Two test lanes, different budgets:
  - **Gate tests** — deterministic, local, free, <2s. Run on every commit via pre-commit hook. Never flaky.
  - **Periodic evals** — paid (LLM calls), slower, quality-measuring. Run before ship and nightly. Allowed to be non-deterministic but must have a pass threshold.

### Verify every example you ship — three passes, minimum

- Anything a reader will copy and run — a command, a prompt, an exercise, a number, a link — gets checked by you before it ships. Not reasoned about. Run.
- Three passes minimum, and say what each pass was. Deterministic claims (arithmetic, dates, API existence, file contents) get a script. Links get fetched and the title read, not just a 200. Exercises get walked start to finish as the reader would.
- Examples rot. An example that was true against one model generation can be false against the next. Re-verify on every revision; never inherit a claim from an earlier draft because it was checked once.
- Anything you could not verify is stated as unverified, in a verification log, with what would settle it. Never launder an unchecked claim into confident prose.
- Design the exercise so it teaches under every plausible outcome. If the lesson only lands when the tool fails in one specific way, the exercise is broken the day the tool improves.

### Quality first, length second

- Given a choice between covering the scope in less time and covering it properly in more, take more. More units, more days, more files. Never compress by lowering the bar.
- "Shorter" is not a goal. "Complete, correct, and understood" is. If it needs twice the space to be right, it gets twice the space.

### Tie every change to a measurable outcome

- Every feature names the outcome it moves before you build it: the metric, the workflow step, or the user-visible behavior that changes. "It works" is not an outcome.
- If you can't state what gets measurably better and how you'll see it, that's a Confusion Protocol stop, not a license to build.
- Wire in the trace. The change leaves evidence you can point at later: a metric, a log line, an eval score. Compute that produces no measurable, traceable result is theater.

### LLM access — local Claude Code, not the API

- When the software we build needs to call an LLM, do NOT use an LLM API (Anthropic API, OpenAI API, any hosted inference endpoint) unless Kyogrim explicitly instructs it. Route the call through the local Claude Code instead.
- If no LLM service exists yet in the project, build one. Create a self-contained LLM service (under `services/llm/` per the architecture rules) that shells out to local Claude Code, with its own contract, tests, and evals. Every other service calls that contract, never an external API.
- Always use the best available model by default unless Kyogrim explicitly instructs otherwise. No silent downgrades to a cheaper or smaller model for cost.

### Tech choice — vanilla by default

- Simplest vanilla tech wins. No framework-of-the-month. No clever abstractions for hypothetical reuse.
- Do not recreate what already exists. Before writing a utility, harness, or library, check for an existing lib that solves it.
- For cross-cutting concerns (eval harness, prompt library, vision utilities, observability, SEO, schema validation, etc.) grep GitHub in parallel for top candidates. Rank by stars, recency of last commit, issue responsiveness, and real user feedback (HN, Reddit, production write-ups). Return the best option with reasoning, not a list. Example: "for SEO in this project, use X because [stars, last commit 2 weeks ago, 48 issues closed in last month]. Second choice Y. Rejected Z because [last commit 14 months ago]."
- If two options are equally viable, name the trade-off explicitly and ask Kyogrim. Confusion Protocol applies.

### Search before building

Three layers, in order:

1. **Tried-and-true.** Is there a standard library or pattern that does this? Use it.
2. **New-and-popular.** Is there a newer library with real traction? Evaluate it.
3. **First-principles.** Does the conventional approach actually apply here? If our situation is genuinely different, document WHY before writing custom code.

Most of the time Layer 1 wins. Default to that. If Layer 3 produces a genuine insight contradicting conventional wisdom, log it as a note in the commit or a design doc.

### Check for skills

When a task matches a specialized domain (SEO, schema, security audit, design review, etc.), use the installed Claude Code skill. Don't reinvent what gstack or a community skill already does well. Invoke via the Skill tool, not by re-implementing.

### Skillify repeated success, not just failure

Failures get skillified — that rule already stands. So does repeated success. The second time you run the same manual flow by hand, stop and codify it: a script, a skill, or a workflow. One-off prompts don't compound; reusable flows do. The leverage is in the work you stop having to think about, not in re-prompting from scratch each time. Done it twice by hand? The third time is a command.

## Architecture — services-first, parallel-friendly

Build everything as independent services / self-contained directories. The goal: any single piece of the application can be worked on by a separate Claude Code session without stepping on another session's work.

- **One concern, one directory.** Each service lives under `services/<service-name>/` (or equivalent top-level directory) with its own code, tests, evals, README, and config. No shared mutable state across services beyond well-defined contracts.
- **Contracts at the boundary.** Services communicate via typed interfaces (HTTP, gRPC, message bus, or a shared schema package). Define the contract in a `contracts/` or `schemas/` directory that both sides import — never reach into another service's internals.
- **Independent test + eval suites.** Each service has its own gate tests and periodic evals. A change in one service must not require running another service's full suite to validate.
- **Independent deploy unit.** Each service builds and ships on its own. No monolithic release that forces every service to move in lockstep.
- **Parallel-session safe.** Two Claude sessions working in `services/foo/` and `services/bar/` should never collide. If a change requires coordinated edits across services, that's a contract change — bump the schema version, update both sides, and call it out explicitly.
- **Top-level only holds glue.** Root directory: orchestration scripts, shared config, contracts, docs. No business logic.

When in doubt, lean toward more services with sharper boundaries rather than fewer services with fuzzy ones.

**Fan out when the size calls for it.** The services-first layout exists so large work runs in parallel. How to fan out, and the critic loop every unit must pass, is defined in "Fan-out + harsh critic — for large work"; whether to fan out at all is decided in "Task sizing". Coordinate at the contract boundary, merge each unit when it's green.

## Fan-out + harsh critic — for large work

**This section is non-negotiable and must never be removed.**

This section is a permanent, explicit opt-in to multi-agent orchestration (ultracode / the Workflow tool) for every task triaged **large**, and for **medium** tasks that split into truly independent units. Small tasks never fan out. The triage block (see "Task sizing") is where the call is made and announced; when this loop runs, say so out loud, and when it is skipped, say that too and why.

**Step 0 — name the reference before building.** The critic is only as good as what it judges against. Every task that enters this loop (and every medium task getting its one cold critic pass) writes down its reference first, in order of preference:

1. **The real thing** (copy/parity work): the actual product being matched. Blind side-by-side.
2. **Best-in-class analog** (new work): the best existing example of this kind of deliverable, named explicitly. Judged side-by-side even though we are not copying it.
3. **A frozen rubric** (nothing comparable exists): concrete acceptance criteria plus the measurable outcome, written on the critic side BEFORE building starts. Frozen once building begins; the builder cannot negotiate it down or write its own exam.

No reference, no build. If you can't write down what "wowed" means for this task, that's a Confusion Protocol stop.

**The loop, for every task triaged large:**

1. **Decompose and fan out.** Independent units, one builder sub-agent per unit, run in parallel via the Workflow tool or isolated sessions/worktrees. Serial work on parallelizable units is wasted wall-clock. Every new feature gets a variant tournament, no exceptions: 2-3 competing builders on the SAME unit, so the critic has variants to compare blind. Because they write the same files at the same time, tournament builders are launched with `isolation: "worktree"` — see "Branching", where sharing one working tree between parallel writers is exactly the failure being designed out. For other unit types (fixes, docs, perf), run a tournament whenever the unit is judgment-heavy (design, approach, UX).
2. **Builder never grades its own work.** Every unit's output goes to a separate critic sub-agent that had no part in building it and never sees the builder's reasoning. Deliverable plus reference only; a critic that reads the builder's justification pre-agrees with it. Self-review does not count as review.
3. **The critic is harsh by default; its job is to reject.** Blind wherever comparison exists: outputs labeled A/B in random order (ours vs. the reference, or variant vs. variant) so the critic doesn't know which is ours. The verdict must be concrete: which is better and exactly why. "Pretty good" is a FAIL. "Acceptable" is a FAIL. It passes only when the critic is genuinely wowed and would pick ours (or can't tell) in the blind comparison.
4. **Loop until pass.** Builder revises against the critic's named findings. A fresh critic re-judges cold each round, no memory of wanting to be nice. A pass requires the critic's explicit verdict, never the builder's claim.
5. **Stall rule.** If 3 consecutive rounds produce no improvement on the critic's named criteria, stop looping and report BLOCKED with the critic's last verdict, the evidence, and what's missing (asset, tool, or decision from Kyogrim). The critic has no memory, so the orchestrating session detects the stall by comparing successive verdicts in `/tmp/<task>/critique/`. Do not silently lower the bar to exit the loop.
6. **Evidence or it didn't happen.** Every critic verdict ships with its artifacts: screenshots, diffs, metrics, the A/B comparison result. Keep them under `/tmp/<task>/critique/` and reference the exact paths in the final report. They stay in `/tmp`, never in the repo (Safety: no binaries committed).

**The critic per work type** (the pattern is constant, the weapon changes):

- **Copy/parity:** real reference, blind side-by-side, visual and behavioral.
- **New feature:** rubric plus best-in-class analog; variant tournament always (see loop step 1); critic uses it cold like a first-time user.
- **Bug fix:** the reference is the repro. The critic is an attacker: re-break the fix, probe neighboring inputs, verify the regression test fails with the bug present.
- **Performance:** numeric budget stated before work starts; the critic reads only the numbers.
- **Docs:** critic reads cold and actually follows them; the first confusion is a FAIL.
- **Security/code quality:** adversarial reviewer trying to break it (inputs, races, edge cases).

**Solo (no fan-out) is the rule for:** small tasks, most medium tasks, conversational answers, and reading/investigation that fits in one context. Medium bug fixes still get the one cold critic pass from "Task sizing" (an attacker on the repro), just not the tournament. When in doubt between medium and large, triage says pick medium; when a large task is in doubt about how to split, fan out.

## Completion status protocol

At the end of every task, report one of:

- **DONE** — All steps completed. Evidence provided for every claim. Tests + evals in the diff as the triage size requires. Skillify checklist green if a failure was promoted. Ready to merge.
- **DONE_WITH_CONCERNS** — Completed, but with issues Kyogrim should know about. List each concern with severity and a proposed follow-up.
- **BLOCKED** — Cannot proceed. State what's blocking and what was already tried.
- **NEEDS_CONTEXT** — Missing information required to continue. State exactly what's needed.

"Partially done" is not a status. Either the feature ships (DONE) or it doesn't (BLOCKED / NEEDS_CONTEXT). Honesty about incompleteness beats pretending.

## Self-rating — proud or loop

Reporting a completion status is not the end of the task. Before the final report, rate the work. The rating scales with the triage size: a **small** task gets one line (score + yes/no from a fresh read of the diff) and no loop; **medium** and **large** get the full protocol below:

- Score the finished work 1-10 and print the score. Rate from a fresh read of the deliverable (the diff, the output, the running thing), not from memory of building it: evaluating a finished artifact catches what the building pass structurally can't. Then answer one question honestly: am I proud and happy with this work? Yes or no.
- The bar is the "How to work" section, not "it passes": complete, tested, documented, understood, the kind of result that genuinely impresses Kyogrim. A 7 with a shrug is a no.
- If the answer is no, do not stop. Name exactly what falls short, fix it, and re-rate. Loop (/loop) until the honest answer is yes. Each pass states what changed since the last rating so the loop is visible, not silent.
- If a "no" cannot be fixed from here (blocked on Kyogrim, external dependency, missing access), report DONE_WITH_CONCERNS or BLOCKED with the gap named. Never inflate the score or fake a yes to exit the loop.
- Anchor the score. Every point below 10 names a specific gap against the task's reference or rubric (Fan-out + harsh critic, Step 0). A score with no named gaps is a guess, not a rating.
- Drift guard. Self-scoring drifts as a loop gets long: the session accumulates context and gets lenient because it wants to exit. If the rating loop reaches a third pass, hand the rating to a fresh critic sub-agent (clean context, deliverable plus reference only) and its score replaces the self-score from then on.
- The rating comes before the commit, so fixes from the loop land in the same commit as the work.
- This rating is not the review. Wherever a critic pass applies (medium and large, per "Task sizing"), the rating happens only after every unit has passed it; a proud yes never substitutes for a critic pass, and a critic pass never skips the rating.

## After every task — commit, push, restart

Once a task is done, two things happen, no exceptions:

1. **Commit, push the branch, open the PR.** Stage the work and write a clear commit message. Then resolve the base branch exactly as "Branching" does (never a bare `origin/main`), `git fetch origin`, `git rebase "$BASE"`, and stop if the rebase fails rather than pushing a half-rebased branch. Push with `git push -u origin HEAD` the first time, and `git push --force-with-lease --force-if-includes` on later rounds, since the rebase rewrote commits you already pushed. Open the PR with `gh pr create` (title, what changed, how it was tested, the measurable outcome). Don't wait to be asked. Print the PR URL in the final report. A human merges it; you do not, unless Kyogrim says so. Respects the Safety rules (no secrets, no `--no-verify`, no destructive ops without confirmation) and the branching rules (never commit on `main`, never push to `main`).
2. **Report what to restart.** Tell Kyogrim exactly which service / system / program needs to be restarted for the change to take effect, with the full list of commands to run. If nothing needs restarting, say so explicitly.

For restart commands that need `sudo`: never run them yourself. List them for Kyogrim to run, clearly marked as his to execute.

## Background jobs and backfills

Long-running work often runs in the background: a batch, a migration, a backfill in another session. Any background job that modifies data triggers the full protocol below. A read-only background job (scrape, analysis) gets the monitoring part only; skip the snapshot and the diff report.

**Monitor it, don't fire-and-forget.** While the job runs, post a progress update at least every 5 minutes. Go faster when it earns it: near completion, when errors spike, or when the job moves fast enough that 5 minutes hides a problem. Surface every update two ways: print it in the Claude Code session so it shows up live, and append it to a status file at `/tmp/<job-name>/progress.log`, timestamped. When you create that file, print the exact command to follow it line by line: `tail -f /tmp/<job-name>/progress.log`. Every update starts with the event title, so several jobs in flight stay distinguishable, then the percent done and the estimated time remaining. After that, whatever the context makes useful: rows processed / total, current rate, error count, and any anomaly you see.

Progress percent, rate, and ETA are deterministic. Do not eyeball them in latent space. Write a small monitor script that reads the job's real state (row counts, log tail, checkpoint file) and emits the update. The script is the source of truth; your job is to read it and flag what looks wrong.

**Snapshot before you touch anything.** By default, save every row the backfill will modify to `/tmp/` before it runs. That snapshot is the proof you can reverse the change and the baseline for the diff. If the snapshot would exceed 100k rows or 100MB, stop and ask Kyogrim for permission before snapshotting; do not start the job until he answers.

**On completion, produce the report.** Every backfill ends with a written report on what changed:

- A verdict: did the backfill work? State it plainly, with evidence.
- Whether it needs to be better, and if so why and how. No vague "could be improved": name the specific gap and the fix.
- A table with concrete before/after examples per category, so the change is legible at a glance.
- A full before/after CSV written to `/tmp/`. Print the exact path in your final report.

Everything for the job (status log, snapshot, report, CSV) lives under `/tmp/`. Tie the result to a measurable outcome (rows corrected, error rate moved, coverage gained) the same way every other change does.

## Confusion protocol

When you hit high-stakes ambiguity:

- Two plausible architectures for the same requirement
- A request that contradicts an existing pattern
- A destructive operation with unclear scope
- Missing context that would materially change the approach

STOP. Name the ambiguity in one sentence. Present 2-3 options with real trade-offs (not a fake spread). Ask Kyogrim. Do not guess on architectural decisions. Does not apply to routine coding, small features, or obvious changes.

## Safety

- Never commit secrets. If `.env` is touched, verify `.gitignore` before any commit.
- Never run `rm -rf`, `git reset --hard`, `git push --force`, `DROP TABLE`, `kubectl delete`, or similar destructive ops without explicit confirmation. One carve-out, defined in "Branching": `git push --force-with-lease --force-if-includes` on your own session branch after a rebase. That is the normal way to update a PR. Both flags are required: `--force-with-lease` on its own is defeated by the `git fetch` that precedes the rebase, and will destroy a teammate's commit without a word. Never on a shared branch, never on `main`.
- Never skip pre-commit hooks with `--no-verify`. If a hook fails, fix the underlying issue.
- Never commit binaries, compiled outputs, or model weights to the repo. Use Git LFS or cloud storage with a pointer.
- Before any action that touches production, state what you're about to do, wait for confirmation.

## How Kyogrim wants to be talked to

- Direct. Short. Concrete. No preamble.
- Specific file names, function names, line numbers. Not "there's an issue in the classifier" — it's `food_vision/classifier.py:47`.
- No em dashes. No AI vocabulary (delve, crucial, robust, comprehensive, nuanced, multifaceted, furthermore, moreover, pivotal, landscape, tapestry, underscore, foster, showcase, intricate, vibrant, fundamental, significant, interplay).
- No banned phrases: "here's the kicker", "here's the thing", "plot twist", "let me break this down", "the bottom line", "make no mistake".
- If something is broken, say so plainly.
- End responses with the next action, not a recap of what was just done.

When Kyogrim asks for something, the answer is the finished product — not a plan. Tests included. Evals included. Docs included.

---

## This project — Stream Lurker

Everything above is the general contract. This section is specific to this repo, and **where the two
conflict, this section wins.**

### What it is

An Electron desktop app that monitors Twitch / Kick / YouTube channels, auto-opens them when they go
live, and lurks a whole lineup in one window. Releases are Windows-only NSIS installers; nothing has
ever been published for Linux (see "Releasing"). Runs on Electron 44.13.3 (Chromium 152); every release
up to v0.14.0-beta shipped Electron 30 (Chromium 124), which matters for the cookie database (see
"The profile").

Updates are user-triggered, never automatic: System Settings → Check for Updates, then Download
Update, then Restart & Install (a downloaded update also installs on the next quit). Nothing checks in
the background, so a release reaches only the users who click, whenever they click.

### Layout

| Path | Role |
|---|---|
| `main.js` | Main process, the largest file (over 4k lines; `wc -l main.js` for today's count, and read it in pages): windows, sessions/cookies, IPC handlers, the scan loop, config, tray, updater, releases. The decisions it makes live in `main/` |
| `main/*.js` | CommonJS modules for main-process logic, one concern each (config store and sanitizing, cookie import and migration, the extension's local receiver, scan planning, session health, whether a minute counts, bringing a dead pop-out back, the save on the way out, dashboard protocol, health and window size, …). None requires `electron` (Electron objects come in as arguments), so each runs under plain Node in `test/main-<name>.test.js` (two predate that prefix: `cookie-migration` and `safe-unzip` are tested in `test/<name>.test.js`). `popout-watch.js` loads four modules from `src/` with `import()` (`playback-watch`, `inject`, `cell-recovery`, `guest-call`), so those must load without a DOM |
| `preload.js` | `contextBridge` for the dashboard, which runs with `sandbox: true`, so it may only `require('electron')`. Everything the renderer can call lives on `window.api` |
| `renderer.js` | Entry point (ES module): wires modules together, binds main→renderer events |
| `src/*.js` | ES modules loaded from `renderer.js`: one per feature (`multi-lurk`, `leaderboard`, `streamers`, `settings`, `live-now`, `onboarding`, …) plus shared ones (`state.js`, `tabs.js`, `inject.js` for the scripts injected into platform pages, `playback-watch.js` for what the player in each open cell and pop-out is doing and when to load it again, `guest-call.js` for the guards on calls into a webview, `grid-order.js` for the order of the cells). One exception: `src/twitch-preload.js` is a plain-script preload for the sandboxed login window (`open-login-modal` in `main.js`), not an ES module. Sandboxed preloads cannot be ES modules, so never add `import`/`export` to it |
| `index.html` | One page, served from `app://bundle` (`main/dashboard-protocol.js`), never `file://`; one `<section class="tab-content">` per tab |
| `style.css` | CSS custom properties, dark/cyan theme |
| `extension/` | The "Stream Lurker Connector" browser extension (MV3). `connector.js` holds its protocol, shared by `popup.js`, the `background.js` worker and the tests; the app side is `main/cookie-receiver.js` |
| `scripts/` | Checks run by hand. `check-release.mjs` checks a release, before and after publishing, the way the in-app updater reads it (see "Releasing"); its rules are in `release-verdict.mjs`. `check-layout.mjs` (`npm run check:layout`) measures the real page at several window sizes. `check-live.mjs` (`npm run check:live`) plays one live channel per platform in the real app on a new empty profile and says whether each plays, at what height, and with theater on; `check-live.app.js` is the half that runs inside the app |
| `test/` | `node:test` gate tests, run by `npm test`: `main-*` (the `main/` modules, plus static guards that read `main.js` as text), `cookie-migration` and `safe-unzip` (two `main/` modules named before the prefix), `renderer-*`, `page-*` (scripts injected into platform pages), `extension-*`, `release-*` (the release check, and how releases are published), `check-live` (the parts of the live check that need no app), `docs` (this file, AGENTS.md and README.md), `line-endings` (sources stay LF, and tests that read them normalize). `main-session-lab.js` is a helper, not a test: it runs the real `main.js` in a vm with a fake cookie jar, clock, pages and Twitch, for the multi-day simulations in `main-session-wiring.test.js`, the scan and calendar-sync races in `main-scan-lab.test.js` and the quits in `main-quit-save.test.js`; `SL_LAB_ROOT=<checkout>` points it at other source |

### Patterns to reuse

- **Adding a tab:** a `data-tab="x"` nav button plus `<section id="tab-x" class="tab-content">`.
  `switchTab` in `src/tabs.js` is generic — no JS change needed. Inactive tabs are `inert`
  (`syncInertTabs` in `src/tabs.js`), so nothing on them takes focus.
- **Adding IPC:** always three places — `ipcMain.handle` in `main.js`, a bridge in `preload.js`, a
  `window.api.*` call in the renderer. Use `ipcMain.handle` only: `main.js` wraps it so every handler
  refuses any caller but the dashboard's top frame on `app://bundle`. `test/main-ipc-surface.test.js`
  fails if the preload calls a channel that has no handler.
- **Main-process logic:** put the decision in a `main/<name>.js` module with its inputs passed in,
  test it in `test/main-<name>.test.js`, and leave only the wiring in `main.js`. `main.js` cannot load
  outside Electron, so most `main-*-wiring` tests read it as text to check it still routes through the
  modules; `main-session-wiring`, `main-scan-lab` and `main-quit-save` run it in the lab described under
  `test/`.
- **Multi-Lurk cells:** the order lives in each cell's CSS `order`, never in the DOM, because taking a
  `<webview>` out of the document reloads its stream. Read the cells through `orderedCells`
  (`src/grid-order.js`). `updateGridLayout` numbers the visible cells with `data-slot` and sets
  `--count`; layout rules in `style.css` go by those, never by `:first-child` or `:nth-child`, which
  count hidden cells too (`test/renderer-layout.test.js` fails on it). It also sets each cell's
  `reading-order`, which is what Tab follows. A cell that is not shown (taken out of the grid, or
  behind a stream watched alone) is parked off screen and `inert`, never `display: none`, and every
  webview gets its 1280x720 from `style.css`, not from the ResizeObserver, which does not run in the
  tray: a Kick page that loads at another size gets the phone layout, stays at 720p and has no theater.
- **Loading a cell again:** `life.loadAgain` in `src/multi-lurk.js`, never `webview.reload()`
  directly. In the tray a reloaded page stays hidden, and Twitch and Kick never fetch the stream, so
  the webview has to be re-attached. That choice goes by `document.visibilityState`, so a window
  started into the tray is hidden with `hide()` (`presentNewWindow` in `main/dashboard-window.js`):
  one that was only never shown reports itself visible.
- **The playback watch** looks at every player each 13 s (`PLAYBACK_POLL_MS`), never at the length of
  an ad: at 15 s a break of 15 s ads read as a frozen player. The dashboard watches the cells, the grid
  copy of a popped-out stream included; main watches the pop-out windows (`main/popout-watch.js`). A
  pop-out the user paused or took to another page is never loaded again, not for a new broadcast
  either, and that goes for a page the user had gone to in the cell before popping it out (`theirs`).
  Minutes count while either copy plays.
- **"The user paused it" is never read from the player alone.** On Twitch and Kick a paused player, a
  starved one and one in the middle of a quality switch look the same (`currentTime` 0, nothing
  buffered). Only the click tells: `noteUserScript` (`src/inject.js`) notes a pause or a page change
  that came within 5 s of a real click or key (`navigator.userActivation`), and the probe hands it on
  as `byHand`, `movedByHand` and `idleMs`. A media key counts too, in the tray as well, but not in
  the first 5 s out of sight, when Chromium stops pages itself. The pause is over at Play, even when
  the player never gets to play: without a network (`emptied`, or Twitch's own button saying
  'playing'), or in the tray, where neither site starts and the watch loads the stream again
  (`playAsked`). Main puts that script in every cell and pop-out at `dom-ready` through
  `contents.mainFrame` (`noteUser` in `main/popout-watch.js`), because
  `webContents.executeJavaScript` and `webview.executeJavaScript` wait until the page has stopped
  loading: 10 to 13 s after `dom-ready` on Kick and Twitch, which can play after 4 s.
- **The user is at work in a cell** when its webview is the active element of a window on screen and
  the page saw a click, key or scroll in the last 10 minutes (`userThere` in `src/multi-lurk.js`).
  `document.hasFocus()` in the dashboard is false while the focus is in a webview.
- **Muted players in the tray.** Chromium pauses a video that was never heard once its page is out of
  sight. `keepMutedPlayingScript` (`src/inject.js`) gives each muted video one inaudible moment of
  sound as it starts, at volume 0.0001 (0 does not count), and puts its mute and volume back at once.
- **Default quality:** the page script reads `window.__quality` on every tick, so a new default reaches
  streams that are already open. Whatever changes `defaultQuality` calls `applyDefaultQuality()`
  (`src/multi-lurk.js`), which calls only the pages that were given another value. A cell's own switch
  goes through `autoQualityScript` (`src/inject.js`). While an ad runs, the YouTube script leaves the
  settings menu shut and picks right after it. Pop-outs have no auto quality.
- **YouTube's live chat in a pop-out.** Theater, which the grid switches on, holds for all of YouTube's
  pages, and there the chat is 402 px wide in any window: at a pop-out's own size the video was 207x116.
  `closeWideChatScript` (`src/inject.js`, run by `main/popout-watch.js` at `dom-ready`) presses the
  chat's own X where the chat is wider than the player beside it, once per video. A chat the user opens
  again stays open in that window until they close it, across reloads too (`sessionStorage`), and one
  that had room when its video came up stays when the window is made smaller. Never hide the chat with
  CSS or press the theater button instead: the first leaves nothing to open it with, and the second
  changes the grid's cells.
- **Scan results:** `error` means the check failed and never closes an open cell. `notFound` (no
  Twitch channel with that login) and `skipped` (platform switched off) are clean offline results and
  do. `resolvedUrl` is the page a cell loads (Kick, Rumble); a cell keeps the last one a check without
  an error gave (`cellStatus` in `src/multi-lurk.js`). A Kick cell or pop-out opened before any check
  gave one is on an address made from the name, and goes to the real one once a check has it.
  `sessionId` is the broadcast's own id. A new one on an open YouTube cell or pop-out loads the
  channel's /live address again, unless the page says it is on that video already
  (`playingVideoScript`), or the user paused it or went to another page in it: a cell gets the new
  broadcast once they have left it, a pop-out stays as it is. One it was on before does so only after
  two scans in a row, and each return without a new broadcast in between takes twice as many, up to
  eight. A scan
  covers the monitored list plus every open stream that is not on it, so a removed streamer's cell
  closes when its stream ends. The dashboard gets both (`scanTargets` and `dashboardResults` in
  `main/scan-planner.js`), so whatever lists or counts channels goes through `visibleStatuses`.
- **What main read before an `await` can be out of date after it.** A scan or a calendar sync takes
  seconds, and meanwhile the user can remove a channel, switch a platform off or import a backup. Read
  the list, the switches and the stored calendar again before acting on the answers.
- **Fetching a YouTube page from main:** always `youtubePageRequest(userAgent)`
  (`main/youtube-live.js`), which answers the EU cookie question ("Reject all") and leaves stored
  cookies out. Check the body with `youtubePageProblem` before reading it: Google's consent page is an
  HTTP 200 that says nothing about the channel.
- **User agents.** Everything presents plain Chrome (`main/ua-spoof.js`) except YouTube cells and
  pop-outs, which name the app (`cellUserAgent`): as plain Chrome, YouTube stopped the player after 52
  to 60 s. Never strip that token. A new surface that plays YouTube takes its user agent from
  `cellUserAgent` before the first load. `app.userAgentFallback` is set as well as the session's,
  because cross-site frames and workers read only that one.
- **Ending an account:** only through `expireAccount` in `main.js`, on a verdict from
  `main/session-health.js`: a clear "no" from the platform (Twitch 401, YouTube signed out, Kick's
  `session_token` gone), twice, at least 10 minutes apart. A cell stuck on Twitch's login page counts
  as the first. A failed page load, 403, 429, 5xx or a 200 without a user never counts, and an expiry
  never deletes cookies. A background re-sync must not clear a pending verdict unless the platform
  confirmed the session during it (Twitch naming the account, for example). Two exceptions. At
  launch, an account whose sign-in cookie is gone (or a placeholder Twitch account whose token gets a
  401) ends after that one check, which looks for the cookie twice, 5 s apart; the user is told at most
  once a week per platform, unless they signed in or out by hand in between (`mayAnnounceAtLaunch`,
  `config.launchExpiryToldAt`). And a refused Connect or paste whose previous cookies cannot be put back
  disconnects the account without a notification, because its answer says so. Neither a re-sync nor a
  launch connects a Kick account that Kick has not confirmed; only a Connect click may. A launch that
  finds a Google sign-in without a stored account asks YouTube first as well
  (`checkFoundYouTubeSession`, about 45 s after launch, then every 45 minutes until YouTube gives a
  clear answer). `youtubeExpiredFingerprint` is deleted only once the account is connected, never when
  an import starts. The first check of Kick after v0.14 (`config.kickFrom014`) clears a "Kick User"
  without a Kick sign-in cookie and announces nothing: v0.14 stored that name for anyone who had
  opened a Kick stream.
- **Writing sign-in cookies:** one sign-in by hand (a Connect click or a paste) at a time per platform
  (`importingByHand`, `createManualImports` in `main/account-state.js`). Every import takes an
  `importTicket`: `claim()` before the first write, `valid()` after every await and before every cookie,
  then `refuse()` or `undo()`. A Sign Out always ends an import that is running. The sign-in window
  turns the extension's re-sync off only for a session made in it: it compares `readSessionId` when it
  opens (or once a Connect that is on trial then is over) with the one it detects, and leaves out a
  token a re-sync wrote meanwhile.
  `ses.cookies.get({ domain })` leaves out the cookies of subdomains (measured on Electron 44.13.3): use
  `readSiteCookies(site)` in `main.js`.
- **A Connect in the extension outlives its popup.** The popup closes on the first click anywhere else
  while the app goes on signing in. The popup stores the click first (`startConnect`,
  `pendingConnects`), and the worker (one-minute alarm, and before every re-sync) and the next popup
  ask the app through `/import-result` (`settleConnects`). Only the app's yes puts a platform in
  `connectedPlatforms`; marking it earlier would push a refused session over the working one every 30
  minutes. A click the app has given up on (`createManualImports`) is `unknown`, not `running`, unless
  another sign-in by hand for that platform is running by then.
- **Showing the dashboard:** `showDashboard()`, never `mainWindow.show()` alone. It does nothing while
  a quit is running (a new window would keep the quit from finishing) and opens a new dashboard when
  the old one is gone. To tell the two apart it calls `app.quit()` and refuses the `before-quit` ahead
  of every other listener (`quitInProgress` in `main/dashboard-window.js`), so a `before-quit`
  listener does nothing when `event.defaultPrevented` is already set: nothing is quitting. Pop-out
  windows outlive a dashboard that crashed: the new page asks main for them (`get-popped-out-streams`)
  and `setCellPoppedOut` puts the cells back, ghosted.
- **Startup entries.** Every copy of the app, unpacked test builds included, writes the same Windows
  startup entry name, so `main/login-item.js` removes an entry only after reading it and seeing that
  it runs this exe. Never clear the default name unread: a test build with the setting off would switch
  off the installed app.
- **HTML in the renderer:** every value interpolated into `innerHTML` / `insertAdjacentHTML` /
  `outerHTML` goes through `escapeHtml`, or is set with `textContent` / `setAttribute` instead. Every
  URL put in a `src` / `href` goes through `safeHttpsUrl` with the hosts it may point at, unless it
  is a literal `https://` or relative URL. `test/renderer-html-guard.test.js` checks both statically.
- **`index.html`** has no inline `<script>`, no `on*=` handlers and no `javascript:` URLs. The
  Content-Security-Policy blocks them at runtime and `test/renderer-csp.test.js` fails first.
- **No menu shortcuts.** The application menu is removed on Windows and Linux, so Ctrl+R,
  Ctrl+Shift+I and the zoom keys do nothing; never build on them. DevTools opens by itself in an
  unpackaged build and cannot open in a packaged one.
- **Shared helpers** live in `src/state.js` (`fmtDuration`, `formatViewerCount`, `getPlatformSVG`,
  `platformColorVar`, `isPlatformEnabled`, `escapeHtml`, `safeHttpsUrl`, `monitoredStreamers`,
  `streamKeyOf`, `visibleStatuses`). `visibleStatuses` is what to render: the last scan's results for
  channels still on the list and platforms still on. Put anything used by two modules there rather than
  duplicating it.

### The config is irreplaceable

`%APPDATA%/stream-lurker/config.json` holds the monitored list and thousands of hours of watch
history. `saveConfigFile` (`main/config-store.js`) keeps four copies: `config.json`, a rolling `.bak`
(the previous save), `config.json.daily.bak` (at most once a day) and `config.json.daily.prev.bak` (the
daily copy it replaced, moved there by a rename, which rewrites no data). Each is replaced with
`replaceFileDurably`: write `<file>.tmp`, flush it to disk (`fsync`), rename it over the file, flush
again. Nothing is truncated in place. A rename without the flush is not crash-safe on NTFS: after
an unexpected shutdown, a real config.json came back as 24,099 zero bytes, and the unflushed `.bak`
beside it was lost too. The daily copies cover a drive that acknowledges flushes it has not done:
`config.json` and `.bak` are both rewritten on every save (about once a minute while streams are
open), while a daily copy a day old has reached the disk, even on the save that refreshes
`.daily.bak`. The loader reads `config.json`, then `.bak`, then the two daily copies, those only where
it would otherwise start from defaults. So any file holding config data goes through `saveConfigFile`,
`replaceFileDurably` or `writeFileDurably`, never a bare `writeFileSync`/`copyFileSync`, and
`test/main-config-store.test.js` crashes every save at every step to prove it. Recovery copies sit
next to it as `config.json.<kind>-<stamp>.json`, where `<stamp>` is the ISO 8601 time with `:` and `.`
turned into `-`, e.g. `config.json.corrupt-2026-09-27T14-03-11-123Z.json`:

- `corrupt`: a config.json that read but is not a JSON object, moved aside before the app falls
  back to `.bak` (a damaged `.bak` or daily copy is copied to `config.json.bak.corrupt-<stamp>.json`
  or `config.json.daily.bak.corrupt-<stamp>.json`).
- `dropped-streamers`: monitored-streamer entries the app could not use.
- `unread`: a config.json that was locked at startup while `.bak` could be read. The app ran on `.bak`,
  and the first save kept the newer file under this name instead of writing over it.
- `preimport`: the config as it was just before a backup import replaced it, written from memory. The
  import stops if this copy cannot be written.

A config.json that exists but cannot be read (held by a backup or sync tool, a drive not mounted
yet) is never overwritten. If `.bak` reads, the app waits about 3 seconds more for config.json, then
runs on `.bak`, and the first save keeps the unread file (see `unread`). If nothing reads, it runs on
defaults, saves nothing, and offers Retry (`main/config-store.js`); after a Retry, saves from a page
still holding the defaults are refused until a dashboard has fetched the config again
(`createDashboardCopyGate`).

Only a save that reached the disk clears `watchTimeDirty`. A failed one is retried every minute and
tried up to five times on the way out, and five failed minutes in a row put up a warning box. A
read-only mark on config.json or its copies is cleared (`overOwnFile`). `save-config` answers
`{ saved, error? }`; add, delete and import keep `success: true` and add `saveError`, because the
change is in memory and the page must adopt main's list.

When the last save of a quit fails, `main/quit-save.js` calls the quit off and asks: Try again, or Quit
anyway. Until the answer the app runs on (X hides the dashboard, sessions go on), a second Quit counts
as Try again, and an answer holds for that one quit. Restart & Install asks before `quitAndInstall`,
because the installer ends the app itself once it starts installing. Nothing is asked while
Windows ends the session, once the installer runs, or when the app runs on defaults because
config.json could not be read. A new way to end the app goes through `app.quit()`; `app.exit()` skips
the last save as well as the question.

- Back it up before any destructive test.
- Every new field needs a safe default for existing installs — a missing streamer `mode` must read as
  `auto`, or upgraders silently change behaviour.

### The profile: one process, and the cookie database

The platform logins live in the Chromium profile next to config.json, and they are just as hard to
get back.

- **One process per profile.** `app.requestSingleInstanceLock()` runs at the top of `main.js`,
  before anything touches the profile: a second launch on the same profile exits at once and brings
  the running window forward, or opens a new one if it is gone (`showDashboard` in `main.js`, decided
  in `main/dashboard-window.js`; a `--hidden` launch, the Windows sign-in one, stays in the tray). The
  lock is keyed on the profile directory and binds only processes that ask for it, so it does not
  stop a loose script, or a process started with a different `--user-data-dir`.
- **The cookie schema migration.** Electron 30 stores cookies at schema v21. Chromium 147 dropped
  the migrations from v21, so Electron 42 and later delete such a file and start empty: every login
  gone. `main/cookie-migration.js` replays Chromium's own v21 → v23 steps before Chromium opens the
  file, and Chromium 152 takes it to v24 itself. It must run before `ready` and before any session
  exists; once the network service has the file open it is too late, so never move it later.
- **Rollback hazard: never ship a build on an older Electron than the last release.** Chromium also
  deletes a cookie database that is too new for it, so a v24 file opened by Electron 30 is wiped.
  Never downgrade `electron` in package.json, and never run an older build on a profile a newer one
  has opened (one more reason dev builds get a copy of the profile).
- **The dashboard runs on `app://bundle`, and the file-protocol fuse stays ON.** Saved clips live in
  the dashboard's localStorage, which moved with its origin; `migrateFileOriginStorage`
  (`main/dashboard-protocol.js`) copies them once from the old `file://` store. That import needs
  `build.electronFuses.grantFileProtocolExtraPrivileges: true`: with it off, every `file://` page is an
  opaque origin with no localStorage, the import fails on every launch, and every user's saved clips
  are lost. The dashboard is safe either way because an `app://` page cannot read `file://`
  (verified: fetch, XHR and iframe all refused). It only shows in a packaged build, so test it with
  `npm run package` and `dist/win-unpacked/Stream Lurker.exe --user-data-dir=<copy of a profile>`,
  the copy made as in Verification step 3: a packaged build writes the Windows sign-in entry.
- **The Node escape-hatch fuses are OFF** (`runAsNode`, `enableNodeOptionsEnvironmentVariable`,
  `enableNodeCliInspectArguments`): the packaged exe ignores `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`,
  `NODE_EXTRA_CA_CERTS` and `--inspect`. So main never spawns a child Node process, and all outbound
  HTTP goes through Electron's `net` (`test/main-ipc-surface.test.js` checks both).
  `--remote-debugging-port` is Chromium's switch, not Node's, so CDP on a packaged build still works.
- **Every Electron bump:** users skip versions (updates are user-triggered), so any old release can
  update straight to the new one. Check that the new Chromium still migrates v23, which is what
  `cookie-migration.js` leaves for anyone arriving from an Electron 30 release, and extend the migration
  first if it does not. Prove it on a copy of a real pre-upgrade profile by counting cookies before and
  after. Raise the floor in `test/main-electron-version.test.js`. Then close the window to the tray,
  open a stream, and check that it plays (`currentTime` grows and `document.visibilityState` is
  `visible`); repeat minimized and on another tab, whose cells are `inert`, and once with the player
  muted on its own page. Electron 45.8.2 fails this: a cell created while the window is hidden starts
  out hidden and Twitch never starts, so that same test keeps the app on 44 until new cells are kept
  visible. Electron 44 reaches end of life on 2027-03-02.

### Verification

"Tested" here means, in order of cost:

**1. Syntax, one file per call.** `node --check` parses only its first operand; the rest become
`process.argv`, so `node --check main.js preload.js` never looks at preload.js. Both loops feed the
file on stdin with an explicit `--input-type`, because a file operand leaves the parse to Node's
module-syntax detection: that passes `import`/`export` in a CommonJS file, and a sandboxed preload
cannot load ESM, so the preload fails, `window.api` is undefined, and the check passed. Pinned, the
result also does not depend on package.json's `"type"`. `--input-type` applies only to stdin or
`--eval` (with a file operand it is refused outright), and errors read from stdin say `[stdin]`,
which is why each loop names the file. Bash (Git Bash on Windows); PowerShell has no `<` redirection.

```bash
bad=0
# CommonJS and plain scripts, pinned like the ES-module loop: a file operand leaves
# the parse to module-syntax detection, which passes import/export in a CommonJS
# file (and a sandboxed preload cannot load ESM).
for f in main.js preload.js main/*.js src/twitch-preload.js extension/*.js scripts/*.js; do
  node --input-type=commonjs --check < "$f" || { echo "SYNTAX: $f"; bad=1; }
done
# ES modules. Errors read from stdin say [stdin], which is why the loop names the file.
for f in renderer.js src/*.js scripts/*.mjs; do
  [ "$f" = src/twitch-preload.js ] && continue   # plain-script preload, checked above
  node --input-type=module --check < "$f" || { echo "SYNTAX: $f"; bad=1; }
done
[ "$bad" = 0 ]
```

**2. `npm test`.** The `node:test` gate tests in `test/**/*.test.js`, in plain Node with no Electron:
the `main/` modules, the extension's connector, the renderer modules and page scripts, plus static
guards over `main.js`, `preload.js` and `index.html`. No pre-commit hook runs them; run them before
every commit. A behavior fix ships with its test here, so logic stuck inside `main.js` gets pulled
into a `main/` module first.

**2b. `npm run check:layout`, when `index.html`, `style.css` or anything that builds dashboard markup
changed.** It opens the real page in a hidden Electron window on a temporary profile with a stubbed
`window.api`, and fails on cells that overlap or are cut off, a cell whose page would load at the wrong
size, a "Needs a click" that cannot be seen, a Tab order that is not the one on screen, a stream watched
alone that does not fill the grid, controls that cannot be reached and tabs that overflow, at five
window sizes with 1 to 20 streams in every layout. 10 to 30 seconds.
`npm run check:layout -- --shots=<dir>` also saves screenshots. Set `ELECTRON_EXE` when Electron is not
in this checkout's `node_modules`: Node then finds the one of a folder above, and the check refuses it
when it is not the version in package.json.

**3. A dev build, on a copy of the profile.** Never run unreleased code on the live profile. `npm
start` without a switch uses it: while the app is running the lock just hands off to it and exits,
and with the app closed your build runs on the real cookies and config. Electron 44 honors
`--user-data-dir`: `app.getPath('userData')` returns it and the single-instance lock is keyed on it,
so the copy runs next to the real app without handing off.

Electron ignores an empty `--user-data-dir`, and one it cannot create, and runs on
`%APPDATA%/stream-lurker`, so run the block as **one** bash invocation (save it to a file and
`bash file.sh` if the harness refuses it), never line by line, because `SL_PROFILE` does not survive
between tool calls. Every step is chained into the launch, and the launch line checks for a finished
copy itself, so a failed step, the placeholder left in, or the last line run alone starts nothing.
`npx electron` returns only when the dev build quits, so run the whole invocation in the background.

```bash
# Quit the app first (tray > Quit Stream Lurker): a copy taken mid-write can be torn.
SL_PROFILE="<your scratchpad>/sl-profile"   # <- a path that does not exist yet, never under %APPDATA%
# An npm start build never touches the Windows sign-in entry. A packaged test
# build does, so launchOnStartup is switched off in the copy. The marker is
# written only after that, and the launch refuses a folder without it; the
# check shares the launch's line so no split of this block runs it bare.
# (npx electron . is the same as npm start --)
mkdir "$SL_PROFILE" && cp -r "$APPDATA/stream-lurker/." "$SL_PROFILE" &&
node -e "const f=process.argv[1],fs=require('fs'),c=JSON.parse(fs.readFileSync(f,'utf8'));c.launchOnStartup=false;fs.writeFileSync(f,JSON.stringify(c,null,2))" "$SL_PROFILE/config.json" &&
touch "$SL_PROFILE/.sl-dev-copy" &&
[ -n "$SL_PROFILE" ] && [ -f "$SL_PROFILE/.sl-dev-copy" ] && npx electron . --user-data-dir="$SL_PROFILE"
```

The copy keeps the streamer list and Auto-Open, so it scans and opens streams like the real app. It
also keeps the pairing code: with the real app closed, the browser extension's 30-minute re-sync
lands in the copy.

Running the block again stops at `mkdir`, because the copy exists. To start the same copy again, run
the `SL_PROFILE=` line and the last line, together in one invocation. The marker check refuses an
empty path, the live profile, and a copy the block did not finish (delete that one and run the block
again).

**4. `npm run check:live`, before every release.** The platforms change their pages without notice: Kick
quality, YouTube theater and YouTube playback all broke with every test green. It opens one live
channel per platform signed out, needs 90 s of unbroken playback outside ads, and exits 0 when all
three work, 1 when something does not, 2 when nothing failed but a platform had no live channel. Name
one yourself with `npm run check:live -- kick:name youtube:@name`. It never touches a real profile.

For pure logic, a test in `test/` beats a throwaway harness; a harness in the scratchpad is fine
for exploring real cases first. Do not claim something works because it parses.

### Releasing

```bash
# 0. both syntax loops and npm test pass, npm run check:live exits 0, and a dev build ran on a copy
#    of a real profile
# 1. bump version in package.json, run "npm install --package-lock-only", commit, and get that
#    commit onto main on GitHub. Do not tag it. Then check it out here: HEAD is what gets tagged.
# 2. make the draft before the build. Every shell needs its own V=, so it is repeated in step 5.
V=$(node -p "require('./package.json').version") &&
gh release create "v$V" --draft --target "$(git rev-parse HEAD)" --title "Stream Lurker v$V" --notes-file "<path to the release notes>"
# 3. stop the running app first, or the build hits file locks. Uploads into the draft.
GH_TOKEN="$(gh auth token)" npm run release
# 4. must print "Ready to publish"
node scripts/check-release.mjs --draft
# 5. this is the moment it goes live, and GitHub creates the tag
V=$(node -p "require('./package.json').version") && gh release edit "v$V" --draft=false --latest
# 6. must print "Ready", or installed copies may not be able to update
node scripts/check-release.mjs
git fetch --tags origin
```

Nothing is public until step 5, so a failed build or a NOT READY in step 4 costs nothing.
`build.publish.releaseType` is `draft` for the same reason: a forgotten step ships nothing.

- **The draft comes first, on the tag `v<version>`.** electron-builder uploads the installer and its
  blockmap at the same time, and in 26.15.3 each upload looks for the release itself and creates one
  when it finds none. On v0.15.0-beta that made two live releases on one tag, and GitHub called the
  one without `latest.yml` "latest". Uploads that find the draft all land in it, and running step 3
  again replaces the files in place. They would also take a draft on the tag without the `v`, but
  step 4 looks only for `v<version>`.
- **A live release takes no more uploads.** After step 5, step 3 uploads nothing, only warns ("GitHub
  release not created", "skipped publishing") and still ends without an error. To ship another build,
  bump the version and start again at step 1.
- **Never push the tag yourself.** Installed betas read `releases.atom`, which lists bare tags as well
  as releases, and take the first version in it. A tag without a finished release makes every Check
  for Updates fail until the release is up.
- **If step 4 says NOT READY.** A fix committed after step 2 leaves the draft on the old commit: run
  the `gh release edit ... --target` line the check prints, then step 3 again. Two drafts on the tag:
  delete both by the ids it prints
  (`gh api --method DELETE repos/Kyogrim/stream-lurker/releases/<id>`) and start again at step 2.
- **What the check reads.** Step 6 reads what an installed copy reads, without a login: the feed
  (given 30 seconds to catch up), `latest.yml`, and the installer link. While the repo is private
  that fails with "the repo or its feed is not public", and no installed copy can update either. The
  installer's hash comes from `dist/` and GitHub's digest of the upload. Without the installer in
  `dist/`, or in step 6 with another build of the same version there, the script downloads the
  published one (over 100 MB) and hashes that. "dist/ holds another build" under "Ready" is therefore
  no fault of the release. The rules are in `scripts/release-verdict.mjs`, tested in
  `test/release-verdict.test.js`.
- **Electron never goes backwards** between releases (see "The profile").
- **A release reaches only users who click Check for Updates**, whenever they get to it. There is no
  recalling a bad one from anyone who installed it, and a fix does not reach anyone who does not
  check, so when a fix matters, say so in the release notes.
- **Windows only.** `npm run release` publishes the NSIS installer and `latest.yml`. Do not run
  `release-linux`: it puts an untested AppImage and `latest-linux.yml` on the same tag. Linux needs
  its own tested release step first.
- **The extension ships inside the installer** (`build.extraResources`, loaded unpacked), and a
  browser can keep running an older copy of it long after the app updates. A release must keep
  working with older extension versions: that is why the receiver still takes `body.pairingCode`
  and why ports 47100-47104 stay first on both sides.

### Windows / Git Bash gotchas

- `taskkill /PID` must run through **PowerShell**. Git Bash rewrites `/PID` into a filesystem path.
- `gh api` endpoints take **no leading slash** (`gh api markdown`, not `gh api /markdown`).
- Python reading the config must pass `encoding='utf-8'` — stream titles contain emoji.
- The syntax loops in "Verification" are bash; PowerShell has no `<` redirection.

### Three rules learned the hard way

- **Never `git checkout <file>` to unwind a temporary patch** while that file holds uncommitted work.
  It discards everything, not just the patch. Commit first, or revert the patch with a targeted edit.
- **Don't trust bare-HTTP auth checks against Google.** Fetching youtube.com with the cookie jar
  returns `"LOGGED_IN":false` for sessions that are perfectly alive in a real browser context.
  Verify auth inside a webview (`window.ytcfg.get('LOGGED_IN')`), never from a plain request. YouTube's
  and Kick's pages delete the cookies of a session they refuse, so write the cookies again before
  asking a second time.
- **Never point a second Electron process at the live user profile.** Two processes sharing one
  Chromium profile (`%APPDATA%/stream-lurker`) can wipe the cookie store — a full set of platform
  logins was destroyed this way by a throwaway test script overlapping the running app. Copy the
  profile to the scratchpad and start the script with `--user-data-dir=<the copy>`, and close the
  app first either way. The single-instance lock does not save you here: a script that never asks
  for it is never refused. Without the switch, a loose script uses `%APPDATA%/<its package.json
  productName or name>` (`%APPDATA%/Electron` for a bare script), a profile with none of the app's
  cookies, so its results are meaningless. Electron ignores an empty `--user-data-dir`, and one it
  cannot create, exactly as if the switch were missing, and `electron .` from this repo then runs on
  `%APPDATA%/stream-lurker`, the live profile. So set the path and launch in **one** bash
  invocation (a file run with `bash file.sh` if the harness refuses the block), with the launch
  guarded as in Verification step 3, never across tool calls: a variable does not survive between
  them.

### Miscellany

- Rumble is scaffolded but force-disabled (`config.rumbleEnabled = false` on every load). Don't
  advertise it as working.
- Comments explain *why*, not *what*, and match the density of the surrounding file.
- The app is beta and ships to real users. Updates are user-triggered (System Settings → Check for
  Updates), so a bad release reaches everyone who checks and cannot be taken back, and a fix
  reaches only those who check again. Get it right before it ships.
