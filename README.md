# PR Radar for Orca

An [Orca](https://github.com/stablyai/orca) plugin that shows your open pull requests and the reviews asked of you, across every repository, in a section per repository, and flags what needs you.

![The PR Radar panel: one repository expanded with pull requests in every state, another collapsed](assets/screenshot-dark.png)

Forked from [shakechi/orca-prs](https://github.com/shakechi/orca-prs) (MIT). The upstream history is kept, so `git fetch upstream` still works.

## What needs you

Colours follow GitHub's: red is blocked, yellow is a conversation waiting on you, green is ready.

| Row | Colour | Why |
| --- | --- | --- |
| **Fix**: your PR | red | Changes requested, failing CI or a merge conflict |
| **Reply**: your PR | yellow | **Unanswered comments**: an unresolved review thread where someone else spoke last, or a conversation comment newer than your last comment, review or commit |
| **Review**: someone else's PR | yellow | Your review (or your team's) is requested. `Re-requested` when you have reviewed it before, plus `New commits` when they pushed since your review |
| **Review**: a PR you reviewed | yellow | The author (or anyone) **replied** in a thread you started and it is still unresolved |
| **Merge**: your PR | green | Approved and ready |

Fix, Reply and Review count as needing you. The rest are grey and informational: **Todo** (draft, or no review requested yet), **Waiting** (on your reviewers), **Reviewed** (you asked for changes; waiting on the author).

Bot comments are ignored. Comments from accounts GitHub does not mark as bots (such as `pr-machine-user`) count.

## Where it shows up

- **Panel**: a section per repository, the repositories that need you first. Inside each, rows that need you first, then by state, then newest. A **New** badge marks activity by someone else since you last opened that PR from the panel; **Mark n seen** clears them all.
- **Opening a PR**: pressing a row opens the PR in your browser. On macOS with a Chromium-based browser (Chrome, Chrome Beta or Canary, Chromium, Brave, Edge or Vivaldi), if the PR is already open in a tab (including its Files or Commits page, or a link to a comment), PR Radar switches to that tab instead of opening another, and brings its window to the front, switching to the desktop and display it is on. Otherwise, and with any other browser (such as Safari, Firefox or Arc) or system, it opens a new tab as usual. See [Access and privacy](#access-and-privacy) for the permission this asks for.
- **Jumping to a workspace**: a row whose branch is checked out in one of your Orca workspaces has a branch button beside it. Pressing it shows that workspace, as clicking it in Orca's sidebar does. Workspaces are matched to pull requests by branch name, and the buttons follow as you create and remove workspaces.
- **Making a workspace**: a row with no workspace, whose repository is a remote of one of your local Orca projects, has a **+** button instead. Pressing it fetches the PR's branch and makes a workspace on that branch, tracking it, named after the PR and linked to it, then shows it. This is what Orca's own create-from-pull-request does; Orca's create dialog cannot be opened from a plugin. A PR whose branch lives in a fork cannot be fetched this way.
- **Status bar**: `n PRs need you`, with the reasons in its tooltip. Pressing it toggles the right sidebar.
- **Desktop notification** for:
  - a review requested from you, or re-requested after you reviewed again;
  - a reply in a thread you started on someone else's PR;
  - a review submitted on one of your PRs (`kato approved`, `kato requested changes`, `kato commented`);
  - one of your PRs starting to need you, or needing you for a new reason (failing CI, a conflict, new unanswered comments).

  Several at once arrive as one notification. Nothing already true when Orca starts is announced. Turn them off in **Settings → Plugins → PR Radar → Notify me**.

  Orca shows plugin notifications with the system's default sound, not the custom sound chosen in Orca's notification settings, and prefixes the title with the plugin id. A plugin cannot change either.

The worker fetches every 2 minutes in the background, whether or not the panel is open, plus when you open the panel or press refresh. Each fetch is three GitHub searches (`author:@me`, `review-requested:@me`, `reviewed-by:@me`), so a merged or closed PR drops out within 2 minutes. Review threads and comments are expensive in GitHub's GraphQL rate limit, which `gh` and Orca's own GitHub features share, so they are fetched separately: only for PRs updated since the last fetch, and for every PR at most every 10 minutes.

**Hide drafts** and **Hide older than** apply to your own PRs only, and never hide a row that needs you.

## Install

In Orca, open **Settings → Plugins**, search for **PR Radar** and press **Review & install**. Or in a terminal:

```sh
orca plugin install ninjars.pr-radar
```

The first run installs nothing: it lists the access PR Radar asks for and prints the same command with `--approve <fingerprint>`. Run that to install. PR Radar then appears as a pulse line at the top of the right sidebar.

It needs the [GitHub CLI](https://cli.github.com/), signed in: `gh auth login`.

### From source

```sh
git clone https://github.com/Ninjars/orca-pr-radar
cd orca-pr-radar
npm install
npm run install-plugin                          # lists the access and a fingerprint
npm run install-plugin -- --approve ap1-…       # installs
```

`install-plugin` copies the tracked files into `.dist/` and installs from there, because Orca refuses a folder containing symlinks and `node_modules/.bin` is full of them. Run it again after changing the code; changed files get a new fingerprint.

## Requirements

| | |
| --- | --- |
| Orca | 1.4.259 or later (developed on 1.4.277) |
| [GitHub CLI](https://cli.github.com/) | `gh`, signed in to github.com |

## Settings

| Setting | What it does |
| --- | --- |
| Repositories to show | Limits the list to these owners or repositories, for example `acme` or `acme/api`. Empty shows all |
| Path to the gh command | Full path to `gh`. Empty finds it on PATH |
| Notify me | Desktop notifications when a pull request starts needing you |

## Access and privacy

- The plugin runs a worker: a Node.js process with your user account's access to the machine.
- The worker runs `gh api graphql` with read-only queries. The sign-in stays in `gh`; the plugin never sees a token.
- It sends nothing anywhere except GitHub.
- Orca permissions: read and change its own settings, show desktop notifications, list your workspaces and projects (to match them to pull requests; the worker runs `git remote -v` in each project's folder to learn its repositories) and show one when you press its button.
- **Making a workspace**: when you press **+**, the worker runs `git fetch` for that one branch in the project's folder, then the `orca` command (`orca worktree create`) to make the workspace. Orca's plugin permissions do not cover this: the plugin API can only make a workspace on a new branch, so the worker uses the command Orca ships, with your user account's access, as it does `gh`.
- **Finding an open tab (macOS, Chromium-based browsers only)**: when you press a row, the worker runs a short script (`osascript`, JavaScript for Automation). For each of the browsers listed above that is running, it reads the URLs of the open tabs, switches to the one showing that PR if there is one, and brings that browser forward. It skips browsers that are closed or not installed, and never starts one. The tab URLs are compared on your machine and never stored or sent anywhere. It does not run JavaScript in your pages, read their content or change any tab.

  The first time, macOS asks once for each running browser, for example **"Orca" wants access to control "Google Chrome"**. The request comes from Orca because plugins run inside it. If you allow it, PR Radar uses your existing tabs in that browser. If you decline, every press opens a new tab, as it would without this feature. You can change your answer later in **System Settings → Privacy & Security → Automation → Orca**. Nothing is asked for a browser that is closed, or on Windows and Linux.

  The permission belongs to Orca, not just PR Radar. Once you allow it, any Orca plugin or terminal command run through Orca can control that browser too.

`orca plugin logs local.pr-radar` shows what the worker recorded.

## Development

There is no build step. Orca transpiles `src/` when it loads it.

```sh
npm install
orca plugin dev load .     # asks for approval
npm run check              # types, lint, manifest, tests and panel checks
```

| File | Role |
| --- | --- |
| `src/panel.tsx` | Draws the panel: sections, order, filters, the New marker |
| `src/worker.ts` | When to fetch; status bar and notifications |
| `src/collect.ts` | Runs the three searches and turns them into rows |
| `src/github.ts` | The GraphQL query and reading its answer |
| `src/classify.ts` | Each row's state and reason. Examples in `src/classify.test.ts` |
| `src/gh.ts` | Runs `gh` |
| `src/browser.ts` | Switches to a browser tab already showing the PR (macOS, Chromium-based browsers) |
| `fixtures/` | A fake `gh` for tests and `orca plugin check` |
| `scripts/compose-images.py` | Lays the `showcase` scenario's shots out as the catalog images |

## License

[MIT](LICENSE).
