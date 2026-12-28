# Workroom Relay: product spec

Version 1, December 28, 2026. Status: working code, not released. Evidence links are in [Research](#research).

## The job

A script, a deploy or an agent run stops because it needs a person. The person is away from the keyboard. They should read what will happen on their phone, tap once, and be sure that what they read is what runs.

**First user.** A developer who leaves Claude Code working and walks away. The run stops at a permission prompt and nobody knows. Next are people who start a slow or risky script and leave, and Smithers users, whose runs already wait for approvals.

**What it costs them today.** People have written down what happened:

| Loss | Source |
| --- | --- |
| A session sat stuck for about 8.5 hours before anyone noticed | [Claude Code #97911](https://github.com/anthropics/claude-code/issues/97911) |
| 34 minutes on average before a waiting prompt was noticed, over one logged week | [ccnotifier](https://dev.to/ccnotifier/how-i-stopped-losing-time-to-stalled-claude-code-sessions-28ji) |
| Stopped at minute three, found at minute forty | [pederaa](https://dev.to/pederaa/how-to-know-when-a-claude-code-agent-needs-your-approval-without-watching-the-terminal-5ekf) |

These are self-reports, and several authors built their own tool. That shows the pain is real. It does not show that anyone will pay.

**What auto mode changes.** Claude Code now starts in [auto mode](https://code.claude.com/docs/en/permission-modes), where a classifier answers most prompts. That removes much of the routine waiting above, and it is why Relay's Claude Code settings start with rules instead of prompts: auto mode decides the ordinary calls, and pushes, publishes and infrastructure changes always come to a person. We found this by driving the real client, version 2.1.358. In a default session our first hook never fired, and once a rule forced the prompt, its approval was ignored.

**The workaround today.** People poll the terminal, turn permission prompts off, or install a hook that forwards the prompt. We read the pages of 11 remote-control and approval projects, among them claude-remote-approver, claude-push, ghost-code, Happy, Omnara and Anthropic's own Telegram plugin. None of those that relay approvals documents that an approval is tied to the exact input it was given for.

## The promise

One tap decides one request, for one version. Relay enforces it at the moment the command starts:

| Rule | How it holds |
| --- | --- |
| The version covers everything shown and everything pinned | SHA-256 over the title, text, file bytes, exact arguments, commit and choices. The button shows 8 characters of it and carries 16, which are compared with the stored request |
| Content that changed after the tap is caught | `run` pins the script it starts and reads every pinned file again just before it starts it. See [the limit](#boundaries) |
| Claude runs the call that was read | The card shows the whole call, and Claude holds that call until the answer comes |
| One decision | A single SQLite transaction moves a request out of `pending`. Later taps are told who decided |
| One use | A second transaction spends the approval. Two copies of a script cannot both run |
| No answer means no | Expiry, an outage, a crash, Ctrl-C and a missing configuration all exit without running |
| Only named people decide | Numeric Telegram or Slack user ids, checked when the tap arrives |
| Nothing is hidden | Long text is attached in full. Invisible characters are shown. Secret-looking values are masked and counted |

## Who it beats, and where it loses

| Alternative | Better than Relay at | Relay is better at |
| --- | --- | --- |
| Claude Code Remote Control and Channels | Reading and steering the whole session. Nothing to install | One card per decision, for scripts and other agents too. Claude's Telegram plugin has open reports of hidden commands and stray taps on links |
| Hooks that forward prompts, such as claude-remote-approver (77 stars) and claude-push (8 stars) | A two-minute setup, with no bot to create | Named approvers instead of a secret topic name, a wait of up to an hour instead of 90 to 120 seconds, and a card that closes when the terminal answers first |
| GitHub environments | Teams already deploying from Actions | Work that is not an Actions job. GitHub approves a job, and does not show the plan or file it will use |
| Spacelift, HCP Terraform, Atlantis | Terraform with policy, state and team roles | One command, no server, no per-seat price |
| trstringer/manual-approval | Approval inside a GitHub issue | A phone card, a pinned version and an answer that cannot be reused. Relay also needs a waiting process |
| ntfy with action buttons | Free transport to any phone | Knowing who tapped, for which version, exactly once |
| HumanLayer (hosted) | It had more channels, and its code can be self-hosted. The hosted service [ended on December 4, 2026](https://www.humanlayer.dev/shutdown) | Runs locally, with no hosted service to shut down |

**The strongest objection.** A tap is only advice unless the executor refuses a mismatch, and gated deploy platforms are already executors. That is why `run` exists: Relay starts the command itself. Where another system owns execution, Relay integrates only if that system runs exactly what was approved. Claude Code holds the call while it waits, and Smithers checks its own digest.

**The next objection.** Standalone approval products have ended. HumanLayer closed its hosted service, and LangChain archived [Agent Inbox](https://github.com/langchain-ai/agent-inbox) in September 2026. That is a reason to keep Relay small, local and free, not to build a company on it.

**What is not proven.** No outside person has used Relay. Approval actions for chat have few stars, which is weak evidence of demand. See [the grade](#grade).

## Experience

- **Setup is two questions.** `init` asks for a bot token, prints a link, and learns the chat and the approver when the person taps Start. A one-time code in the link stops a stranger from pairing. It finishes by sending a test card.
- **The card is the product.** Status first, then the title, the content, what runs and the version. [Every state](docs/cards.html).
- **The version is on the button.** "Approve 3f9a12c4", so the decision and its subject stay together.
- **The card finishes the story.** It says whether the command started, how it ended and how long it took. A failure also sends a new message, because an edited one notifies nobody.
- **A reply is a note, never a decision.** "No sugar" must not deny a deploy.
- **The terminal still works.** A Claude Code prompt waits in both places. The first answer counts. Claude does not report a yes typed there, so the card closes when the call finishes. If Relay fails, the prompt stays in the terminal.
- **No daemon.** The waiting script reads the chat itself. If several wait, one reads for all, and another takes over when it leaves.

## Boundaries

- **Same user, same trust.** Code running as your user can read the bot token and Relay's database. Relay protects a decision from accidents and other chat members. It does not sandbox an agent that has your shell.
- **The re-check is not a lock.** Something that rewrites a pinned file in the instant after the check can still win. Pass immutable artifacts where that matters.
- **One machine per bot.** Telegram gives each update to one reader. Two machines need two bots.
- **The script must stay up.** Relay does not resume a script that was killed. Run it again and it rejoins the same card.

**Left out on purpose:** two-person approval, "always allow", email, web dashboards, a hosted service, and free-text answers. Each needs a user who asks for it.

## Money

Relay is free and local, and costs nothing to serve. It is a reason to adopt Smithers, not a separate product to sell. A hosted relay would be the paid version, for teams that cannot keep a process running. Build that only after three teams ask.

## Grade

**A- for the product as built. B+ against the market.**

| Question | Grade | Evidence |
| --- | --- | --- |
| Is the deciding task better than the alternatives? | A | One tap for exactly what was read, with the version on the button. No approval project we read documents that |
| Does it hold up when things go wrong? | A | Every order of 12 operations, four steps deep, is compared with a small model of the rules. There are crash and outage tests, and end-to-end runs with the published Claude Code and Smithers clients |
| Is the first use easy? | B+ | Two commands to install and two questions in `init`, but no npm package yet |
| Does anyone want it? | B- | Written-down losses, no outside user yet |

Two gaps keep the market grade below A:

1. No outside person has completed a real approval with it.
2. It has run against servers that follow the published rules, not against live Telegram or Slack.

Both close in a day with one bot token and one person. **Stop if** three developers who lost time to a stalled Claude Code session try Relay and none still has the hook on after a week.

## Research

Notes are kept outside this repository. The sources that shaped the design:

- [Claude Code hooks](https://code.claude.com/docs/en/hooks): `PermissionRequest` can answer a prompt that an `ask` rule forced.
- [Claude Code #65910](https://github.com/anthropics/claude-code/issues/65910): an approval landed on a command nobody had read.
- [Claude plugins #3885](https://github.com/anthropics/claude-plugins-official/issues/3885) and [#7038](https://github.com/anthropics/claude-plugins-official/issues/7038): the command was hidden, and paths became links next to Allow.
- [Claude plugins #7370](https://github.com/anthropics/claude-plugins-official/issues/7370): "No sugar" was read as a permission reply.
- [n8n security update](https://community.n8n.io/t/security-update-01-october-2026/318054) and [OpenClaw advisory](https://advisories.gitlab.com/npm/openclaw/GHSA-98hh-7ghg-x6rq/): approvals from people who were not approvers.
- [trstringer/manual-approval #78](https://github.com/trstringer/manual-approval/issues/78): one rate limit orphaned the request.
- [GitHub deployment reviews](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments), [HumanLayer](https://www.humanlayer.dev/), [Telegram Bot API](https://core.telegram.org/bots/api) and [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode).
