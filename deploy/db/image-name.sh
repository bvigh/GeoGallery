#!/bin/sh
# Prints the name of the image deploy/db/Dockerfile builds: ghcr.io/bvigh/geogallery-db, tagged with
# the postgis/postgis tag it builds on and its pgvector version (16-3.7-pgvector-0.8.7).
# Fails when docker-compose.yml's db names another image: CI runs it on every pull request, and
# .github/workflows/db-image.yml publishes under the name it prints.
set -eu
cd "$(dirname "$0")/../.."

base=$(sed -n 's|^FROM postgis/postgis:\([^ @]*\).*$|\1|p' deploy/db/Dockerfile)
pgvector=$(sed -n 's|^ARG PGVECTOR_VERSION=\([^ ]*\)$|\1|p' deploy/db/Dockerfile)
if [ -z "$base" ] || [ -z "$pgvector" ]; then
	echo "deploy/db/Dockerfile needs a 'FROM postgis/postgis:<tag>' and an 'ARG PGVECTOR_VERSION=<version>' line" >&2
	exit 1
fi
image="ghcr.io/bvigh/geogallery-db:$base-pgvector-$pgvector"

# On a line of its own, so a failing `docker compose config` stops the script (set -e) with its own error.
images=$(docker compose config --images)
named=$(printf '%s\n' "$images" | grep '/geogallery-db:' || true)
if [ "$named" != "$image" ]; then
	echo "docker-compose.yml's db names '$named', but deploy/db/Dockerfile builds $image" >&2
	exit 1
fi
echo "$image"
