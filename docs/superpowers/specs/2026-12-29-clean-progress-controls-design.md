# Clean Progress and Controls — Short Design

Date: 2026-12-29
Status: Draft for user approval

## Intent

Make long cleans understandable and controllable. The person should know
whether the app is still rechecking GitHub, which cleanup unit it is handling,
what has completed, and whether a pause or stop request has taken effect.

## Current behavior and problem

- The 25-action cap rejects an oversized request before the re-scan or any
  deletion. The cap error is shown in the status line and remains there until a
  later status update; checking “lift the cap” alone does not retry the request.
- After Clean is confirmed, the browser shows “Cleaning…” while the server
  performs a fresh re-scan. The server currently sends no progress until that
  re-scan finishes.
- During deletion, the status line receives text progress, but there is no
  visual bar, pause/stop control, or per-item confirmation.
- Artifact retention selects whole workflow-run sets. A release deletion also
  deletes its tag when safe.

## Goals

- Show a visible clean-progress area with clear phases: server re-check
  (explicitly “no deletions yet”), deletion, paused, stopping, and finished.
- Show an indeterminate activity indicator during the fresh re-scan, followed
  by determinate progress through confirmed cleanup units.
- Add Pause and Stop controls while a clean is active.
- Add an opt-in “Confirm each cleanup unit” option. When enabled, wait for a
  user choice before starting each unit; offer Confirm, Skip, and Stop.
- Show a final outcome, including deleted, skipped, failed, rejected, and
  not-started work, with useful per-unit labels.
- Keep the existing cap and server-side fresh revalidation.

## Approaches

1. **Progress + pause + stop + just-in-time confirmation (chosen):** one
   server-side clean session streams phase and progress events. For each unit,
   an in-page prompt can authorize it, skip it, or stop. Pause waits before the
   next unit; Stop prevents later units from starting. This gives the clearest
   live view and avoids repeatedly rescanning once per item.
2. **Progress + stop, no pause or per-item gate:** simpler, but does not cover
   the requested confirmation workflow or resume behavior.
3. **Pre-confirm the entire list in the browser, then bulk clean:** easy to
   build, but confirmations can become stale while the user is reviewing the
   list, and it does not let the user decide at the moment each unit is about
   to run.

## Confirmation and control units

- One release and its associated tag deletion are one unit. If multiple
  selected releases share the same deletable tag, group those releases into one
  confirmation unit so confirming only one cannot remove a tag from a release
  the user skips.
- All selected artifacts belonging to one workflow run are one unit; declining
  it skips the entire set.
- Each package version, workflow run, and cache is one unit.
- Progress counts these units, not raw HTTP DELETE requests.
- The confirmation prompt shows the unit type, repository/account, and item
  label. A unit is not started until Confirm is chosen.
- When per-unit confirmation is off, units proceed automatically as today,
  with Pause and Stop still available.
- The per-unit confirmation option is unchecked by default and applies only to
  the current Clean attempt.

## Pause and Stop semantics

- Pause never interrupts an HTTP request already in flight. It takes effect
  after the current unit (including a release/tag pair or an artifact set) and
  holds before the next unit. Resume continues the same session.
- Stop never claims to undo completed work. It prevents any not-yet-started
  unit from making new delete requests; the current unit finishes first.
- If Stop is requested during the fresh re-scan, the app must stop before the
  first delete. Pause during re-scan is remembered and takes effect before the
  first unit.
- GitHub failures can still leave an artifact set partially deleted; report
  per-file outcomes and do not claim rollback.

## Safety and non-goals

- No live GitHub delete is run during implementation or tests.
- The 25-action cap remains enabled by default; lifting it still requires an
  explicit user checkbox and confirmation.
- A pause/stop is cooperative, not cancellation of an in-flight GitHub call.
- No attempt is made to roll back already completed GitHub deletes.
- All control endpoints remain local, same-origin JSON requests and are tied to
  the active clean session.

## Left to the builder

- Exact presentation of the progress card, confirmation prompt, and result
  list, consistent with the dashboard's dark styling and responsive layout.
- How to report scan sub-steps while preserving the explicit no-deletions-yet
  state.
