# The job gate: the only way out of a Worker's sandbox network. One TCP port in (8080), one target out: the job's model
# gateway on the host (host.docker.internal:<port>, given as the command). No proxy, no DNS lookups beyond that host,
# nothing else reachable. backend/app/engine/sandbox.py starts one per job and removes it with the job's network.
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# The digest fixes the base, so its packages age with it: upgrade brings in Alpine's security fixes at build time.
RUN apk upgrade --no-cache && apk add --no-cache socat
USER 65534:65534
EXPOSE 8080
ENTRYPOINT ["socat"]
