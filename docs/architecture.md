# Architecture and operations

The Control Room accepts an operator's task and displays its history. The runner owns state transitions, starts [T3 Code](https://github.com/pingdotgg/t3code) sessions in separate Git worktrees, and opens a GitHub PR after checks and any required independent review. GitHub reports CI results and merges only if the requested SHA still matches.

```mermaid
sequenceDiagram
    actor Operator
    participant Room as Control Room
    participant Runner
    participant T3
    participant GitHub
    Operator->>Room: Queue a task
    Room->>Runner: Deliver the saved request
    Runner->>T3: Build and review when required
    Runner->>GitHub: Open the PR
    Runner-->>Room: Save proof and reviewed SHA
    Operator->>Room: Approve that revision
    Room->>Runner: Deliver the approval
    Runner->>GitHub: Verify CI and merge the approved SHA
```

## Local installation

The Control Room listens on loopback port 4180. The installer opens an authenticated browser session. The separate T3 instance listens on loopback port 4388. Both use `~/.software-factory/local`. The runner and dashboard use the same project registry. The dashboard persists commands before it returns success. The runner saves an applied command's receipt with the task before it acknowledges delivery, so a restart can safely retry a command.

| Data | Location |
| --- | --- |
| Project registry and model preferences | `~/.software-factory/local/config.json` |
| Tasks, review history, approvals, and uploaded proof | `~/.software-factory/local/factory.sqlite` |
| Local runner and dashboard shared credential | `~/.software-factory/local/local-token`, mode `0600` |
| Worktrees, temporary evidence, logs, and T3 checkpoints | `~/.software-factory/local/` |
| GitHub and agent credentials | Their own CLI sign-ins and credential stores |
| Published branches and PRs | GitHub |

The SQLite export includes uploaded evidence and its content identifiers. To resume a running agent session after moving machines, also preserve the worktree and the T3 data directory. Treat exports and the state directory as private. Factory sends task context to the selected provider through T3.

The registry maps each project to a repo, base branch, command, and required GitHub check names. A project can set `reviewMode` to `always` for an independent review on every change. The default, `auto`, skips the second agent for a small Markdown-only update to one README or documentation file when the final diff qualifies and any available triage marks it routine, small, and ready. Sensitive documentation and changes needing repair or investigation still get independent review. Every PR requires proof, operator approval for its exact commit, and passing CI before merge. A second provider is optional. The runner prefers a different provider for review when both are available and otherwise starts a fresh session. Optional usage readings and local pstack skills are independent of task execution. `publishTaskTitle` can be enabled per project for operators who want task titles in commit subjects and PR titles. Proof and task conversation stay in Factory either way.

Set `retryVitestWorkerStart` to `true` for projects that use Vitest to retry the local check once if a test worker exits during startup. Assertion failures and repeated startup failures still block the task.

## Task triage and subscription capacity

Set `triageMode` in the operator's runner config. The setting applies to local and hosted runners.

| Mode | Behavior |
| --- | --- |
| `off` (default) | Uses the existing provider and model routing. |
| `shadow` | Records Jev's suggested effort, model class, readiness, and capacity decision beside the actual route and measured token usage. Dispatch follows the existing policy. |
| `enforce` | Uses those recommendations to select a model, ask for missing product decisions, investigate unknown repo facts, and queue stages that need more quota. |

Shadow and enforce mode reuse the `software-factory-jev-vercel` Keychain credential. Jev receives bounded excerpts from the task, replies, and stage summaries through AI Gateway. Factory removes URLs and excludes attachment contents. If Jev is unavailable, the runner uses the configured model and an unknown effort estimate. It reuses an assessment until the stage, round, or inputs change. For a pilot, compare the estimates and measured outcomes in **Model routing** before switching to enforce.

An investigation has an eight-minute timeout. The runner checks that the worktree and commit stayed clean before using its findings.

Enforce mode protects an interactive reserve of 15 percentage points by default. Set `interactiveReservePercent` from 0 to 60 in the same config. The runner checks every reported quota window and allows 5, 15, or 30 points for small, medium, and large stages. Unknown effort uses 15 points. It accounts for stages already assigned to the provider. When a provider has no usage readings, automatic dispatch is limited to one small stage at a time.

The task shows why it is waiting and the next expected check. The runner rechecks when it polls, including after waking or restarting. **Run now** can spend the reserve for the current stage. Reported provider limits and cooldowns still apply. Provider percentages can also change outside Factory while a stage is running.

Upgrade the runner and dashboard before enabling enforce mode so the Control Room can accept **Run now**. Changing the runner config takes effect after the runner restarts.

## Pay-per-use GLM lane

GLM can serve as a third lane next to Codex and Claude Code. It runs inside Claude Code against an Anthropic-compatible endpoint, so briefs, skills, and proof work unchanged. GLM has no subscription windows, so the runner treats it as available unless a failure put it on cooldown. Reviews stay on Codex or Claude Code while either is configured, so GLM work is always checked by a subscription model.

- `glmRole: "routine"` (default) saves subscription quota. Jev grades each build. GLM takes routine builds for the first build and the first fix after review. Complex or sensitive work, a third build, and merge-conflict repairs go to Codex or Claude Code. On the first six Factory tasks this profile covered about half of all tokens. Without a Jev key, GLM builds only as a fallback.
- `glmRole: "fallback"` builds with GLM only when no subscription lane has room.
- `glmRole: "builds"` sends every build to GLM.

In every role GLM builds when both subscriptions are out of room, and labels override the profile: `glm` sends a task to GLM, `claude` or `codex` keeps it on that subscription.

Set it up with OpenRouter:

1. Store the key in the Keychain. You are prompted for it: `security add-generic-password -U -s software-factory-openrouter -a factory -w`
2. Register the lane in the Factory's T3: `python3 runner/glm_lane.py`
3. Add `"glm": "z-ai/glm-5.3"` under `providers` in the Factory config and restart the runner.

To move to the Z.ai GLM Coding Plan, store that key under `software-factory-zai`, run `python3 runner/glm_lane.py --zai`, and set the provider model to `glm-5.3`. GLM sends task context and code to the selected endpoint. Repair builds use `z-ai/glm-5.4`.

## Hosted Control Room

The hosted mode uses Vercel, Google sign-in, Vercel Queues, and PostgreSQL for task state and proof. Set the deployment's environment using [.env.example](../.env.example). Set `FACTORY_PROJECTS_JSON` to the runner registry's `projects` object, and `FACTORY_ORIGINS` to the complete list of sign-in origins. Keep `INGEST_TOKEN` in Vercel and the matching credential in the runner Mac's Keychain under `software-factory-ingest`. Google OAuth secrets, session signing, the PostgreSQL URL, and the Blob credential used by legacy merge reporting live in Vercel environment settings. Optional Jev routing uses the Mac Keychain service `software-factory-jev-vercel`. GitHub Actions stores its deployment credential in the production environment's `VERCEL_TOKEN` secret.

For an existing installation, set the new hosted variables and release configuration before deploying. On the Mac, `python3 runner/install.py --t3` copies the installed registry out of the application directory on first upgrade and refreshes the existing services. Back up the active runner state before upgrading. Local setup uses separate services and storage and can be tried on the same Mac.

See the [release runbook](../.github/release.md) for hosted deployments.

### Connect an MCP client to the hosted Factory

The hosted MCP endpoint supports public OAuth clients that use Client ID Metadata Documents (CIMD) or Dynamic Client Registration, with S256 PKCE and HTTPS or loopback callbacks. Sign in with the Google account configured as `FACTORY_OWNER_EMAIL` and approve the connection.

For ChatGPT, create a custom app in developer mode. Use your hosted endpoint, for example `https://factory.example.com/api/mcp`, and choose OAuth with Client ID Metadata (CIMD). The consent screen grants ticket creation and read access. Existing approval and merge controls stay in the Control Room.

| Tool | What it does |
| --- | --- |
| `list_projects` | Lists the configured project names. |
| `create_ticket` | Queues a ticket and returns a request ID for tracking. Reuse the same UUID v4 and inputs to retry a submission. |
| `list_tickets` | Lists recently updated tickets, with project and status filters. |
| `get_ticket` | Looks up a request ID or ticket identifier and includes the latest update, review summary, and PR link when available. |

A queued request becomes visible after the runner picks it up. OAuth uses the hosted Google sign-in and PostgreSQL configuration. On first use, the OAuth exchange creates a table to prevent reused codes or refresh tokens. For clients that support custom bearer headers, a dedicated `FACTORY_MCP_TOKEN` in Vercel is optional. ChatGPT uses OAuth.

## Task backends

Linear was removed as a task backend on 2026-12-05, so a hosted runner now needs `FACTORY_TASK_BACKEND=postgres` or `taskBackend` set to `postgres` in `cloud.json`, and stops with an error without it.
