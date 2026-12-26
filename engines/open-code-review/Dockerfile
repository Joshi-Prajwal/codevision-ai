# CodeVision's Reviewer worker: Alibaba Open Code Review (Apache-2.0), built from the vendored source in src/
# (VENDORED.md says what was kept). backend/app/engine/reviewer.py runs it with the repository mounted read-only at /repo.
FROM golang:1.26-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=auto GOFLAGS=-trimpath
WORKDIR /src
COPY src/go.mod src/go.sum ./
RUN go mod download
COPY src/ ./
RUN go build -ldflags "-s -w -X main.Version=vendored-2026-10-22" -o /out/opencodereview ./cmd/opencodereview

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
# ocr needs git >= 2.41 (Alpine 3.22 ships 2.49).
# upgrade: the digest fixes the base, so Alpine's security fixes since then come in at build time.
RUN apk upgrade --no-cache && apk add --no-cache git ca-certificates && adduser -D -u 1000 ocr
COPY --from=build /out/opencodereview /usr/local/bin/opencodereview
COPY LICENSE /usr/share/licenses/open-code-review/LICENSE
RUN git --version && opencodereview --version
USER ocr
WORKDIR /work
ENTRYPOINT ["opencodereview"]
