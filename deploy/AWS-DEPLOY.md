# Deploying CodeVision.ai to one AWS server

An example of a small deployment: one EC2 server runs Docker Compose with Postgres, Redis, the API, the scan worker, the web app and Caddy
(automatic HTTPS). GitHub Actions builds the two images and pushes them to GitHub's container registry (GHCR), so the server never compiles
anything. Nothing deploys by itself: the workflow **Deploy to AWS** (`.github/workflows/deploy-aws.yml`) is started by hand.

Read [docs/security/production-hardening.md](../docs/security/production-hardening.md) before you open a server to other people.

Scans use the built-in analysis (`ANALYSIS_ENGINE=builtin`): the engines' own containers don't run on this stack, so no finding gets the
*Validated* level.

> These files are an example. Check each step against your own account, and expect to adjust them.

## Files

| File | What it does |
|---|---|
| `aws-launch.sh` | Creates the key pair, the security group, the server and its fixed address. Run it in AWS CloudShell |
| `aws-bootstrap.sh` | One-time server setup: Docker, log rotation, swap, automatic security updates |
| `docker-compose.aws.yml`, `Caddyfile` | The stack that runs on the server, from prebuilt images |
| `docker-compose.prod.yml` | The same stack, built on the machine it runs on |
| `Dockerfile.backend`, `Dockerfile.frontend` | The two images |
| `build-and-push.ps1` | Builds and pushes the images from a Windows machine instead of GitHub Actions |
| `.env.example` | The settings the server needs |
| [`UPDATE.md`](UPDATE.md) | How to update a running server, and how to go back |

## 1. Prepare the account

Turn on MFA for the root user, create a separate admin user for daily work, and set a budget alert. Keep every resource in one region.

## 2. Create the server

Run `aws-launch.sh` in CloudShell (`SSH_CIDR=<your address>/32 bash aws-launch.sh`), or create the same things by hand:

- Ubuntu Server 24.04 LTS (x86_64), at least 2 GB of memory and 30 GB of disk. The images are built for amd64, so don't choose an Arm type.
- A security group that allows 80 and 443 from anywhere and 22 from your own address only. Postgres and Redis are never published.
- An Elastic IP, so the address doesn't change.

Then connect with SSH and run `aws-bootstrap.sh`. Log out and back in.

## 3. Point a domain at it

`app.<DOMAIN>` and `api.<DOMAIN>` must both resolve to the server. They must share one parent domain, because the session cookie is
`SameSite=Lax`. Caddy requests the certificates when it starts.

## 4. Create the OAuth apps

- GitHub OAuth app: homepage `https://app.<DOMAIN>`, callback `https://api.<DOMAIN>/auth/github/callback`.
- Google OAuth client (web): redirect address `https://api.<DOMAIN>/auth/google/callback`.

## 5. Write the server's settings

On the server, create `~/codevision/.env` from `.env.example` and run `chmod 600 .env`. Type every secret on the server yourself: never paste one into
a chat, an issue or a commit. Model endpoint keys are explained in [docs/api-keys.md](../docs/api-keys.md).

If your images are private, sign the server in to GHCR once, with a token that has only `read:packages`:

```bash
docker login ghcr.io -u <your GitHub name> --password-stdin
```

## 6. Set up the workflow

In the repository, under Settings, Secrets and variables, Actions:

| Kind | Name | Value |
|---|---|---|
| Variable | `DOMAIN` | your domain |

Then run **Actions, Deploy to AWS, Run workflow**. It builds both images, pushes them, and shows their digests. In a fork, change `API_IMAGE` and `WEB_IMAGE` in the
workflow to your own registry path.

Copy `docker-compose.aws.yml` and `Caddyfile` to `~/codevision` on the server, set `IMAGE_TAG` in `.env` to the full commit the images were built from, and start them there:

```bash
cd ~/codevision
docker compose --env-file .env -f docker-compose.aws.yml pull
docker compose --env-file .env -f docker-compose.aws.yml up -d --remove-orphans
```

To update a server that already runs, follow [UPDATE.md](UPDATE.md).

The workflow can also do this last step over SSH: tick **Also update the server over SSH** when you run it. It is off by default, because it only works when the server accepts
SSH from GitHub's addresses, and limiting SSH to your own address is the recommended setting. It needs these too, and it takes no backup:

| Kind | Name | Value |
|---|---|---|
| Variable | `AWS_USER` | the server's user, `ubuntu` by default |
| Secret | `AWS_HOST` | the server's address |
| Secret | `AWS_SSH_KEY` | the private key of the deploy key pair |

## 7. Check it

`curl https://api.<DOMAIN>/healthz` answers `{"status":"ok"}`. Open `https://app.<DOMAIN>`, sign in, add a public repository and run a scan.
Settings, Usage shows whether the database, Redis and the worker are healthy.

## Backups

```bash
docker compose --env-file .env -f docker-compose.aws.yml exec postgres pg_dump -U codevision codevision | gzip > ~/backup-$(date +%F).gz
```

Encrypt the file, copy it off the server, and test a restore.

## Troubleshooting

| Symptom | Cause |
|---|---|
| The API stops with "Refusing to start in production" | A setting is missing or still a default; the message names each one |
| The site can't be reached | The security group must allow 80 and 443 |
| Caddy gets no certificate | `app.` and `api.` don't resolve to the server yet |
| Sign-in loops | The OAuth callbacks must match exactly, and both hosts must share the parent domain |
| The web app shows sample data | `NEXT_PUBLIC_API_URL` is set when the image is built: check the `DOMAIN` variable and run the workflow again |
| `pull access denied` | The server isn't signed in to GHCR |
