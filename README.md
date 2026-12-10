# @foxnose/cli

FoxNose command-line interface.

## Install

```sh
npm i -g @foxnose/cli
foxnose --version
```

Node 20 or later is required. For a one-off run: `npx -y @foxnose/cli@<version> <command>`.

## Sign in

```sh
foxnose login
```

This opens the browser, where you approve the access the CLI asks for. On a machine without a browser, run `foxnose login --no-browser`: it prints the sign-in URL for you to open elsewhere. With `--json`, it prints one NDJSON line per event, and the first one holds the URL.

`foxnose whoami` shows the current sign-in. A sign-in for some projects or environments lists the environments it can use, with their keys. `foxnose logout` revokes it; `--all` signs out of every organization on the API origin.

Credentials go to the OS keychain. `--insecure-storage` stores them in a file instead.

### CI and scripts

Credentials from the environment take precedence over a stored sign-in:

| Variable                                              | Use                                  |
| ----------------------------------------------------- | ------------------------------------ |
| `FOXNOSE_TOKEN`                                       | a management access token            |
| `FOXNOSE_MGMT_PUBLIC_KEY`, `FOXNOSE_MGMT_PRIVATE_KEY` | a management API key pair (set both) |

The target of a command comes from flags, then `FOXNOSE_ORG`, `FOXNOSE_PROJECT` and `FOXNOSE_ENV`, then the nearest `.foxnose/config.json`. `foxnose link --org <org> --project <project> --env <env>` writes that file. Without flags, `foxnose link` links the one environment a sign-in for some projects or environments can use; when it can use several, it lists them and exits 2. `FOXNOSE_API_URL` selects the API origin and `FOXNOSE_CONFIG_DIR` the directory for the CLI's own files.

## Commands

- Session: `login`, `logout`, `whoami`, `link`.
- Resources, each with `list`, `get`, `create`, `update` and `delete` where the API has them: `orgs`, `projects`, `envs`, `collections`, `fields`, `components`, `component-fields`, `locales`, `apis`, `roles`, `flux-roles`, `keys`, `flux-keys`, `webhooks`, `resources`.
- `api <METHOD> <path>`: a request to any management route.
- `export`: the schema of an environment as YAML or JSON.
- `describe`: every command, as JSON.
- `skill install`: agent instructions.

Resource commands that write, and `api` with a method other than `GET`, take `--dry-run`, which prints the request without sending it. Resource commands that delete or remove, and `api DELETE`, ask for confirmation, or take `--yes` where there is no terminal.

Some deletes finish in the background: when the API answers 202 Accepted, a delete prints `{"deleted": "<key>", "pending": true}`, and the resource can still be read until it is gone. `foxnose api` prints the status of an empty answer, with `"pending": true` on 202.

## Output and exit codes

Without `--json`, resource commands print a table. With `--json`, a command prints one JSON document, and errors go to stderr as JSON. `login --json` prints NDJSON.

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

## Describe

`foxnose describe --json` lists every command with its arguments, options, examples, the exit codes, and whether the command writes or is destructive. Scripts and agents can read it instead of parsing help text.

## Agent instructions

`foxnose skill install` writes short instructions that tell a coding agent how to use this CLI.

```sh
foxnose skill install --target claude   # .claude/skills/foxnose/SKILL.md (Claude Code)
foxnose skill install --target codex    # AGENTS.md, in a marked block (Codex CLI)
foxnose skill install --target cursor   # .cursor/rules/foxnose.mdc (Cursor)
```

Files go under the current directory, or under `--dir <path>`. A reinstall into `AGENTS.md` replaces only the block between `<!-- foxnose:skill:start -->` and `<!-- foxnose:skill:end -->`. `--print` writes the instructions to stdout and creates no file.

The directory you name is used as you name it, links in its path included. Below it, the install follows no symbolic link: a linked directory or file there is refused, and AGENTS.md with unmatched foxnose markers is left untouched with exit code 1.

## License

Apache-2.0
