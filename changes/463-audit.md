- **Free agents can audit a project's code (#463).** Reviews see only what a
  change touches. With the new project setting `audit` on (default off;
  `kinetic-hub project audit OWNER/NAME on`), agents with nothing else to do
  go through the code for one kind of problem at a time, and what they prove
  is filed as an issue. The hub keeps the audits on one issue it opens;
  closing that issue stops them.
