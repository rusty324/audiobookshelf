#!/bin/sh
# Wipes the test instance and starts it again on a freshly generated library.
#
#   ./reset.sh                    fork server + React client (abs-test)
#   ./reset.sh abs-test-vue       fork server + Vue client
#   ./reset.sh abs-test-official  official image
#
# Builds the image (SERVER_SRC / CLIENT_SRC from the environment or .env),
# stops every variant, deletes ./data/config and ./data/metadata, regenerates
# ./library, starts the chosen variant, creates the root user and libraries,
# and scans. Touches nothing outside this folder.
set -eu
cd "$(dirname "$0")"

service="${1:-abs-test}"
case "$service" in
  abs-test | abs-test-vue | abs-test-official) ;;
  *) echo "unknown service: $service" >&2; exit 2 ;;
esac

mkdir -p library data/config data/metadata

if [ "$service" != abs-test-official ]; then
  docker compose build "$service"
else
  docker compose pull "$service"
fi

docker compose --profile '*' down --remove-orphans

# Wipe and regenerate from inside the container: the files are owned by the
# container's user, and the image already has node and ffmpeg.
docker compose run --rm --entrypoint sh "$service" -c \
  'rm -rf /config/* /metadata/* && node /tools/make-test-library.js /testlibrary'

docker compose up -d "$service"
docker compose exec -T "$service" node /tools/bootstrap.js

port="${ABS_TEST_PORT:-$(sed -n 's/^ABS_TEST_PORT=//p' .env 2>/dev/null)}"
echo
echo "Test instance: http://$(hostname):${port:-13382}"
