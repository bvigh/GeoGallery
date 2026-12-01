# GeoGallery's database: PostGIS on PostgreSQL 16, plus pgvector for visual search (#99).
# Development, CI and the hosted instance all run it, as the tag docker-compose.yml names.
# .github/workflows/db-image.yml publishes it as ghcr.io/bvigh/geogallery-db:<the tag below>-pgvector-<PGVECTOR_VERSION>;
# deploy/db/image-name.sh derives that name from this file.
FROM postgis/postgis:16-3.7

# A database's text indexes are sorted by the C library's collation, so a rebuild of this image's tag
# must never bring another Debian release, and with it another glibc, under an existing database.
# Another release takes a new tag and the switching steps in docs/deployment.md §13.
RUN . /etc/os-release && test "$VERSION_CODENAME" = trixie

# Built from source at a pinned tag, so the image names its exact version. The tag's commit is checked
# too, so a tag moved upstream fails the build instead of changing what a rebuild publishes; for a new
# version, `git ls-remote https://github.com/pgvector/pgvector.git refs/tags/v<version>` prints it (the
# `^{}` line for an annotated tag). OPTFLAGS="" replaces pgvector's default -march=native, which tunes
# the build to the CPU it runs on: the image is built on CI's runners and runs on any x86-64 server.
ARG PGVECTOR_VERSION=0.8.7
ARG PGVECTOR_COMMIT=f37c13f68b57d2c3472b2214fbcff699d6d34876
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential git ca-certificates postgresql-server-dev-16 \
 && git clone --depth 1 --branch v${PGVECTOR_VERSION} \
      https://github.com/pgvector/pgvector.git /tmp/pgvector \
 && test "$(git -C /tmp/pgvector rev-parse HEAD)" = "${PGVECTOR_COMMIT}" \
 && make -C /tmp/pgvector OPTFLAGS="" \
 && make -C /tmp/pgvector install \
 && rm -rf /tmp/pgvector \
 && apt-get purge -y build-essential git postgresql-server-dev-16 \
 && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

LABEL org.opencontainers.image.source="https://github.com/bvigh/GeoGallery" \
      org.opencontainers.image.description="GeoGallery's database: postgis/postgis:16-3.7 with pgvector ${PGVECTOR_VERSION}"
