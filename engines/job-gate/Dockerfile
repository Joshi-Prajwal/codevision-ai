# The job gate: the only way out of a Worker's sandbox network. One TCP port in (8080), one target out: the job's model
# gateway on the host (host.docker.internal:<port>, given as the command). No proxy, no DNS lookups beyond that host,
# nothing else reachable. backend/app/engine/sandbox.py starts one per job and removes it with the job's network.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
# The digest fixes the base, so its packages age with it: upgrade brings in Alpine's security fixes at build time.
RUN apk upgrade --no-cache && apk add --no-cache socat
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["socat"]
