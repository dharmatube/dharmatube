# Security

If you find a security problem in DharmaTube, write to **hello@dharmatube.tv**. Please do not open a public issue for it.

This covers the site at dharmatube.tv, its accounts and sign-in, its AI features and admin routes, and the code in this repository.

In the mail, say what you found, where (a URL, a route or a file), how to reproduce it and what someone could do with it. The maintainers read every report sent to that address and answer as soon as they can. There is no bug bounty.

Two requests while you look:

- Do not load-test or scan dharmatube.tv. Its database runs one query at a time, and heavy traffic takes the site down for everyone. Run the code locally instead (`README.md`, "Run it locally"): the local site makes no paid calls and touches no real data.
- Do not open, change or keep other people's data. If you reach any by accident, stop and tell us.

Not security problems: a wrong label or translation, a channel that should not be listed, an AI answer you disagree with, or an ordinary bug. Use the "Report a problem" issue form for those.
