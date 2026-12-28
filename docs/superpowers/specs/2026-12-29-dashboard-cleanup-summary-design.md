# Dashboard Cleanup Summary — Short Design

Date: 2026-12-29
Status: Approved in conversation with Andre

## Intent

Make the local GitHub Cleaner dashboard easier to assess before deletion:
show what the current retention settings would select and how much known
Actions artifact storage that selection could remove.

## Goals

- Add a compact summary at the top of the existing dashboard.
- Use the exact marked preview/action selection as its data source.
- Show cleanup candidate counts by category.
- Show known Actions artifact bytes in inventory and in the selected cleanup,
  including a per-repository breakdown for selected artifact bytes.
- Keep current per-item lists and ages as the detailed view.
- Use native HTML/CSS bars; no charting dependency.

## Non-goals

- No historical snapshots or trends.
- No date-based cleanup rules or arbitrary “old” threshold.
- No claim that artifact sizes equal total GitHub storage usage.
- No package-size estimate: GitHub's current scan does not expose private
  package version sizes, so packages appear as candidate counts only.
- Caches remain separate from the shared Actions-artifacts/Packages pool.

## Approaches

1. **Cleanup summary (chosen):** candidate cards and simple bars, all derived
   from the selected preview. Best answers “what would Clean remove?” without
   adding a second rules model.
2. Age histogram: offers context but adds a date concept beside the keep-N
   rule and cannot account for package bytes.
3. Historical trends: requires storing snapshots and still cannot accurately
   measure private package sizes.

## Proposed top-of-page sketch

```text
┌──────────────────────┐ ┌─────────────────────────────┐
│ 42 candidates        │ │ Known artifacts             │
│ across selected types│ │ 184 MB in scan · 92 MB picked│
│                      │ │ of 500 MB reference          │
└──────────────────────┘ └─────────────────────────────┘

Candidates by category       Selected artifact bytes by repository
Releases      ███████  12    org/repo-a  ███████  46 MB
Packages      ███       5    org/repo-b  ████     28 MB
Artifacts     █████     9    user/repo   ██       18 MB
Workflow runs ██████   10    (top repositories; remainder grouped)
Caches        ███      6
```

The actual copy must explicitly say the 500 MB figure is a reference and the
artifact-only amount is incomplete because private package sizes are unknown.
Release assets do not count toward that quota, and cache bytes use a separate
allowance.

## Safety and correctness

- Summary numbers and bars use `markData` / `buildActions`, never an independent
  rule implementation.
- Selecting a category off or changing N updates the summary and existing
  preview together.
- The screen makes no deletion request; Clean behavior is unchanged.

## Left to the builder

- Exact card arrangement, typography, colors, and responsive breakpoints,
  consistent with the existing dark dashboard.
- Whether a small selected-by-age hint is useful, provided it is informational
  only and does not add a date threshold to cleanup.
