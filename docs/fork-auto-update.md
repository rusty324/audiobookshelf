# Fork auto-update (GHCR + Watchtower)

The fork instance on hpnas (:13381, server fork + React fork) updates itself after a merge to `master` in either fork repository, but never while it is in the middle of something. The official instance (:13378) and the test instance (:13382) are not touched.

```
merge to master (server or React fork)
  -> GitHub Actions builds the image and pushes it to GHCR
  -> Watchtower on hpnas sees a new digest (checks every 5 minutes)
  -> runs the pre-update hook inside the running container
       server busy -> exit 75 -> Watchtower skips it and asks again next check
       server idle -> exit 0  -> Watchtower pulls, stops, recreates the container
```

| Instance            | Port  | Image                                        | Rebuilt on                            |
| ------------------- | ----- | -------------------------------------------- | ------------------------------------- |
| Fork + React client | 13381 | `ghcr.io/rusty324/audiobookshelf-fork-react` | server fork merge or React fork merge |

The fork is React only since the v3 sync (2026-12-20), so there is no Vue image any more; the `fork-vue` instance on :13380 is retired. The image is built from the React fork's `Dockerfile` with this repository as `abs-server`. This repository's root `Dockerfile` is not used: it bundles upstream's pinned official React client, not the fork's.

The image gets `latest` plus a `sha-<server>-<client>` tag for pinning or rolling back. Merges that only touch tests, docs or Markdown don't rebuild anything.

## What counts as busy

`GET /healthcheck/busy` (`server/utils/busyStatus.js`) answers `{"busy": bool, "reasons": [...]}`. It is busy while any of these is true:

- a task is running: m4b encode, embed metadata, library scan or watcher scan, match all, split, ebook sync, podcast episode download, OPML import
- an embed or podcast download is queued
- a backup is being written
- a playback session synced in the last N minutes (the hook's argument, 5 by default; `0` ignores playback)

The endpoint only answers callers on loopback (`127.0.0.1`/`::1`) and gives everyone else 403. The hook runs inside the container, so it is on loopback; requests through the published port or a reverse proxy are not. It needs no token, and it tells nobody outside what the server is doing.

The hook is `node /app/server/utils/updateGateCheck.js 5`. It exits 75 when busy, and also when it can't tell (timeout, HTTP error, an image without the endpoint): an update held by mistake costs a few minutes, a killed encode costs the encode. It exits 0 when the server is idle, or when nothing is listening at all (a crashed server has no work to lose).

## One-time setup

### GitHub

No secrets are needed: both repositories' workflows push with the built-in `GITHUB_TOKEN`.

1. Merge the server PR first. The React fork's workflow calls this repository's `.github/workflows/fork-images.yml` on `master`, so it must exist there before the React PR merges. The merge itself starts the first build of the image (Actions tab, "Fork images (GHCR)").
2. When it finishes, open your packages (github.com/rusty324?tab=packages). For `audiobookshelf-fork-react`: Package settings > Change visibility > **Public**. hpnas can then pull without logging in. (To keep them private instead, see below.)
3. In `audiobookshelf-fork-react`'s Package settings > **Manage Actions access**, add `rusty324/audiobookshelf-client-react` with the **Write** role. Without this, builds started by a React fork merge fail at the push step with a 403.
4. Merge the React PR.
5. Only if hpnas is not x86-64: add a repository variable `FORK_IMAGE_PLATFORMS` = `linux/arm64` (Settings > Secrets and variables > Actions > Variables) in **both** repositories. The default builds `linux/amd64` only, which halves build time.

### hpnas

In the fork checkout that holds `fork-data/` (where you run `docker-compose.yml` today):

```sh
git pull
# with nothing running in the fork instance (the first switch is not gated):
docker compose -f docker-compose.auto-update.yml pull
docker compose -f docker-compose.auto-update.yml up -d --remove-orphans
```

Same project, same service name and same `fork-data` folder, so this replaces the locally built container in place. `--remove-orphans` also removes the retired `fork-vue` container if it is still running (its data in `fork-data/vue` is left on disk); your `.env` (`AUDIOBOOKS_DIR`, `AUDIOBOOKS_MOUNT`) still applies. From now on use only `docker-compose.auto-update.yml`; running the old file would put the locally built image back.

Check that the gate answers (container names start with your checkout folder's name):

```sh
docker compose -f docker-compose.auto-update.yml exec fork-react node /app/server/utils/updateGateCheck.js 5
# [update-gate] server idle
```

**Private packages instead:** `docker login ghcr.io` on hpnas with a classic PAT that has only `read:packages`, then uncomment the `config.json` mount on the watchtower service.

## Day to day

- See what Watchtower did: `docker compose -f docker-compose.auto-update.yml logs -f watchtower`. A held update shows as `skipped=1`; the reason (`server busy: 1 running task(s): encode-m4b`) appears only with `WATCHTOWER_DEBUG: 'true'` set.
- Update now, ignoring the gate: `docker compose -f docker-compose.auto-update.yml pull fork-react && docker compose -f docker-compose.auto-update.yml up -d fork-react`
- Roll back or pin: set `fork-react`'s image to a `sha-...` tag from the package page and `up -d`. Watchtower then has nothing newer to pull for that tag.
- Stop auto-updating: `docker compose -f docker-compose.auto-update.yml stop watchtower`.

## Limits

- There is a gap of a moment between the hook saying "idle" and Watchtower stopping the container. A task started in exactly that gap is interrupted.
- Playback is judged by the last sync. Someone who paused 4 minutes ago still holds the update; a phone playing a downloaded book offline doesn't count at all.
- A task that never finishes holds updates for good. `skipped=1` repeating in the log for hours is the sign; restart the instance or use the "update now" command above.
- If a server merge and a React merge land within a few minutes, two builds of the React image run in different repositories and the one that finishes last becomes `latest`. Both start from `master` of the other repository, so this only matters if they finish out of order; the next merge fixes it.
- The fork instances mount the media read-only, so m4b encodes and embeds there fail when they try to write the result back. Your real encodes run on the official instance, which this does not update or guard.

## Keeping up with upstream

Upstream files touched: `server/Server.js` (one `require`, one route) and `server/managers/BackupManager.js` (a counter around `runBackup`). Everything else is new files: `server/utils/busyStatus.js`, `server/utils/updateGateCheck.js`, `.github/workflows/fork-images.yml`, `docker-compose.auto-update.yml`, this page. Upstream's own `docker-build*.yml` only run in `advplyr/audiobookshelf`, so they never collide with the fork's workflow.

If a sync adds a new kind of long-running work that doesn't go through `TaskManager`, add it to `gatherActivity` in `busyStatus.js`.
