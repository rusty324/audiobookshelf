# Throwaway test instance

A fourth Audiobookshelf instance, on port **13382**, for trying updates and branches before they go near a real library. It runs on generated test data only: about 25 tiny books (6 MB) covering the cases that have caused trouble before.

| Instance           | Port  | Data                      |
| ------------------ | ----- | ------------------------- |
| Official           | 13378 | real                      |
| Fork, Vue client   | 13380 | copy of real              |
| Fork, React client | 13381 | copy of real              |
| **Test (this)**    | 13382 | generated, in `./library` |

## Safety

- Everything it reads or writes is inside this folder: `./library` (generated media), `./data` (config, metadata, Tailscale state). The compose file has no setting for a media path on purpose. Do not add one.
- The generator refuses to empty a folder that it did not create (it looks for its `.abs-test-library` marker).
- The library is mounted read-write, so organize, embed metadata, M4B encode and uploads can all be tested. That is fine because `./reset.sh` recreates it.

## Setup on hpnas (once)

Needs Docker Compose 2.17+ and GitHub access during builds, like the fork instances.

```sh
cd <this repo>/test-server
cp .env.example .env        # optional, everything has a default
./reset.sh                  # build, generate library, start, create user and libraries, scan
```

Then open `http://hpnas:13382` and sign in as `root` / `abs-test`. The first build takes a while (it builds the React client); later builds are cached.

`reset.sh` prints every item with its scanned length and series, which is a quick check by itself. `library/MANIFEST.md` says what each item is meant to test.

## Testing a change

**Fresh install of a branch:**

```sh
SERVER_SRC=https://github.com/rusty324/audiobookshelf.git#my-branch \
CLIENT_SRC=https://github.com/rusty324/audiobookshelf-client-react.git#my-branch \
./reset.sh
```

Either can be left out to use `master`. `#<tag>` and `#<commit>` work too, and so do local paths (`SERVER_SRC=..` is this checkout). Put them in `.env` to make them stick.

**Upgrade on existing data** (migrations, settings carried over): keep `./data`, change the source and rebuild in place.

```sh
./reset.sh                                                      # baseline on master
SERVER_SRC=...#my-branch docker compose up -d --build abs-test  # upgrade
```

**Upgrade from the official release:**

```sh
./reset.sh abs-test-official                  # official 2.38.0 (OFFICIAL_TAG to change)
docker compose stop abs-test-official
docker compose up -d --build abs-test         # fork takes over the same data
```

Going the other way (fork data back to official) does not work, because an older server cannot open a newer database. Run `./reset.sh abs-test-official` instead.

**Vue client:** `./reset.sh abs-test-vue`, or `docker compose up -d --build abs-test-vue` on existing data. The three variants share port 13382 and `./data`, so run one at a time.

## The test library

| Case                                                                                    | Items                                                                                                                                |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| VBR MP3 without a Xing header (ffprobe reads 52 s for a 120 s file)                     | `Ada Quill/VBR Without Xing`, with `VBR With Xing` as a control                                                                      |
| Multi-file with a bad-length part (the M4B-too-short repro: 170 s real, scans as 119 s) | `Bram Okonkwo/Mixed VBR Parts`                                                                                                       |
| Multi-file ordering                                                                     | `Five Part Book` (numbered), `Unnumbered Parts` (only track tags give the order), `Two Disc Book` (CD1/CD2 with the same file names) |
| Formats                                                                                 | single M4B with chapters and embedded cover, M4A parts, Opus, FLAC, CBR MP3                                                          |
| Series                                                                                  | `The Lantern Cycle`: books 1, 1.5, 2, 3, one with no number, an omnibus `#1-3`                                                       |
| Anthology                                                                               | `Various Authors/Tales Between Lanterns`: 3 authors, in two series at once (`#2.5` and `Harbor Stories #1`)                          |
| Ebooks                                                                                  | EPUB only, and audio plus matching EPUB in one item (progress sync)                                                                  |
| Names                                                                                   | non-ASCII and apostrophes, no tags at all (two authors, year, subtitle and narrator from folder names)                               |
| Damaged                                                                                 | MP3 cut at 40%: its header still claims 60 s but about 24 s of audio exists                                                          |
| Layout                                                                                  | a book folder nested inside another book folder                                                                                      |
| Podcast                                                                                 | one show with 3 local episodes, in its own library                                                                                   |

To add a case, add a block to `tools/make-test-library.js` and a row to this table, then `./reset.sh`.

## Reaching it from a cloud Claude session

Cloud sessions run in a container whose outbound traffic goes through a proxy with a host allowlist. hpnas is on your LAN, so the container cannot reach `hpnas:13382` directly. Two ways in:

### 1. Through your PC (works today, nothing to set up)

A cloud thread that is linked to your PC can run commands there, and your PC is on the same LAN as hpnas. From there it can call the API (`curl http://hpnas:13382/status`, log in, scan, read items) and open the UI in the Claude app's built-in browser. Limits: your PC must be on with the Claude desktop app running, and the thread drives the test from there rather than from its own container. A thread cannot run `./reset.sh` this way; you run that on hpnas, or the thread asks you to.

### 2. Over Tailscale (optional, not tested end to end)

This gives the test instance its own tailnet identity, so a cloud session could join your tailnet with access to this one port and nothing else.

On hpnas:

1. In the Tailscale admin console, add the tags and a rule to your policy file:

   ```jsonc
   "tagOwners": {
     "tag:abs-test":    ["autogroup:admin"],
     "tag:cloud-agent": ["autogroup:admin"]
   },
   "grants": [
     // your own devices can use the test instance
     { "src": ["autogroup:member"], "dst": ["tag:abs-test"],  "ip": ["tcp:80"] },
     // cloud sessions can reach the test instance on port 80, and nothing else
     { "src": ["tag:cloud-agent"],  "dst": ["tag:abs-test"],  "ip": ["tcp:80"] }
   ]
   ```

   If your policy still uses `acls` instead of `grants`, the equivalent is `{"action": "accept", "src": ["tag:cloud-agent"], "dst": ["tag:abs-test:80"]}`. Make sure no other rule lets `tag:cloud-agent` reach anything else.

2. Create an auth key tagged `tag:abs-test` (reusable off, ephemeral off, pre-approved), and put it in `.env` with the overlay turned on:

   ```sh
   COMPOSE_FILE=docker-compose.yml:docker-compose.tailscale.yml
   TS_AUTHKEY=tskey-auth-...
   ```

3. `docker compose up -d`. A machine named `abs-test` appears in the admin console; `http://abs-test` works from your own devices, and `http://hpnas:13382` keeps working on the LAN. You can expire the key once the node is registered: its state is kept in `./data/tailscale`.

For the cloud side:

1. Create a second auth key, tagged `tag:cloud-agent`, **ephemeral** and reusable, so each session's node disappears when the session ends.
2. In Claude, add a cloud environment for this project ([Project settings → Cloud environment → Add cloud environment](https://code.claude.com/docs/en/cloud-environments#network-access)). Under Network access, allow `pkgs.tailscale.com`, `controlplane.tailscale.com`, `login.tailscale.com` and `*.tailscale.com` (DERP relays). Add the key as a secret `TS_AUTHKEY`.
3. Setup script for that environment:

   ```sh
   curl -fsSL https://pkgs.tailscale.com/stable/tailscale_latest_amd64.tgz | tar xz -C /opt
   ln -sf /opt/tailscale_*_amd64/tailscale* /usr/local/bin/
   nohup tailscaled --tun=userspace-networking --state=mem: \
     --outbound-http-proxy-listen=127.0.0.1:1055 --socks5-server=127.0.0.1:1056 >/tmp/tailscaled.log 2>&1 &
   sleep 2
   tailscale up --authkey="$TS_AUTHKEY" --hostname="claude-cloud" --advertise-tags=tag:cloud-agent
   ```

   A session then reaches the instance with `curl -x http://127.0.0.1:1055 http://abs-test/status`.

Honest caveat: the cloud container's proxy inspects TLS, and Tailscale's control connection and DERP relays may not survive that even when the hosts are allowed. If `tailscale up` hangs or fails in a session, use route 1. Do not use Tailscale Funnel or a public tunnel for this: it would put the instance on the internet.

## Files

| File                           | What                                                             |
| ------------------------------ | ---------------------------------------------------------------- |
| `docker-compose.yml`           | the instance and its two variants                                |
| `docker-compose.tailscale.yml` | optional Tailscale sidecar                                       |
| `reset.sh`                     | wipe, regenerate, start, bootstrap                               |
| `tools/make-test-library.js`   | library generator (Node and ffmpeg, runs in the container)       |
| `tools/bootstrap.js`           | root user, libraries, scan, item listing (runs in the container) |
| `.env.example`                 | every setting with its default                                   |
