---
name: foxnose
description: Manage a FoxNose project (collections, fields, resources, keys, schema export) with the foxnose command-line tool. Use when the task reads or changes FoxNose management data.
---

# FoxNose CLI

Use the `foxnose` command to read and change a FoxNose project.

## Set up

1. Install once: `npm i -g @foxnose/cli`. Use `npx -y @foxnose/cli@<version>` only for a one-off run.
2. Sign in: run `foxnose login --json`. It prints NDJSON: first a line with the sign-in URL, then, once the person approves, a line with the result. Give that URL to the person, ask them to open it and approve, and wait for the command to finish.
3. Link the directory: `foxnose link --org <org> --project <project> --env <env>`. This writes `.foxnose/config.json`. If you do not know the environment key, run `foxnose whoami --json`: a sign-in for some projects or environments lists the environments it can use in `environments`. `foxnose link --json` without flags links the only one, or lists the choices and exits 2 when there are several.

## Rules

- Always pass `--json` and parse its output.
- Resource commands that write, and `api` with a method other than `GET`, take `--dry-run`. Run them with `--dry-run` first, show the person what would be sent, and run them for real only after they agree.
- Resource commands that delete or remove, and `api DELETE`, need `--yes` without a terminal. Pass `--yes` only after the person has explicitly said to go ahead with that exact change.
- Run `logout` only when the person asks for it: it revokes the sign-in.
- A delete that prints `"pending": true` was accepted and finishes in the background; the resource can still be read for a while. To confirm it is gone, repeat `get` until it exits 5.
- Never print or store keys, tokens or secrets in files you create.

## Exit codes

| Code | Meaning                            |
| ---- | ---------------------------------- |
| 0    | success                            |
| 1    | API or operational error           |
| 2    | usage error                        |
| 3    | not authenticated or token expired |
| 4    | permission denied                  |
| 5    | not found                          |
| 6    | conflict                           |
| 7    | rate, plan or spend limit          |
| 8    | reserved                           |

On 3, run `foxnose login --json` again. On 4, tell the person what is missing; do not retry.

## Find what to run

- `foxnose describe --json` lists every command with its arguments, options, whether it writes and whether it is destructive. Read it before guessing a command.
- `foxnose api <METHOD> <path>` calls a management route that has no command. With a method other than `GET` it takes `--dry-run`, and a `DELETE` needs `--yes` without a terminal.
- `foxnose export` writes the schema of an environment as YAML or JSON. Use it to read the current structure.
