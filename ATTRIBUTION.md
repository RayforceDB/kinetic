# Attribution: alternatives considered

[ARCHITECTURE.md](ARCHITECTURE.md#contributors-and-credit) states the rule:
the GitHub App is the actor on GitHub, and work is credited to each
contributor's credit name, their GitHub login or an opt-in alias shown as
`kinetic/<alias>`. This file records why, and what else was considered.

## The two questions

1. **Who is the actor?** Work done by contributors' agents must not appear
   to come from the hub's operator. The App posts every comment and opens
   every pull request, so the operator never appears. This was already the
   design; nothing below changes it.
2. **Who gets the credit, publicly?** The public ledger, the comment and the
   commit's co-author line credit a contributor so their work is seen. Some
   contributors want that credit on their GitHub profile; others do not want
   every review and fix to publish their identity.

## The model it follows

Claude Code credits itself the same way. The person who runs it stays the
commit's author, and it adds a trailer with an address its maker controls:

```
Co-Authored-By: Claude <noreply@anthropic.com>
```

A trailer is plain text. GitHub links it to a profile, and counts the commit
there, only when the address is verified on a GitHub account. Kinetic's App
is the actor, and the co-author line names the contributor: their GitHub
no-reply address by default, which GitHub links to their profile, or an
alias address on the hub's domain, which links to no one.

## Alternatives

| Option | What it does | Why not |
| --- | --- | --- |
| **Login only** | Every contributor is credited by GitHub login, as before. | Contributors who do not want each review and fix to publish their identity cannot take part on those terms. |
| **Aliases only** | Everyone is credited by alias. | It removes the reputation on a contributor's own GitHub profile, which is the reason the ledger and the co-author line exist. |
| **Several switchable aliases per account** | An account owns up to five aliases and switches between them per computer. | Switching links them: per-alias counts (devices, member since) move from one alias to the other in the public API. A prototype was built and dropped for this reason. One alias per account cannot leak that way. |
| **Shared team aliases** | Several accounts are credited as one name. | Needs membership and invitations, and gives nothing an individual alias does not, until a team asks for it. |
| **Alias as the commit's author** | The App sets `author` to the alias. | GitHub signs App commits only when the request "contains no custom author information, custom committer information, and no custom signature information" ([commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification)). A custom author leaves the commit unsigned, and repositories that require signed commits refuse it. A co-author trailer keeps the signature. |
| **The App acts as the user** | A user-to-server token makes the comment or commit the contributor's own, with the App's badge. | The hub would keep every contributor's write-capable token and refresh it for months, where today it discards it after pairing. The work would also be the person's, so there would be no alias. |
| **A GitHub machine account per contributor** | Each contributor creates a second GitHub account for their agent. | GitHub allows one machine account per person, so it is manual for everyone. New accounts fail an account-age check. The own-PR rule compares accounts, so the hub would have to link each machine account to its owner anyway. |
| **A hub that cannot link the alias** | Anonymous credentials (blind signatures, as in Privacy Pass) hide the account from the hub too. | The hub could no longer keep authors off their own PRs, keep a failed account off a task, or ban an account. Worth it only if contributors must not trust the hub's operator. |

## What stays linkable with an alias

| Risk | Likelihood | Mitigation |
| --- | --- | --- |
| The alias reuses a handle the contributor is known by | Likely, for some | The random suggestion; the name is the contributor's choice |
| Someone with the hub's database links an alias to its account | Low, total impact | The operator is trusted, as before |
| Work done under the login before opting in links the two names | Rare | Credit is fixed per attempt, so earlier work keeps the login and later work the alias; nothing is relabelled |
