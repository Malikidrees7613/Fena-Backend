# Fena-Backend Code Audit Report

**Date:** 2026-08-21
**Scope:** Full codebase — `NodeBackend/` (Express + Mongoose API) and `PythonServices/` (FastAPI ML microservice)
**Method:** Manual static code review of all source files, plus `git ls-files` inspection for repo hygiene.

---

## Executive Summary

The codebase implements a two-tier architecture: a Node.js/Express REST API that stores menstrual-cycle data in MongoDB and calls a FastAPI microservice for ML predictions, with a heuristic fallback when the ML service is unreachable.

**The project is functional but not production-ready.** The most serious issues are:

1. **No authentication/authorization at all** — any caller can read, create, modify, or delete any user's sensitive health data by supplying an arbitrary `userId` (or any Mongo ObjectId for deletes). This is an IDOR-style vulnerability on highly sensitive data.
2. **`node_modules/` (2,133 files) is committed to git**, along with model artifacts and a `__pycache__` — repo bloat and Windows-unfriendly binary paths.
3. **Live Atlas MongoDB credentials** are present in `.env` on the working machine (gitignored, so not in the repo — but should still be rotated and moved to a secrets manager).
4. **`onboardUser` unconditionally `deleteMany()`s all of a user's cycles** before re-creating them — a data-loss trap on re-onboarding.
5. **A phase-classification ordering bug** in the Python ML service mislabels the last fertile day as *Luteal*; the Node fallback heuristic disagrees with the ML service about the same day.

Full details below, ordered by severity.

---

## Severity Summary

| Severity | Count | Category |
|---|---|---|
| Critical | 4 | Security (auth, CORS), data loss, repo hygiene |
| High | 6 | IDOR on delete, history wipe, phase logic bug, race conditions |
| Medium | 7 | Inconsistent phase labeling, stale predicted cycles, number/date validation, API design |
| Low | 9 | Robustness, logging, performance, minor hygiene |

---

## Critical

### C1 — No authentication or authorization (all endpoints)
- **Location:** `NodeBackend/server.js`, all of `NodeBackend/routes/CycleRoute.js`
- **Issue:** There is no auth middleware, token validation, session, or API key anywhere. Every endpoint keys off a `userId` string supplied in the URL path or request body. The user profile, cycles, and calendar for any user can be read by anyone who guesses/learns a `userId`. `DELETE /api/cycles/:id` and `GET /api/cycles/user/:userId` have no ownership check at all.
- **Impact:** Complete IDOR — arbitrary read/write/delete of menstrual health data (highly sensitive PII). With the API deployed (e.g., to a public host), any client can dump every user's data via `GET /api/cycles/users`.
- **Fix:** Add a real auth layer (e.g., JWT / OAuth / API keys), validate that `req.user.id === userId` on every user-scoped route, and scope deletes to the authenticated owner. Add rate limiting.

### C2 — CORS wide open with credentials
- **Location:** `NodeBackend/server.js:17` (`cors()`); `PythonServices/main.py:82-88`
- **Issue:** Node uses `cors()` with defaults → reflects any origin and allows credentials. Python sets `allow_origins=["*"]` **and** `allow_credentials=True`, which browsers reject (invalid per spec) and, combined with the auth gap, would allow any website to read/mutate the API.
- **Impact:** Cross-origin attack surface; any malicious webpage can call the API in the user's browser.
- **Fix:** Pin `allow_origins` to real frontend domains. In Python, never pair `"*"` with `allow_credentials=True`; use an explicit origin allowlist.

### C3 — `onboardUser` deletes all of a user's cycles before recreating
- **Location:** `NodeBackend/controller/CycleController.js:173` (`CycleDB.deleteMany({ userId })`)
- **Issue:** Re-onboarding a user wipes their complete cycle history, then rebuilds it from scratch. If any later DB write in the loop fails (or the prediction fails mid-flight), the user's historical data is lost. It also discards any cycles the user logged via `/log` since onboarding.
- **Impact:** Silent, irreversible data loss.
- **Fix:** Do not delete. Upsert individual cycle docs keyed on `(userId, lastPeriodStartDate)`, or reconcile by diff. At minimum, wrap in a transaction and back up.

### C4 — Live Atlas credentials in `.env` + committed artifacts
- **Location:** `NodeBackend/.env` (on disk), `NodeBackend/.gitignore` (only ignores `.env`)
- **Issue:** The `.env` holds a live `mongodb+srv://...` URI with password. It is gitignored (confirmed not in the repo), but the file lives on the shared machine and is one `.gitignore` mistake or force-add away from being committed.
- **Impact:** If leaked, full read/write access to the production Atlas cluster.
- **Fix:** Rotate the Atlas password now. Move secrets to a secrets manager / injected env vars. Add `node_modules/`, `__pycache__/`, and `Models/*.joblib` to `.gitignore` and `git rm -r --cached` them.

---

## High

### H1 — Delete endpoint has no ownership check
- **Location:** `NodeBackend/controller/CycleController.js:604-615` (`deleteCycle`)
- **Issue:** `CycleDB.findByIdAndDelete(id)` with no verification that the cycle belongs to the requesting user. Combined with C1, any caller who can enumerate ObjectIds can delete any user's cycles.
- **Fix:** Load the doc, verify `doc.userId === req.user.id`, then delete.

### H2 — Phase-classification logic bug (Python ML service)
- **Location:** `PythonServices/main.py:302-311`
- **Issue:** The fertile-window branch is effectively dead for the day after ovulation:
  ```python
  elif current_day > ovulation_day:
      predicted_phase = "Luteal"
  elif fertile_start <= current_day <= fertile_end:
      predicted_phase = "Follicular (Fertile Window)"
  ```
  Since `fertile_end = ovulation_day + 1`, on `current_day = ovulation_day + 1` (the last fertile day) the first branch matches → the cycle is labeled **Luteal**, even though it is inside the fertile window. The fertile-window branch can only ever fire on days before ovulation.
- **Impact:** Wrong phase label for the day after ovulation — materially wrong for a fertility-tracking product.
- **Fix:** Reorder — check `fertile_start <= current_day <= fertile_end` before the `> ovulation_day` check, and handle `current_day == ovulation_day` as Ovulation within it.

### H3 — Node fallback heuristic disagrees with the ML service
- **Location:** `NodeBackend/Services/PythonBridge.js:32-39`
- **Issue:** The fallback heuristic checks the fertile window **before** `currentCycleDay > ovulationDay`, so `ovulationDay + 1` is labeled *Follicular*, whereas the ML service (H2) labels the same day *Luteal*. The same input yields different answers depending on whether the Python service is up.
- **Impact:** Inconsistent predictions; users see conflicting phase info.
- **Fix:** Make the fallback mirror the corrected ML logic exactly (or better, share a single source of truth).

### H4 — Email uniqueness check is a TOCTOU race
- **Location:** `NodeBackend/controller/CycleController.js:129-137`
- **Issue:** `findOne` then later `findOneAndUpdate(..., {upsert:true})` is check-then-act. Two concurrent onboard requests with the same email for different userIds both pass the check; the DB unique index then rejects one with an `E11000` that falls through to a generic 500 instead of the intended 409.
- **Fix:** Catch the duplicate-key error and map it to 409, or rely on the unique index and translate its error.

### H5 — Log-cycle `cycleNumber` collisions
- **Location:** `NodeBackend/controller/CycleController.js:407-409, 442`
- **Issue:** `cycleNumber: pastCycles.length + 1` where `pastCycles` is `.limit(6)`. After a user has more than 6 completed/active cycles, `cycleNumber` resets and starts duplicating numbers already used by earlier cycles (and never accounts for predicted cycles created at onboarding).
- **Impact:** Non-unique `cycleNumber`s within a user's history; clients using it as a key will see collisions.
- **Fix:** Compute `cycleNumber` as `max(existing cycleNumber) + 1` (or count), not `pastCycles.length + 1`.

### H6 — Log-cycle leaves stale predicted cycles behind
- **Location:** `NodeBackend/controller/CycleController.js:435-438`
- **Issue:** On `/log`, the previous `active` cycle is flipped to `completed`, but the 3 future `predicted` cycles created at onboarding (with old dates) are never deleted or recomputed. Users end up with predicted cycles that overlap or precede the newly logged cycle.
- **Impact:** Calendar/history shows contradictory predicted cycles after a new period is logged.
- **Fix:** Recompute/delete predicted cycles for the user on each `/log`.

---

## Medium

### M1 — Date/`userId`/`limit` inputs not validated
- **Location:** `CycleController.js` (`onboardUser` 144-156, `logCycle` 397-400, `getCycleHistory` 529), `PythonBridge.js:60`
- **Issue:** An invalid `lastPeriodStartDate` string produces an `Invalid Date`; downstream `getDayDifference` returns `NaN`, `Math.max(1, NaN + 1)` → `NaN`, and Mongoose cast failures surface as 500s. `Number('abc')` for `limit` → `NaN` passed to `.limit()`. In `directPredict`, `new Date(undefined).toISOString()` throws and is silently swallowed by the fallback, so `/predict` without a date quietly returns heuristic data.
- **Fix:** Validate inputs at the boundary (date parseable, limit is a positive integer, userId non-empty and length-capped). Reject with 400 instead of silently falling back.

### M2 — Phase labels inconsistent between Node and Python
- **Location:** `CycleController.js:67-82` vs `PythonServices/main.py:302-311` vs `PythonBridge.js:32-39`
- **Issue:** Three different phase-determining code paths (Node schedule builder, Python service, Node fallback) with subtly different labels and ordering. E.g., Node reports the ovulation day as `'Ovulation'` (checked before the fertile window) while Python reports `'Follicular (Fertile Window)'` on the fertile days including ovulation-adjacent days. A single day can be classified three different ways across the stack.
- **Impact:** Confusing, self-contradictory UX; hard to test.
- **Fix:** Centralize phase math (ideally compute it in one service and return to Node), and add unit tests for boundary days.

### M3 — Logged cycle is forced `active` regardless of the date
- **Location:** `CycleController.js:453`
- **Issue:** `logCycle` marks the new record `active` and computes `currentCycleDay = Math.max(1, ...)`, even if the supplied `lastPeriodStartDate` is in the future (clamped to day 1) or far in the past. There is no check that the new start date is sensible relative to today.
- **Impact:** Bogus active cycles and phase state.
- **Fix:** Validate that the logged date is ≤ today and reasonably recent; handle future dates explicitly.

### M4 — `email: undefined` silently fails to clear a user's email
- **Location:** `CycleController.js:288`
- **Issue:** `findOneAndUpdate` strips `undefined` fields, so re-onboarding a userId that previously had an email without supplying one leaves the stale email in place. Also the same-user case never updates email uniqueness checks properly.
- **Impact:** Stale PII and confusing profile state.
- **Fix:** Use explicit `$set`/`$unset` semantics, or set email to `null` when not provided.

### M5 — `limit(0)` returns the entire collection
- **Location:** `CycleController.js:529` (`getCycleHistory`)
- **Issue:** In MongoDB, `limit(0)` is treated as "no limit". A request like `?limit=0` (or a NaN from bad input) returns **all** cycles for the user — an unbounded response and potential memory pressure.
- **Fix:** Clamp `limit` to `[1, 100]`.

### M6 — Slow per-document writes in the onboarding loop
- **Location:** `CycleController.js:199-280`
- **Issue:** Cycles are saved one-by-one with `await cycleDoc.save()` in loops (up to 63 sequential round-trips). Onboard latency scales linearly and there is no atomicity.
- **Fix:** Use `CycleDB.insertMany(...)` and a single aggregate, wrapped in a transaction.

### M7 — Unbounded list inputs to ML service
- **Location:** `PythonServices/main.py:95-101` (`cycle_length_history`, `period_duration_history`, `symptoms`)
- **Issue:** No length cap on history lists or symptom arrays. A malicious/errored caller can send tens of thousands of entries, consuming CPU/memory in the numpy/pandas calls.
- **Fix:** Add `max_length` via Pydantic `Field(..., max_length=...)` (e.g., ≤100) and a symptom count cap.

---

## Low

### L1 — `torch.load(..., weights_only=False)`
- **Location:** `PythonServices/main.py:56`
- **Issue:** Loading a pickle-based `.pt` with `weights_only=False` can execute arbitrary code if the artifact is ever tampered with. Low risk today (local artifact) but worth hardening.
- **Fix:** Prefer `weights_only=True` or `safe_globals` (torch ≥2.6), or re-export the model as `state_dict`.

### L2 — Loaded-but-unused models
- **Location:** `PythonServices/main.py:31-62`
- **Issue:** `cycle_phase_classifier`, `symptom_kmeans`, and `cycle_lstm` are loaded and reported as "loaded" but never used in the prediction path. Misleading `/health` and wasted startup memory.
- **Fix:** Either use them or drop them from the load registry.

### L3 — Error messages leak internals
- **Location:** `server.js:63-66`, several controller `catch` blocks return `error.message`
- **Issue:** Stack traces/messages may be sent to clients, disclosing DB internals.
- **Fix:** Log the detail server-side; return a generic message to the client.

### L4 — Request logger logs full URLs (PII in logs)
- **Location:** `server.js:22-27`
- **Issue:** `userId` values (which may be emails or other identifiers) appear in URL paths and are written to stdout.
- **Fix:** Log paths without identifiers, or redact.

### L5 — `process.exit(1)` on DB connect failure with no retry
- **Location:** `NodeBackend/config/db.js:17`
- **Issue:** A transient MongoDB failure kills the whole process. Acceptable in simple deployments, but no retry/backoff.
- **Fix:** Add retry logic with backoff, or a health-gated graceful degradation.

### L6 — Redundant indexing
- **Location:** `CycleDB.js:16` (`index:true` on `userId`) plus `CycleDB.js:94` compound index
- **Issue:** The single-field index is redundant with the compound index `{userId, lastPeriodStartDate:-1}`.
- **Fix:** Drop the redundant single-field index.

### L7 — `getAllUsers` returns full documents incl. email
- **Location:** `CycleController.js:366-373`
- **Issue:** Returns complete user docs to any caller. Combined with C1, this is a PII dump endpoint.
- **Fix:** Project out sensitive fields; require auth.

### L8 — Magic numbers and hard-coded features
- **Location:** `main.py:241` (`raw_pred - 27.0`), `main.py:223-233` (fixed `caffeine_intake`, `water_intake`, etc.), `PythonBridge.js` defaults
- **Issue:** Several feature values are hard-coded rather than passed through (e.g., `days_since_prev_start = mean_cycle_len`), which dilutes the model's signal and makes behavior opaque.
- **Fix:** Pass real values from the client or document them as intentional constants.

### L9 — No test suite
- **Location:** `NodeBackend/package.json:8`
- **Issue:** `npm test` just errors out. No unit/integration tests anywhere, including no tests for the phase math that is the subject of H2/H3/M2.
- **Fix:** Add tests for date math, phase boundaries, and controller behavior with a mocked DB.

---

## Repo Hygiene

| Item | Detail |
|---|---|
| `node_modules/` committed | 2,133 tracked files under `NodeBackend/node_modules/` (incl. Windows `.cmd`/`.ps1` shims). Should be untracked. |
| `__pycache__` committed | `PythonServices/__pycache__/main.cpython-313.pyc` is tracked. |
| Model binaries tracked | 5 model files (~5.3 MB total) in `PythonServices/Models/`. Artifacts typically belong in a model registry, not git. |
| `.gitignore` too small | `NodeBackend/.gitignore` contains only `.env`. |

**Fix:** Add a root `.gitignore` covering `node_modules/`, `__pycache__/`, `*.pyc`, `.env`, model binaries; then `git rm -r --cached` the already-tracked artifacts.

---

## Recommendations (priority order)

1. **Add authentication + ownership checks** (C1, H1) — highest priority; this is sensitive health data.
2. **Stop the data loss** — remove the `deleteMany` on onboarding (C3), fix stale predicted cycles (H6).
3. **Fix the phase math** and make it consistent across ML service, fallback, and Node (H2, H3, M2) with unit tests (L9).
4. **Fix the git hygiene** and rotate the Atlas password (C4).
5. **Validate inputs** at the boundary (M1, M5, M7).
6. **Harden CORS** (C2).
