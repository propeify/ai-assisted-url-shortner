# 0001 — Record architecture decisions

**Status:** Accepted — 2026-08-04

## Context

The brief supplied five one-sentence requirements. The decomposition in
[`docs/01-requirements-analysis.md`](../01-requirements-analysis.md) derived 33
functional requirements, a non-functional envelope, twelve ambiguities (A-1 to
A-12) and a risk register. Most of those derivations are judgment calls that a
reader cannot recover from the code.

Two specific problems follow:

1. A reviewer cannot distinguish a decision from an accident. `302` in a
   response looks identical whether it was chosen or defaulted.
2. Assumptions taken under ambiguity (A-1 to A-12) have reversal costs. Those
   costs are only payable if someone recorded what was assumed.

The assessment weights process evidence at roughly half the deliverable, so an
unrecorded rationale is not merely inconvenient — it is a missing artifact.

## Options considered

| Option                                          | Assessment                                                                                          |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| No ADRs; rationale lives in code comments        | The code is heavily commented, and those comments carry the *local* why. They cannot carry the options that were rejected, and a comment dies with the file. |
| One decision log section in `architecture.md`    | Becomes a list of assertions with no structure. Nothing forces "options considered" to be filled in. |
| One numbered ADR per irreversible choice         | Fixed structure forces the rejected options to be named. Immutable numbering makes cross-referencing stable. |

## Decision

One ADR per irreversible choice, numbered sequentially, in
`docs/adr/NNNN-kebab-title.md`, using the format **Context / Options considered
/ Decision / Consequences / Status**.

**Scope rule.** Write an ADR when reversing the decision would require any of:

- a data migration,
- a breaking API change,
- a change to the security or privacy posture.

Everything else is a code comment. Without this rule the directory fills with
records about variable naming and the real decisions become unfindable.

**Amendment policy.** ADRs are append-only. A reversed decision keeps its
number, has its status changed to `Superseded by NNNN`, and the superseding
record links back. Deleting an ADR destroys the audit trail that is the point
of having one.

**Timing.** The ADR is written before or alongside the code that depends on it,
never retrospectively as documentation cleanup. Retrofitted rationale is
rationalisation, and it reads as such.

## Consequences

- A reviewer can audit the decision set in one directory rather than
  reconstructing it from diffs.
- `git log docs/adr/` is a decision timeline independent of the code timeline.
- Overhead per decision is real; the scope rule is what bounds it.
- Risk: code changes without the ADR being amended, and the record becomes
  confidently wrong. Mitigated by a checklist item in
  [`CONTRIBUTING.md`](../../CONTRIBUTING.md) and by every ADR citing the file
  paths it governs, so a moved file surfaces a stale record.

## References

- [`architecture.md` §8](../../architecture.md) — decision-log pointer
- [`docs/01-requirements-analysis.md` §1.7](../01-requirements-analysis.md) — ambiguity register A-1..A-12
