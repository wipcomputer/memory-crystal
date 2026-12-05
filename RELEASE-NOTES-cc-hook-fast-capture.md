# Faster CC Stop hook: incremental scan + skip the per-turn 1Password shell-out

## Summary

The Claude Code Stop hook (`cc-hook.ts`) runs synchronously after every turn under a 30s timeout, so its cost is felt as latency on each response. This branch cuts two recurring per-turn costs without changing what gets captured.

Task 2 of the CC speedup master plan (`wip-ldm-os-private` PR #1087, `ai/product/bugs/master-plans/2026-07-04--cc-mini--cc-speedup-master-plan.md`). The daemon/async-capture rework listed as the "bigger, optional" step in that task is out of scope here and left for a follow-up ticket.

## What changed

### 1. Memory-file sync now has an mtime+size fast path

`syncMemoryFiles()` re-read and SHA-256-hashed every CC auto-memory file under `~/.claude/projects/*/memory/*.md` on every capturing run (about 65 files on this machine, growing over time). It already skipped re-ingesting unchanged files via a content hash, but it paid the full read + hash cost first.

The memory-sync watermark now records `mtimeMs` and `size` alongside the hash. Before reading a file, the hook stats it; if mtime and size are unchanged, it skips the read and hash entirely. The content hash stays as the correctness gate: a file whose mtime was touched but whose content is identical refreshes its mtime/size mark and is not re-ingested. This is the per-run saving across the whole memory-file set.

Backward compatible: pre-upgrade marks carry only a hash, so `memoryFileNeedsRead()` forces one more read per file on the first run after upgrade, after which the mtime/size fields populate and later runs hit the fast path.

### 2. Transcript watermark handles rotation and truncation

`extractMessages()` reads only appended bytes past a per-transcript byte offset (unchanged behavior for the common append case). It previously treated any offset at or past end-of-file as "nothing new," which silently skipped content when a transcript was replaced or shrank (offset now past a smaller EOF). It now detects `offset > fileSize` as rotation/truncation and reprocesses from byte 0. New files (offset 0) and first-run-with-no-state continue to read everything; a matching offset is still a true no-op.

### 3. Local OpenAI key file removes the per-turn `op` shell-out

`OPENAI_API_KEY` is not in the hook's environment, so `resolveConfig()` fell back to 1Password (`op read`) on every capturing turn: a network round-trip of up to ~10s, and on some machines a biometric popup.

Secret resolution in `core.ts` now goes: explicit override, then env var, then a local plaintext key file (`~/.ldm/secrets/openai-api-key`, falling back to the legacy `~/.openclaw/secrets/openai-api-key`), then `op`. The key file uses the same pattern and 0600 permissions as the existing `op-sa-token` file. `google-api-key` and `crystal-remote-token` get the same treatment for symmetry. When the key file is present, the hook never shells out to `op`.

`op` lookups are also memoized per process: within a single hook run, repeated `resolveConfig()` calls collapse to at most one `op` call per distinct secret (positive and negative results cached). Because the hook is a per-turn process, cross-turn reuse must come from the key file, not the cache.

No secret is created or printed by this change. Provisioning the key file is a one-time manual step, documented in `TECHNICAL.md` (pull from 1Password with the SA token, redirect to the file, `chmod 600`). Until an operator provisions it, behavior is identical to today (falls through to `op`).

## Capture semantics preserved

Same events captured, same private-mode and kill-switch checks, same output. The changes are: skip work that is provably redundant (unchanged files), fix a case that previously dropped content (rotation), and resolve the same key from a faster source. Nothing that was captured before is captured differently now.

## Tests

`scripts/test-cc-hook-fast-capture.mjs` (run: `npm run test:cc-hook-fast-capture` after a build). 13 assertions, all passing:

- `extractMessages`: first run processes all, unchanged file processes none, appended line processed exactly once, rotation/truncation resets to 0.
- `memoryFileNeedsRead`: no mark reads, matching mtime+size skips, mtime or size change reads, legacy hash-only mark reads once.
- `readLocalSecretFile`: absent returns undefined, `.ldm` precedence over `.openclaw`, trimmed.
- `resolveSecret`: env beats file beats op, op is the last-resort fallback and is called at most once.

The test injects a fake `op` reader, so it never invokes the real `op` binary: no network, no 1Password popup.

A module entry-point guard (`IS_ENTRYPOINT`) lets the test import `cc-hook.js` without triggering the stdin-reading `main()`. Direct invocation (`node cc-hook.js`, `--on/--off/--status`) is unchanged.

## Out of scope

- Moving capture out of the Stop hook into a background daemon or async hook (the larger step in Task 2). Follow-up ticket.
- The `cc-poller.ts` primary capture path is untouched.
- The inbox-rewake Stop hook (a different extension, `async: true` with a lockfile) is untouched.
