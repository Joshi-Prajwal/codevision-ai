# Updating a running server

For a server set up with [AWS-DEPLOY.md](AWS-DEPLOY.md). Run the commands on the server unless a step says otherwise. The site is down for about a minute, in steps 7 and 8.
No command prints a secret: keep it that way when you paste output anywhere.

**Read the changelog of the version first.** What [1.0.2](#what-102-changes-on-a-server) and [1.0.1](#what-101-changes-on-a-server) change on a server is at the end.

Start each session on the server with this. `dc` is used in every step:

```bash
cd ~/codevision
dc() { docker compose --env-file .env -f docker-compose.aws.yml "$@"; }
```

## 1. Back up the database

```bash
umask 077
BACKUP=~/backup-$(date +%F-%H%M).dump
dc exec -T postgres pg_dump -U codevision -Fc codevision > "$BACKUP" && ls -l "$BACKUP" && sha256sum "$BACKUP"
```

You should see one file that isn't empty and its checksum. **Stop if there is an error or the size is 0.**

`FERNET_KEY` isn't in this backup. Without it the stored GitHub tokens can't be read, so keep a copy of it in your password manager.

## 2. Copy the backup off the server

On your own computer (PowerShell), with your key file, your server's address and the file name from step 1:

```powershell
scp -i <key.pem> ubuntu@<server>:backup-<date>.dump .
Get-FileHash backup-<date>.dump
```

The hash must be the one from step 1 (upper or lower case doesn't matter). The file holds your users' data: keep it encrypted, and delete it when you no longer need it.

## 3. Check the backup

Restore it into a scratch database, and compare that with the live one:

```bash
dc exec -T postgres createdb -U codevision restore_check
dc exec -T postgres pg_restore -U codevision -d restore_check --exit-on-error < "$BACKUP" && echo restored
for db in codevision restore_check; do
  dc exec -T postgres psql -U codevision -d $db -Atc "select '$db', (select version_num from alembic_version), (select count(*) from users), (select count(*) from findings), (select count(*) from audit_log)"
done
dc exec -T postgres dropdb -U codevision restore_check
```

You should see `restored`, then two lines with the same numbers (the live one may be slightly higher if someone is using the site). **The second value is the database's revision, for example `0034`: write it down for the rollback.** Stop if the restore reports an error.

## 4. Keep the version that runs now

```bash
for s in api web; do
  id=$(docker inspect --format '{{.Image}}' "$(dc ps -q $s)")
  name=ghcr.io/joshi-prajwal/codevision-$s
  docker tag "$id" "$name:before-update"
  docker image inspect --format "$s {{.Id}} {{.RepoDigests}}" "$name:before-update"
done
cp docker-compose.aws.yml compose.before-update.yml
cp Caddyfile Caddyfile.before-update
cp -p .env .env.before-update
```

You should see one line for `api` and one for `web`, each with a digest: note them. In a fork, use your own registry path as `name`.

## 5. Get the new files and settings

```bash
VERSION=v1.0.2
for f in docker-compose.aws.yml Caddyfile; do curl -fsSL -o "$f" "https://raw.githubusercontent.com/Joshi-Prajwal/codevision-ai/$VERSION/deploy/$f"; done
```

Add the settings that this version needs and your `.env` doesn't have. `IMAGE_TAG` is the full commit of the version, which is also the tag of its images:

```bash
[ -z "$(tail -c1 .env)" ] || echo >> .env
grep -q '^REDIS_PASSWORD=.' .env || echo "REDIS_PASSWORD=$(openssl rand -hex 24)" >> .env
grep -q '^API_IMAGE=.' .env || echo "API_IMAGE=ghcr.io/joshi-prajwal/codevision-api" >> .env
grep -q '^WEB_IMAGE=.' .env || echo "WEB_IMAGE=ghcr.io/joshi-prajwal/codevision-web" >> .env
sed -i '/^IMAGE_TAG=/d' .env && echo "IMAGE_TAG=<full commit>" >> .env
```

Then check. This prints only names, and nothing at all when everything is there:

```bash
for n in DOMAIN API_IMAGE WEB_IMAGE IMAGE_TAG POSTGRES_PASSWORD REDIS_PASSWORD SESSION_SECRET FERNET_KEY ADMIN_EMAILS; do grep -q "^$n=." .env || echo "missing: $n"; done
grep -q '^GITHUB_CLIENT_SECRET=.' .env || grep -q '^GOOGLE_CLIENT_SECRET=.' .env || echo "missing: a sign-in provider"
dc config -q && echo "compose file ok"
```

## 6. Pull the images

```bash
dc pull && dc images
```

`denied` means the images are private: sign in as [AWS-DEPLOY.md](AWS-DEPLOY.md) step 5 says. The site still runs the old version.

## 7. Update the database

```bash
dc stop api worker
dc run --rm migrate
```

You should see one `Running upgrade` line for each new revision, and none if the version has no new one. If it fails, go to [Roll back](#roll-back): each revision is all or nothing.

## 8. Start

```bash
dc up -d --remove-orphans
```

## 9. Check

```bash
sleep 30; dc ps --format 'table {{.Service}}\t{{.Status}}'
D=$(grep '^DOMAIN=' .env | cut -d= -f2)
curl -fsS "https://api.$D/healthz"; echo
curl -fsS -o /dev/null -w '%{http_code}\n' "https://app.$D/login"
dc exec -T postgres psql -U codevision -Atc "select version_num from alembic_version"
dc logs --since 5m api worker 2>&1 | grep -iE "error|refusing|traceback" || echo "no errors in the logs"
```

You should see `api`, `postgres` and `redis` as `healthy` and the rest as `Up`, then `{"status":"ok"}`, `200`, the new revision and `no errors in the logs`. In a browser: sign in, open a repository you scanned before, and run a scan.

When all is well for a few days, delete `*.before-update` and the backup on the server. `docker image prune` removes nothing that is tagged, so remove the `before-update` images by name.

## Roll back

The new version's image takes the database back first, because the old one doesn't know the new revision. Use the revision from step 3. What people did since the update is kept.

```bash
dc stop api worker
dc run --rm migrate alembic downgrade <old revision>
cp compose.before-update.yml docker-compose.aws.yml
cp Caddyfile.before-update Caddyfile
cp -p .env.before-update .env
[ -z "$(tail -c1 .env)" ] || echo >> .env
sed -i '/^\(IMAGE_TAG\|API_IMAGE\|WEB_IMAGE\)=/d' .env
echo "API_IMAGE=ghcr.io/joshi-prajwal/codevision-api" >> .env
echo "WEB_IMAGE=ghcr.io/joshi-prajwal/codevision-web" >> .env
echo "IMAGE_TAG=before-update" >> .env
dc up -d --remove-orphans
```

Then run the checks of step 9: the revision is the old one again.

**Only if the downgrade fails**, restore the backup instead. Everything written since step 1 is lost:

```bash
dc exec -T postgres dropdb -U codevision --force codevision
dc exec -T postgres createdb -U codevision codevision
dc exec -T postgres pg_restore -U codevision -d codevision --exit-on-error < "$BACKUP" && echo restored
```

Then continue from `cp compose.before-update.yml`.

## What 1.0.2 changes on a server

Coming from 1.0.1. From an older build, the next section applies too.

- No new setting is needed. `deploy/.env.example` now explains three optional ones that existed before: `SECURITY_ENGINE_ALLOWED_EMAILS`, `REVIEW_MAX_FILES` and `TRUSTED_PROXIES`. Leave `REVIEW_MAX_FILES` out or give it a number: with an empty value the API doesn't start.
- The database stays at revision `0035`. Step 7 prints no `Running upgrade` line, and going back to 1.0.1 needs no `alembic downgrade`.
- The web container no longer runs as root. There is nothing to do for that.
- Nobody has to sign in again. A scan that is running during the update is interrupted: start it again.

## What 1.0.1 changes on a server

Coming from a build made before 1.0.0:

| Setting | If it's missing |
|---|---|
| `REDIS_PASSWORD` | Nothing starts: Compose stops with `set REDIS_PASSWORD in .env` |
| `API_IMAGE`, `WEB_IMAGE` | Compose stops with `invalid reference format`, if you set them only in your shell before |
| `IMAGE_TAG` | `latest` runs, so a later pull can change the version without you noticing |
| `ADMIN_EMAILS` | Nobody can open `/admin` |
| `SECURITY_ENGINE_ALLOWED_EMAILS` (optional) | Only the admins get *Code Review + Security*; everyone else gets *Code Review only* |
| `SCANS_PER_USER_PER_DAY`, `SCANS_CONCURRENT_PER_USER`, `SCANS_GLOBAL_QUEUE` (optional) | The new limits apply: 30 a day and 1 at a time for each account, 40 for the server |

`SESSION_SECRET` must be 32 random characters or more, and different from `FERNET_KEY`, or the API refuses to start. **Never change `FERNET_KEY` during an update.**

- Everyone signs in again once: the session cookie has a new name. A session now also ends after 7 days without use.
- The database goes from revision `0034` to `0035`: sessions record when they were last used, and the audit log can no longer be edited. It can be undone, and undoing it loses only the last-used times.
- Redis restarts with a password. A scan that is waiting or running is interrupted: start it again.
