# Release note fragments

A user-visible change to Kinetic carries its release note here in the same
pull request. Separate files avoid conflicts in `CHANGELOG.md`.

- Use one file per issue, such as `changes/319.md`. A separately delivered
  part of the same issue adds a stable suffix, such as `changes/319-push.md`
  (lowercase letters, digits and dashes).
- Write one list item starting with `- **What changed for users (#319).**`.
  Describe what happened before and what happens now. Include migration
  steps and compatibility warnings. Indent nested steps by at least two
  spaces. Indent wrapped issue numbers like `#12`, migration subheadings
  like `### Migration` and bold continuation paragraphs by two spaces too.
  Put a second top-level item in its own file. Avoid `#` or `##` headings
  and empty files. Internal work needs no note.
- Review the note with the diff, as the release will show it.

Only the release pull request collects these files into `## X.Y.Z` and deletes
them with `bun packaging/relnotes.ts`. This file stays. See the
[release instructions](../README.md#release-notes).
