# GitHub Cleaner

A local dashboard for reviewing and cleaning up old GitHub releases, package
versions, Actions workflow runs, artifacts, and caches.

GitHub Cleaner previews what it plans to remove, re-checks GitHub immediately
before a clean, and shows progress while it works. It runs on your computer and
listens on `127.0.0.1` by default.

## Requirements

- Node.js 20 or newer
- A GitHub classic personal access token with the scopes `repo`,
  `read:packages`, and `delete:packages`

The token's permissions determine what GitHub Cleaner can see and delete. Use a
token only on a computer you trust.

## Start the app

```sh
git clone https://github.com/AndreBooysen/github-cleaner.git
cd github-cleaner
npm start
```

Open [http://127.0.0.1:7777](http://127.0.0.1:7777) in your browser. There are no
frontend build steps or additional npm packages to install.

To use a different local port:

```sh
PORT=8080 npm start
```

The server still binds to `127.0.0.1`; do not expose it directly to the public
internet.

## Connect to GitHub

1. Create a classic personal access token with `repo`, `read:packages`, and
   `delete:packages` scopes.
2. Paste it into the app's **Connect to GitHub** form and select **Connect**.
3. GitHub Cleaner checks the token and stores it in `.token` in the project
   folder. `.token` is excluded by `.gitignore`.

The token is sent to GitHub by the local server. You can also configure it with
the `GITHUB_CLEANER_TOKEN` environment variable or in a local `.env` file; both
are gitignored.

## How to use

1. **Review the inventory.** GitHub Cleaner scans your personal repositories,
   organization repositories where you have admin access, and packages it can
   list. Review the cleanup summary and the per-repository preview before
   deleting anything.
2. **Choose what to keep.** The rules default to keeping the latest three
   releases, package versions, artifact sets per workflow run, and workflow
   runs per workflow. Caches are selected for cleanup by default. Change the
   checkboxes or keep counts to update the preview.
3. **Choose your confirmation level.** By default, one confirmation starts the
   clean and selected units proceed automatically. To review each unit just
   before it starts, check **Confirm each cleanup unit before it starts**.
   You can then confirm or skip each unit, or stop the clean.
4. **Start the clean.** Select **Clean** and review the browser's confirmation
   prompt. The server then re-checks the selected items against fresh GitHub
   data before making any delete requests.
5. **Watch progress.** The progress panel shows the re-check, completed safe
   units, and any failures. Use **Pause** to hold before the next unit and
   **Resume** to continue. **Stop after this unit** lets the current unit
   finish, then prevents later units from starting.
6. **Refresh the inventory.** When the clean finishes, select **Rescan to
   refresh** to see the current GitHub state.

The safety cap allows up to 25 selected actions per clean by default. If more
than 25 are selected, review the preview, check **lift first-run safety cap
(25)**, and press **Clean** again. The rejected attempt does not delete anything.

### Safe cleanup units

Progress and optional confirmation are grouped around operations that should
stay together:

- A release and its deletable tag are one unit. Releases sharing the same
  deletable tag are grouped together.
- All selected artifacts from one workflow run are one unit.
- Each package version, workflow run, and cache is one unit.

Pause and stop do not interrupt a GitHub request already in progress. Completed
GitHub deletions cannot be undone. An artifact set can be partially deleted if
GitHub reports a failure partway through; the result panel reports individual
outcomes and does not roll them back.

## Local files and logs

- `.token` — token saved by the app; gitignored and written with owner-only
  permissions.
- `.env` — optional local environment configuration; gitignored.
- `deleted-YYYY-MM-DD.jsonl` — append-only cleanup audit log created in the
  project folder.

Keep these files private and do not commit them.

## Development

Run the test suite with Node's built-in test runner:

```sh
node --test tests/*.test.js
```
