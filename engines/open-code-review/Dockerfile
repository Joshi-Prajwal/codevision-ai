# CodeVision's Reviewer worker: Alibaba Open Code Review (Apache-2.0), built from the vendored source in src/
# (VENDORED.md says what was kept). backend/app/engine/reviewer.py runs it with the repository mounted read-only at /repo.
FROM golang:1.27-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=auto GOFLAGS=-trimpath
WORKDIR /src
COPY src/go.mod src/go.sum ./
RUN go mod download
COPY src/ ./
RUN go build -ldflags "-s -w -X main.Version=vendored-2026-10-22" -o /out/opencodereview ./cmd/opencodereview

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# ocr needs git >= 2.41 (Alpine 3.22 ships 2.49).
# upgrade: the digest fixes the base, so Alpine's security fixes since then come in at build time.
RUN apk upgrade --no-cache && apk add --no-cache git ca-certificates && adduser -D -u 1000 ocr
COPY --from=build /out/opencodereview /usr/local/bin/opencodereview
COPY LICENSE /usr/share/licenses/open-code-review/LICENSE
RUN git --version && opencodereview --version
USER ocr
WORKDIR /work
ENTRYPOINT ["opencodereview"]
