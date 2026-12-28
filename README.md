# Watertight

Checks whether the evidence for a pull request holds up. A green tick says the tests passed. Watertight asks whether they would have failed.

It runs your project as it was and as it would be, and answers these:

| Check | How |
| --- | --- |
| Tests and CI not weakened | Looks for skipped tests, silenced linters and edits to CI |
| Commands pass | Runs your own lint, type check and build |
| Tests pass, every time | Runs them three times, so a flaky one shows. If they take over a minute, all of them run once and the ones nearest to the change three times |
| The original tests still pass | Runs the tests as they were on the new code |
| New tests fail without the change | Runs the new tests on the old code |
| Tests notice when changed lines break | Breaks each changed line on purpose and runs the tests again. Only the part of a line that is new counts against the change |
| Old and new code compared | Calls the changed functions on both versions and shows what answers differently |
| The running app behaves | Starts it and asks it, or opens it in Chrome, if you say how |
| Matches the issue's examples | Calls your code with the examples written in the linked issue |

In a workspace, a package with no tests of its own is proven by the tests at the root. Browser tests are left out, and said to be, where no browser is installed.

It works for JavaScript, TypeScript, Go and Python. It needs Node 22, has no dependencies and uses no AI.

## Only for what the change breaks

When something fails, the old version is tried too. If it failed there in the same way, the report says it was already failing, and does not blame the change. What the change adds to an old failure still counts.

A pass means the evidence held. It does not mean there is no bug.

## Slow test suites

A suite that takes more than a few seconds is run in full only where that can change the answer:

- The tests nearest to the change are asked first. If enough of the deliberate breakages are caught by them, the rest of the suite is not asked about the few that were not, and the report says so.
- Several runs go at once, each in its own copy, if the whole suite has just shown that it passes that way. If it does not, everything runs one at a time, and that is not held against the change. In a suite that takes over a minute, only the nearest tests are shared out like this.

## Try it

```bash
git clone https://github.com/20041540MichaelKelly/watertight
cd your-project
node ../watertight/src/cli.mjs run --base main --head your-branch
```

It works in scratch copies. All it leaves in your folder is the report, in `.watertight-out`. It runs the branch's code, so use it on code you trust.

| Exit code | Meaning |
| --- | --- |
| 0 | It held up |
| 1 | It did not |
| 2 | It could not be settled |
| 3 | Something that already worked has changed, and a person has to say that is intended |

## On every pull request

```bash
node ../watertight/src/cli.mjs init
```

This adds two workflows and a copy of the checks to your repository. Commit them, then require the `watertight` status. To keep the checks in one company repository instead, use `init --from OWNER/watertight@COMMIT`.

The first workflow runs the pull request's code with no secrets and read-only access. The second only reads its result. The rules always come from the base branch, so a pull request cannot loosen the ones it is judged by.

It is also one of the checks in [Seaworthy](https://github.com/20041540MichaelKelly/seaworthy), which runs it for you.

## Settings

None are needed. `watertight.config.json` can change them:

```json
{
  "projects": { "web": { "commands": { "test": "npm run test:unit" } } },
  "prepare": ["npm run build:shared"],
  "always": [{ "name": "schema check", "run": "npx prisma validate" }],
  "criteria": { "mutationScore": 0.8, "repeat": 3 }
}
```

Commands under `always` must pass even if they failed before. The rest are listed, with their defaults, in [`src/detect.mjs`](src/detect.mjs).

## Licence

[MIT](LICENSE)
