# Example compose files

One file per instance, for comparing the official release with this fork.

For a fourth, throwaway instance on generated test data (port 13382), see [`test-server/`](../../test-server/README.md).

| File             | Instance                                                          | URL                    | Run from                                                                                 |
| ---------------- | ----------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| `official.yml`   | Official Audiobookshelf 2.38.0 (`ghcr.io/advplyr/audiobookshelf`) | http://localhost:13378 | its own folder: copy it there as `docker-compose.yml`                                    |
| `fork-react.yml` | This fork, React client                                           | http://localhost:13381 | the repository: `docker compose -f examples/docker-compose/fork-react.yml up -d --build` |

`fork-react.yml` is the same instance as the `fork-react` service in the repository's `docker-compose.yml`, sharing its `fork-data` folder. Use either the main file or this one, not both at once.

Setup, once:

1. Start the official instance and let it scan the library.
2. Stop it (`docker compose stop` in its folder), then seed the fork instances with a copy of its data from the repository root: `scripts/seed-fork-instances.sh <official-folder>/config <official-folder>/metadata`
3. Start the official instance again, then the fork instances.

Rules that keep the official instance safe:

- Only the official instance mounts the media read-write; the fork instances mount it read-only.
- Each instance has its own config folder. Never point two servers at one: a shared SQLite database can be corrupted.
- The media must be mounted at the same path inside every container (`/audiobooks` here), because the copied libraries store that path.
- The fork must be on the official instance's version or newer to open a copy of its database. The official image is pinned to `2.38.0` for that reason; move the pin when the fork syncs.

Browser cookies are shared across ports on one host, so signing in to one instance can sign you out of another. Use a different hostname per instance (`localhost`, `127.0.0.1`, the machine's LAN IP) or a separate browser profile.
