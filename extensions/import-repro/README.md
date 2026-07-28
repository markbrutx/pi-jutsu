# import-repro

`/ir` — import a pi session shared as a gist and switch to it.

Tailored to pi-mono's issue-analysis CI workflow
(`.github/workflows/issue-analysis.yml`): the CI job analyzes a GitHub issue
in a throwaway checkout and uploads the resulting session as a gist. `/ir`
downloads the session, rewrites the recorded cwd to your local checkout,
installs the file into the current session directory, and switches to it —
so you continue the investigation locally with full context.

Accepted references:

```
/ir <gist-id>
/ir https://gist.github.com/<user>/<gist-id>
/ir https://pi.dev/session/#<gist-id>
/ir https://github.com/<owner>/<repo>/issues/<n>   # scans comments for a gist link
```

Also works non-interactively: `pi "/ir <gist-id>"`.

Uses the GitHub API anonymously for public gists; issue scanning uses the
`gh` CLI when available. If you don't run a similar session-sharing CI
workflow, this extension is mostly a reference implementation.

## Install

```json
{
  "extensions": ["/path/to/pi-jutsu/extensions/import-repro"]
}
```
