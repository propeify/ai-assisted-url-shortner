# 0011 — Drop react-router-dom

**Status:** Accepted — 2026-08-04

## Context

The admin console has three views: sign-in, link list, and a per-link analytics
panel. It was initially built with `react-router-dom`, the default choice for
routing in a React application.

A dependency audit of the workspace returned **14 advisories** attributable to
`react-router` / `react-router-dom`. Attempting to resolve them by version bump
did not converge: every release below 7.18 carried multiple high-severity
issues, and 7.18.x fell inside the RSC CSRF advisory range. **There was no
version free of all of them.**

The relevant question is then not "which version is least bad" but "what is this
dependency buying". For three views selected by a hash fragment, the answer is:
nested route matching, loaders, actions, data revalidation, scroll restoration
and a history abstraction — none of which this console uses.

## Options considered

| Option                                   | Advisories | Assessment                                                                 |
| ---------------------------------------- | ---------- | -------------------------------------------------------------------------- |
| Keep react-router-dom, pin a version      | ≥1         | No clean version exists. Every choice carries known high-severity issues.  |
| Keep it and suppress with `npm audit` overrides | 0 reported | Suppression is not remediation. The gate stops meaning anything the first time it is bypassed. |
| Swap to another router (wouter, TanStack) | Unknown    | Trades a known audit surface for an unaudited one, to obtain features still not used. |
| **Remove it; hash routing in application code** | 0     | ~40 lines. Loses features the console does not use.                        |

## Decision

`react-router-dom` was removed. Routing is a hash-fragment parser and a
`hashchange` listener in `frontend/src/App.tsx`:

```ts
type View = { name: 'links' } | { name: 'analytics'; linkId: string };
function parseHash(): View { /* ~10 lines */ }
```

The remaining frontend dependencies are `react`, `react-dom` and `recharts`.

The reasoning is recorded in a comment at the top of `App.tsx` — including the
condition under which it should be revisited: **if the console grows nested
routes, loaders, or data revalidation, a router earns its place again.** This is
a deliberate boundary, not a blanket position that routers are bad.

## Consequences

- `npm audit` reports **0 vulnerabilities across the workspace**, and the CI
  gate (`npm audit --audit-level=high` in `.github/workflows/ci.yml`) is a real
  gate rather than a permanently-failing step people have learned to ignore.
- No deep-linkable clean URLs; the console uses `#/analytics/{id}`. Acceptable
  for an internal operations surface, and it removes the need for server-side
  history fallback in the static host.
- Routing behaviour is now the project's own to maintain and test. Covered by
  `frontend/src/lib/api.test.ts` and the 5 passing frontend tests; the routing
  logic itself is small enough to read in full.
- Browser back/forward works, because hash changes are history entries.
- Sets a precedent worth stating plainly: **a dependency whose advisory surface
  exceeds the code it replaces is not a dependency worth having.**

## References

- `frontend/package.json` — dependency set after removal
- `.github/workflows/ci.yml` — the `security` job that keeps the count at zero
- [`docs/04-security-guide.md`](../04-security-guide.md) — supply chain (A06)
