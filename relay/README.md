# Workroom Relay

Approve a waiting script, Claude Code prompt or Smithers run from Telegram or Slack. One tap decides, once, for exactly the version you read.

```bash
workroom-relay run "Replace the api server" --file plan.txt --pin tfplan -- terraform apply tfplan
```

Your phone shows the plan, the command and a button that names the version, such as **Approve 3f9a12c4**. Tap it and Relay checks that nothing changed, starts the command, and updates the card with how it ended. If you deny it, ignore it, or the plan changed after you tapped, nothing runs.

![Three Relay cards: waiting for a decision, finished, and failed](docs/cards.png)

Open [docs/cards.html](docs/cards.html) in a browser to see every state. The [product spec](SPEC.md) explains the choices.

> **Status:** early. Relay is tested with the real Claude Code and Smithers clients, and with stand-ins for Telegram and Slack. It is not on npm yet.

## Install

You need Node.js 22.19 or later. Relay has no dependencies and nothing to build.

```bash
git clone https://github.com/smithersai/takopi-smithers.git
npm install --global ./takopi-smithers/relay
workroom-relay --version
```

Keep the folder. The command runs from it, and `git pull` updates it.

## Connect your phone

```bash
workroom-relay init          # Telegram
workroom-relay init --slack  # Slack
```

For Telegram, `init` asks for a bot token from [@BotFather](https://t.me/BotFather), then prints a link. Tap **Start** and Relay learns which chat to use and that you are the approver. It ends by sending a test card. Use a new bot, because Telegram gives each message to only one program.

For Slack, `init` prints a link that creates the app from a ready-made manifest, asks for two tokens, and gives you a code to post in the channel you want to use. It needs no public address.

To let someone else approve, run `workroom-relay invite` and send them the link. If `workroom-relay serve` is running, stop it first.

You can try Relay before connecting anything. In a terminal with no chat connected, it asks you right there:

```bash
workroom-relay run "Say hello" -- echo hello
```

## Use it

### Run a command after approval

```bash
workroom-relay run "Deploy api to production" --file CHANGES.md --git -- ./deploy.sh production
```

`--file` shows a text file and pins its content. `--pin` pins a file without showing it. `--git` pins the current commit and any uncommitted changes, including new files. It does not see files that Git ignores, so pin a build output or an `.env` file with `--pin`. It refuses a repository with an edited submodule or another repository inside it. The command and its arguments are always pinned, and so is a local script it starts, such as `./deploy.sh`. For `sh deploy.sh` or a file that the script reads, add `--pin`.

### Ask from a script

```bash
if workroom-relay ask "Send 1,204 renewal emails?" --file recipients.csv; then
  ./send.sh
fi
```

```bash
region=$(workroom-relay ask "Which region goes first?" --choice us-east-1 --choice eu-west-1) || exit
```

`ask` checks the files when you answer. After that your script is in charge, so use `run` when you want Relay to start the command itself.

### Answer Claude Code from your phone

```bash
workroom-relay claude --settings
```

Add the printed `permissions` and `hooks` to your `~/.claude/settings.json`, or to `.claude/settings.json` for one project. If the file already has those keys, merge them, so you keep your other settings. From then on, each Claude Code permission prompt also appears in chat, with the complete command, edit or plan. Answer in either place, and the first answer counts. Claude holds that exact call while it waits, so what you read is what runs. If you say yes in the terminal, the card closes when the call finishes.

Claude Code's auto mode settles most prompts by itself. The `ask` list in those settings names the calls that must always come to you, such as `git push`, `npm publish` and `terraform apply`. Edit it to fit your work. The rules match the text of a command, so `Bash(git push *)` does not cover `git -C . push`.

Questions with up to eight options get a button for each. If nobody answers within 55 minutes, the terminal keeps waiting. For runs that nobody watches, add `--deny-on-expiry` to the command in the settings, and Claude is told to continue without that step.

### Send Smithers approvals to chat

```bash
workroom-relay serve --smithers ~/code/my-project
```

Relay sends a card for each run that waits for an approval, a yes-or-no answer, or a choice of up to eight options. It hands your decision to `smthrs` unchanged, and Smithers checks it again. If the gate changes or someone answers in the terminal, the card says so. Questions that need typing stay in the terminal.

`serve` works only while it runs, so start it in tmux or as a service. After a restart it picks up the open cards. Telegram keeps a tap made meanwhile for a day. Slack does not, so tap again.

### Say why

Reply to the card before you tap. Your note appears on the card and goes back to the script with your decision. A reply never approves or denies anything.

## What happens when

| Situation | Result | Exit code |
| --- | --- | --- |
| Approved | `run` starts the command. `ask` returns | The command's own code, or 0 |
| Denied | Nothing runs | 10 |
| No answer in 30 minutes (`--expires` changes this) | Nothing runs. A late tap is refused | 11 |
| A pinned file, commit or change differs after the tap | Nothing runs | 12 |
| New content for the same request, or the approval was already used | Nothing runs | 13 |
| Wrong usage | Nothing is sent | 2 |
| The chat service rejects Relay, or nothing is connected | Nothing runs | 69 |
| Telegram or Slack is down | Relay retries until the request expires | |
| The script is killed while waiting | Run it again. It rejoins the same card with a new deadline, and a tap made meanwhile counts | |
| You press Ctrl-C | The card closes and nothing runs, even if someone has just tapped Approve | 130 |

If you ask again with the same title from the same folder but different content, the new card replaces the old one, and the old buttons stop working. Set `--key` to choose your own grouping.

`workroom-relay list` shows who decided what. `workroom-relay show <id>` adds the content and every tap, including refused ones.

## Run it in CI

Set these variables instead of running `init`:

| Variable | Value |
| --- | --- |
| `WORKROOM_RELAY_TELEGRAM_TOKEN`, `WORKROOM_RELAY_TELEGRAM_CHAT` | Bot token and numeric chat id |
| `WORKROOM_RELAY_SLACK_BOT_TOKEN`, `WORKROOM_RELAY_SLACK_APP_TOKEN`, `WORKROOM_RELAY_SLACK_CHANNEL` | Slack tokens and channel id |
| `WORKROOM_RELAY_APPROVERS` | Comma-separated ids such as `telegram:123456789` or `slack:U0123ABCD` |
| `WORKROOM_RELAY_HOME` | Where Relay keeps its state. Default `~/.workroom-relay` |

The job keeps running, and costs money, while it waits. Two machines cannot share one Telegram bot at the same time, so give parallel runners their own bots.

## Limits you should know

- **Relay is not a sandbox.** A program running as your user can read the bot token and Relay's state. Relay prevents mistakes and stops other people in the chat from approving. It cannot contain an agent that already has your shell.
- **The final check is not a lock.** Relay reads pinned files immediately before starting the command. If something else may rewrite them in that instant, pass files that cannot change.
- **Your content goes to Telegram or Slack.** Relay masks common secret formats and tells you when it did. Do not rely on that for confidential text.

## Develop

Relay uses Node.js and npm, unlike the Bun project around it.

```bash
npm ci
npm run check                              # types, tests and build
RELAY_MODEL_DEPTH=5 npm test               # explore longer histories of taps, crashes and deadlines
node scripts/cards.ts docs/cards.html      # redraw the card gallery
```

The tests start the real command against local stand-ins for Telegram and Slack. No account is needed.

Two slower checks use the published clients. Neither needs an account or calls a model:

```bash
npm run e2e:claude     # needs claude on your PATH
npm run e2e:smithers   # installs @smthrs/cli in a temporary folder
```
