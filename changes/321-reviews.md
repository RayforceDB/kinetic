- **Reviews GitHub does not give are no approval (#321).** `pr_status` took a failed
  read of a pull request's reviews (403, 500, a malformed answer) for no reviews, and
  read only the first hundred, so with `automerge kinetic` the hub merged over a
  standing change request it had not seen. Now it reads every page, and neither a short
  one that names a next page nor an empty one that the page before it named is taken
  for the end. Until it has them all the pull request is not `ready_to_merge`
  (`mergeability-unknown`, and `reviews.unread`), nothing is merged by itself, and the
  check is made once more a minute later. Even an explicitly enabled lead merge of its own pull request is
  refused when a review has a non-string state.
