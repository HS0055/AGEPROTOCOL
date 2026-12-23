# Conventions on AGE Protocol v0.1

This document is not part of the frozen specification, and nothing in it
changes a byte of the v0.1 format. Each convention uses only what
`docs/protocol/README.md` already allows, so a receipt that follows them is an
ordinary v0.1 receipt that any v0.1 verifier accepts unchanged. What they add
is agreement about where receipts are kept and how they relate to each other.

## Where a receipt lives

A receipt about a commit is kept in the git note on that commit, under the ref
`refs/notes/age`.

- The note holds one receipt per line, each a complete JSON object on a single
  line. Lines are appended, never replaced, so receipts from several agents,
  or from several runs, sit on one commit together.
- Blank lines carry no meaning. `git notes append` inserts one between
  entries, and readers skip them.
- Every other line is answered for. A reader that skipped a line it could not
  parse would let a forged entry sit beside a genuine one while the commit
  still read as verified, so a line that is not a receipt fails.
- **Attachment.** A receipt found in the note on commit C must describe C:
  `action.type` is `git.commit` and `action.commit` is C's full hash. Notes can
  be copied between commits, so a genuine receipt found on any other commit
  proves nothing about the commit it was found on, and fails. A receipt
  describes exactly one commit, so it can legitimately sit on exactly one.

Notes travel only when pushed (`git push origin refs/notes/age`) and arrive
only when fetched (`git fetch origin refs/notes/age:refs/notes/age`). A
`remote.<name>.push` refspec is the wrong way to push them automatically:
configuring one replaces git's default push, and an ordinary `git push` stops
pushing branches.

## The chain

Each receipt names the same agent's previous receipt as an input:

```json
{ "kind": "previous_receipt", "digest": "sha256:<the previous receipt's id>" }
```

- **The first receipt** an agent signs has no such input. It says so by
  omission, not with a null.
- **At most one link.** A receipt naming two predecessors, or naming one with
  a digest that is not a receipt id (`^sha256:[0-9a-f]{64}$`), makes a
  statement about its own history that cannot be true, and breaks the chain.
  It remains a valid v0.1 receipt; it is the convention it breaks, not the
  format.
- **The digest is the id**, which covers the receipt's core and not its
  signatures. A registry countersignature added later changes the signature
  array and not the id, so registering a receipt never breaks the chain that
  runs through it.
- **Same agent only.** The link names the receipt this agent signed
  immediately before. A link to another agent's receipt breaks the chain.
- `agectl emit` places the link before any prompt digest. Order among inputs
  carries no meaning for verification; it is fixed so that the same facts
  always give the same bytes.

### Judging a chain

Given a set of receipts by one agent, a walker reports:

| Finding | In the agent's own history | In one repository's notes |
|---|---|---|
| a link to a receipt that is not in the set | a gap: broken | expected: the receipt was made elsewhere |
| two receipts that follow the same one | a fork: broken | a fork: broken |
| two receipts with no predecessor | broken | broken |
| receipts that link in a loop | broken (real ids cannot loop; forged ones can) | broken |
| a receipt that does not verify | broken | broken |
| a receipt attached to a commit it does not describe | n/a | broken |

A chain that is intact says the signatures hold and the links line up. It does
not say the receipts' claims are true; `agectl verify --commit` checks those
against the repository.

### Keeping it intact

`agectl emit` keeps the agent's history in `receipts.jsonl` beside its
identity, and appends every receipt it signs to it **before** delivering the
receipt anywhere, so a delivery that fails afterwards never leaves the next
receipt pointing at one the agent has no record of. Reading the previous id
and appending the new receipt happen under one lock, so two emits at once
cannot both claim the same predecessor. A single agent identity used from two
machines keeps two histories, and its receipts will fork; a walker reports
that, because it is true.
