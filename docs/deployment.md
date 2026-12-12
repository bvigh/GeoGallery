# Deploying GeoGallery

This guide sets up a hosted GeoGallery instance with these parts:

- **One Linux server**, a KVM virtual server with Ubuntu 24.04. It runs PostGIS, the backend, the frontend (nginx) and Caddy, which terminates TLS. The hosted instance runs on a Hostinger KVM 4 in Germany; until November 2026 it ran on a Hetzner Cloud CX23.
- **Hetzner Object Storage**, which replaces MinIO for the media files and keeps the database dumps.
- **Logto Cloud** for sign-in. See [auth.md](auth.md).
- **Namecheap** DNS for your domain.
- **GitHub Actions** for CI and deployments that you trigger.

Throughout this guide, replace `example.com` with your domain, `geo.example.com` with the app hostname and `auth.example.com` with the Logto custom domain.

```
Browser ──https──▶ Caddy :443 ──▶ frontend (nginx) ──/api──▶ backend ──▶ PostGIS
   │                                                            │
   │  presigned GET (15 min)                                    │ PutObject / DeleteObject,
   └────────────────────────▶ Hetzner Object Storage ◀──────────┘ ranged GET, ffprobe
   │
   └──── login redirect ────▶ Logto (auth.example.com)
```

Browsers download media **directly from Object Storage** through presigned URLs. Media traffic therefore counts against the bucket's egress quota, not against the server's traffic. The server mostly writes to the bucket, which is free. Its reads are small: the first 1 MiB of a photo or ffprobe on a video, for the file re-read in the "Why here?" view and for `server retime`, and, once per item, a photo's original and a video's first keyframe for its tile and preview (#98). Inside Hetzner's `eu-central` they are free. From a server with another provider they count toward the bucket's egress, as do one-off jobs that read every original once, such as `server backfill-derivatives` (about the size of the photos: the videos are read in ranges).

---

## 1. Choosing a server and storage

Prices are monthly and exclude VAT, as of November 2026. Check them before you order.

### The server

Any KVM virtual server with the following works:

| Need | Why |
|---|---|
| x86-64 (amd64) | The database image (§8) is published for amd64 only, like the `postgis/postgis:16-3.7` it builds on. An ARM server, such as Hetzner's CAX line, needs an arm64 build of `deploy/db` on another PostGIS base image, such as `imresamu/postgis`, and arm64 builds of the backend and frontend images. |
| 4 vCPU | ffmpeg transcodes videos during upload, the backend makes every item's tile and preview with libvips and ffmpeg (one item at a time, two threads, at a lower priority), and the backend and frontend images are built on the server (§12). |
| 8 GB of RAM or more | With 16 GB, PostgreSQL keeps the whole database in memory: one real library's is 4.5 GB. The Checks page and the Admin page's storage count then read `gps_tracks` from memory. |
| 100 GB of disk or more | The disk holds the database, 14 days of dumps, Docker images and upload spools. An upload is spooled to disk 2–3 times, so the disk must hold several copies of your largest video. The media stays in the bucket. |
| A firewall outside the server | Docker writes its own iptables rules for published ports and bypasses `ufw`. |
| A console that works without SSH | It is the way back in after an SSH or firewall mistake. |
| A location in the EU | The privacy policy (`frontend/public/privacy.html` §4) names the provider and the country. Update it when either changes. |
| IPv6 (optional) | Without it, leave out the AAAA record (§5). |

Two servers that meet these:

| | Hostinger KVM 4 (the hosted instance) | Hetzner Cloud CX33 |
|---|---|---|
| CPU | 4 vCPU, shared; 2.4 cores sustained, more on CPU credits (below) | 4 vCPU, shared |
| RAM, disk | 16 GB, 200 GB NVMe | 8 GB, 80 GB |
| Firewall outside the server | hPanel's managed firewall | Cloud Firewall, free |
| Console without SSH | hPanel's Web Console, with root's password | Hetzner Console |
| Provider backups | Weekly, two kept, included | Daily, 7 kept, +20% of the server price |
| IPv6 | Not stated by Hostinger; check yours (§4) | Yes |
| Reads from the bucket | Count toward its egress | Free inside `eu-central` |
| Price | $12.99 on a 24-month term paid up front (a November 2026 offer), then $28.99 | €8.49 + IPv4 |

**CPU credits on Hostinger.** Every [Hostinger VPS plan](https://www.hostinger.com/vps-hosting) sustains 60% of its vCPUs, 2.4 cores on the KVM 4. Above that it spends [CPU credits](https://www.hostinger.com/support/how-cpu-credits-work-on-hostinger-vps/). A full balance lasts about 3 hours on all four cores; after that the server gets 30% until the credits refill. A transcode or an image build is a burst that the balance covers many times. A separate [limit](https://www.hostinger.com/support/6899741-what-is-the-cpu-use-limit-for-vps-at-hostinger/) on "high CPU usage for a long period" has no published threshold.

**If Hetzner's CX line is sold out:** try another location in `eu-central` (NBG1 or HEL1). CAX21 (€10.49, ARM) needs the PostGIS base image swap described above. CPX22 and CPX32 (€19.49 / €35.49) also work, but cost 2–4 times as much since the June 2026 increase.

**Location and image.** Put the server in the EU, as near to the bucket as the provider allows: FSN1 at Hetzner, Germany at Hostinger. Choose plain Ubuntu 24.04, without a control panel or app template, because Docker comes from Docker's own repository (§7). At Hostinger both are chosen at checkout, and changing either later means a reinstall that deletes the server with its backups.

### Object Storage

| Product | Choice | Approx. price | Why |
|---|---|---|---|
| Object Storage | 1 bucket, location **FSN1** (or NBG1) | €6.49 | Includes 1 TB of storage and 1 TB of egress. Further egress costs €1/TB. |

**Expected total:** the server, plus €6.49 for Object Storage. Logto Cloud's free plan costs nothing.

---

## 2. Order of operations

Users are keyed by the OIDC issuer string (see [auth.md → Issuer stability](auth.md#issuer-stability)). Do the steps in this order:

1. Object Storage bucket and credentials (§3)
2. Server and firewall (§4)
3. DNS records (§5)
4. Logto application and **custom domain**, which must be active before step 6 (§6)
5. Server software and configuration (§7–8)
6. First start, then `server invite --admin` (§9)

---

## 3. Object Storage

1. In the Hetzner Console, go to **Object Storage → Create bucket**.
   - Location: `FSN1`.
   - Name: bucket names are unique across all of Hetzner, so `geogallery` is probably taken. Use something like `geogallery-<you>`. The bucket name is not part of `storage_key`, so it can differ from your local `geogallery` bucket.
   - Visibility: **Private**.
2. Go to **Security → S3 credentials → Generate credentials**. Copy the access key and the secret key now: the secret is shown only once. The credentials apply to the whole project.
3. **Set CORS on the bucket. This step is required.** `Panorama360.tsx` and `Video360.tsx` load media with `crossOrigin = "anonymous"` so that WebGL can use it as a texture. Without a CORS rule, 360° photos and videos fail to render, while flat photos still show.

   Save this as `cors.json`:

   ```json
   {
     "CORSRules": [
       {
         "AllowedOrigins": ["https://geo.example.com"],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["*"],
         "ExposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
         "MaxAgeSeconds": 3600
       }
     ]
   }
   ```

   Apply it from your laptop with the AWS CLI:

   ```bash
   export AWS_ACCESS_KEY_ID=...  AWS_SECRET_ACCESS_KEY=...
   aws s3api put-bucket-cors --bucket geogallery-<you> \
     --cors-configuration file://cors.json \
     --endpoint-url https://fsn1.your-objectstorage.com --region fsn1
   aws s3api get-bucket-cors --bucket geogallery-<you> \
     --endpoint-url https://fsn1.your-objectstorage.com --region fsn1
   ```

4. **A second bucket `geogallery-<you>-backups`** for the database dumps in §11, with the expiry rule described there.

**The bucket is the only copy of your originals.** Hetzner does not back up Object Storage. Do one of the following:
- Keep the original files somewhere else.
- Or periodically mirror the bucket to another location, for example `rclone sync` to a Hetzner Storage Box or a disk at home.

The backend's settings for Hetzner:

| Variable | Value |
|---|---|
| `S3_ENDPOINT` | `https://fsn1.your-objectstorage.com` |
| `S3_REGION` | `fsn1` |
| `S3_BUCKET` | `geogallery-<you>` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | the generated credentials |

The credentials work from a server with any provider. `storage.NewClient` hard-codes path-style addressing (`UsePathStyle = true`), which produces URLs like `https://fsn1.your-objectstorage.com/<bucket>/<key>`. Hetzner documents virtual-hosted style, but its Ceph-based endpoint also accepts path style. If presigned URLs or uploads fail, see [§15](#15-known-gaps-to-fix-in-the-repo).

---

## 4. Server and firewall

1. **Order the server.**
   - Image: **Ubuntu 24.04**, plain.
   - Location: in the EU (§1). At Hetzner, FSN1, the same as the bucket.
   - SSH key: yours. At Hetzner, upload it first under **Security → SSH keys**. If the provider's setup asks for none, give root a long random password and add your key first thing in §7.
   - At Hetzner also: type **CX33**, public IPv4 and IPv6, **Backups: on**, name `geogallery`.
2. **Keep root's password** in your password manager, even when you log in with a key. Hostinger's Web Console logs in over SSH when you open it with one click. With SSH blocked, it asks for a username and password instead. hPanel can set a new password.
3. **Create the provider's firewall** with these inbound rules, everything else dropped, and attach it to the server:

   | Protocol | Port | Source |
   |---|---|---|
   | TCP | 22 | your home IP, if it is static; otherwise any |
   | TCP | 80 | any (needed for ACME HTTP challenges and the redirect to https) |
   | TCP | 443 | any |
   | UDP | 443 | any (HTTP/3) |

   - At Hetzner: **Firewalls → Create firewall**.
   - At Hostinger: a rule set on the VPS's firewall page in hPanel ([guide](https://www.hostinger.com/support/4805502-how-to-set-up-a-firewall-at-vps/)).

   Docker writes its own iptables rules and bypasses `ufw`. Hetzner's Cloud Firewall runs outside the server, so it catches a port that Docker publishes by mistake. Hostinger applies its firewall outside the server too, but it does not document whether it catches such ports or whether it filters IPv6. So the production compose file publishes no ports except Caddy's, and `ufw` (§7) covers the server itself.
4. **Note the IPv4 and IPv6 addresses.**
5. **Check the server before any personal data reaches it.** At Hostinger, do this within the 30-day [refund](https://www.hostinger.com/legal/refund-policy) window.
   - `lsb_release -d; nproc; free -m; df -h /` shows the system and the size you ordered.
   - IPv6: `ip -6 addr show scope global` lists an address, and `curl -6 -sS https://cloudflare.com/cdn-cgi/trace | grep ip=` prints it. Without one, leave out the AAAA record (§5).
   - The console works without SSH. In the provider's console, run `ufw deny 22/tcp && ufw --force enable`. SSH from your laptop must now fail while the console keeps working. Then run `ufw --force reset`.
   - `timedatectl` says the clock is synchronised. Presigned URLs and sign-in tokens fail on a skewed clock.
   - `systemctl list-units --type=service --state=running` shows what the provider runs on the server. Hostinger installs a malware scanner, and its Web Console offers an AI agent. Use the plain console instead: whatever the agent reads goes to the AI service behind it, and on this server a command's output can contain database rows or `.env`.

---

## 5. DNS at Namecheap

Keep Namecheap as the DNS host; moving DNS to the server's provider is not necessary. Go to **Domain List → Manage → Advanced DNS → Host records** and add:

| Type | Host | Value | TTL |
|---|---|---|---|
| A | `geo` | server IPv4 | Automatic |
| AAAA | `geo` | server IPv6 (leave the record out if the server has none) | Automatic |
| CNAME | `auth` | `domains.logto.app` | Automatic |

- To serve the app on the bare domain instead, use host `@` and set `PUBLIC_URL=https://example.com`.
- Remove Namecheap's default parking records (`CNAME www → parkingpage…`, the URL redirect record) if they conflict.
- The `auth` record is a CNAME, not an IP. Enter only the subdomain as Host, not `auth.example.com`. Namecheap adds the trailing dot to the value itself. `domains.logto.app` is the usual target; if Logto's **Settings → Domains** table shows a different CNAME value, use that one.
- Create the `auth` record **before** adding the domain in Logto (§6). Until it resolves, Logto rejects the domain with "custom hostname does not CNAME to this zone".
- Advanced DNS only applies while the domain uses **Namecheap BasicDNS** (Manage → Nameservers). If it uses other nameservers, add the records there instead. On Cloudflare, set the `auth` record to **DNS only**, not proxied.
- If the domain has CAA records, they must allow Logto's certificate authority, or SSL activation stalls after DNS verifies.

Check propagation with `dig +short geo.example.com` and `dig +short auth.example.com CNAME`. The second must print `domains.logto.app.`

---

## 6. Logto

Follow [auth.md → Logto Cloud](auth.md#logto-cloud-step-by-step). It covers:

- The application type: **Traditional web**.
- The redirect URI: `https://geo.example.com/api/auth/callback`.
- The post sign-out redirect URI: `https://geo.example.com/`.
- **The custom domain:** once the `auth` CNAME from §5 resolves, add `auth.example.com` under **Settings → Domains**. Wait until both DNS and SSL show as active. Logto re-checks automatically; this usually takes minutes but can take up to 24 hours.
- Social connectors, account linking and turning off registration.

Then verify the issuer:

```bash
curl -s https://auth.example.com/oidc/.well-known/openid-configuration | jq -r .issuer
# → https://auth.example.com/oidc
```

Check that Logto's free plan includes a custom domain. If it does not, you can start on `https://<tenant>.logto.app/oidc`. Switching later then requires `server rebind-issuer`, which works because Logto keeps the same `sub` values.

---

## 7. Preparing the server

Log in as root and set up a non-root user and Docker. **Keep this root session open** until the SSH test below passes.

```bash
ssh root@<ipv4>

apt update && apt -y full-upgrade
apt -y install unattended-upgrades fail2ban git jq rclone ufw
dpkg-reconfigure -plow unattended-upgrades

# Docker Engine and the compose plugin from Docker's apt repository
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
  https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  > /etc/apt/sources.list.d/docker.list
apt update && apt -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Container logs go to journald, which deletes them after 14 days (see "Log retention" below)
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/10-retention.conf <<'EOF'
[Journal]
MaxFileSec=1day
MaxRetentionSec=13day
SystemMaxUse=2G
ForwardToSyslog=no
EOF
systemctl restart systemd-journald
echo '{ "log-driver": "journald" }' > /etc/docker/daemon.json
systemctl restart docker

# 4 GB swap: protects against OOM when ffmpeg and an image build run at the same time.
# Check first: `swapon --show` prints nothing on a server without swap.
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# Deploy user. Membership in the docker group is root-equivalent: protect this account.
adduser --disabled-password --gecos "" deploy
usermod -aG docker deploy
mkdir -p /home/deploy/.ssh && cp ~/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh

mkdir -p /srv/geogallery && chown deploy:deploy /srv/geogallery
```

If root has no `authorized_keys` because you logged in with its password, write your public key to `/home/deploy/.ssh/authorized_keys` instead. Give `deploy` two keys: your laptop's and a spare one kept elsewhere. Check with `docker run --rm hello-world`. `docker info` should show `overlay2` and cgroup version 2.

**SSH.** Harden it with `/etc/ssh/sshd_config.d/10-hardening.conf`:

```
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
```

Then check the configuration and reload SSH:

```bash
sshd -t && systemctl reload ssh
```

**Before you close the root session, test `ssh deploy@<ipv4>` in a second terminal.** If you are locked out anyway, the provider's console with root's password gets you back in. At Hostinger, hPanel also has **Reset SSH** and **Reset firewall**.

**The host firewall.** `ufw status verbose` shows whether one already runs. Allow SSH before anything is enabled:

```bash
ufw allow 22/tcp            # first, whatever ufw status said
ufw default deny incoming && ufw default allow outgoing
ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw enable
```

`ufw` applies each rule to IPv4 and IPv6. It does not cover the ports that Docker publishes, so never give `db` or `backend` a `ports:` line. A port opened for debugging binds to the loopback address: `"127.0.0.1:5432:5432"`.

**Log retention.** The privacy policy (`frontend/public/privacy.html`) promises that server logs are deleted after 14 days at the latest. Caddy writes no access log, but nginx logs each request with the client IP (from Caddy's `X-Forwarded-For`), and Docker's default `json-file` driver never deletes anything. Docker can only rotate its logs by size, not by age, so the setup above sends container logs to journald instead:
- `MaxFileSec=1day` starts a new journal file every day. journald deletes a whole file once its **oldest** entry is older than `MaxRetentionSec`, so 13 days keeps every entry for at most about 14.
- `ForwardToSyslog=no` stops rsyslog from copying the entries into `/var/log/syslog`, which logrotate keeps for 4 weeks.
- `SystemMaxUse=2G` caps disk use; on a busy instance the oldest entries go even sooner.

`docker compose logs` works the same with journald. The log driver only applies to containers created after the change: on a server that already runs the stack, run `docker compose up -d --force-recreate`. Check with `docker inspect -f '{{.HostConfig.LogConfig.Type}}' $(docker compose ps -q frontend)` (prints `journald`) and `journalctl --disk-usage`.

Clone the repository as `deploy`:

```bash
ssh deploy@<ipv4>
git clone https://github.com/bvigh/GeoGallery.git /srv/geogallery
```

---

## 8. Production configuration

The development `docker-compose.yml` does not fit production:
- It hard-codes `S3_ENDPOINT: http://minio:9000`.
- The backend waits for MinIO.
- It publishes the database and backend ports.

Production therefore uses a separate compose file and a Caddyfile, both kept on the server (§15). Its database runs the image that development and CI run.

### The database image

The database runs `ghcr.io/bvigh/geogallery-db:16-3.7-pgvector-0.8.7`: PostGIS on PostgreSQL 16, with pgvector. [`deploy/db/Dockerfile`](../deploy/db/Dockerfile) builds it, and `.github/workflows/db-image.yml` publishes it to GitHub's container registry. Development (`docker-compose.yml`), CI and production run this one tag, and the server only pulls it.

**The package must be public**, so that servers and CI pull it without a login. GitHub's documentation disagrees on whether a package that a workflow creates starts public or private. After the first publish, open the package (your GitHub profile → **Packages** → `geogallery-db`). If it says Private, change it under **Package settings → Danger Zone → Change visibility**. A public package cannot be made private again. Until then, CI builds the image itself and a server's `docker compose pull db` is refused.

- `postgis/postgis:16-3.7` is Debian 13 with PostgreSQL 16, so a database made by the older `16-3.4` image needs no `pg_upgrade`, but it does need the steps in §13 ("Switching a database to this image").
- pgvector is built from source at a pinned tag, and the build checks the commit that tag names. The image therefore names its exact version, and a tag moved upstream fails the build instead of changing what a rebuild publishes. `OPTFLAGS=""` keeps the compiler from tuning the build to the CPU it runs on (pgvector's default, `-march=native`): the image is built on GitHub's runners and runs on any x86-64 server.
- Visual search (#99) will keep its vectors in pgvector. Until its migration runs `CREATE EXTENSION vector`, the extension is only installed, not used.
- The tag names the PostGIS image the build starts from and the pgvector version. `deploy/db/image-name.sh` derives it from the Dockerfile, and CI fails when `docker-compose.yml` names another. CI builds `deploy/db` for every pull request that changes it and runs the backend's tests on that build. A merge to `main` that changes `deploy/db` publishes the image.
- **A new version is a new tag.** Change the Dockerfile (the version, and the commit its tag names) and `docker-compose.yml` in one pull request. Once the merge has published the image, change the tag in `docker-compose.prod.yml` as well, and run `docker compose up -d db`. After a new pgvector version, also run `ALTER EXTENSION vector UPDATE` once visual search has created the extension.
- **Fixes under the same tag.** Running the workflow by hand on `main` builds the same tag again on the newest `postgis/postgis:16-3.7`, with PostgreSQL's minor releases and Debian's fixes. `docker compose pull db && docker compose up -d db` brings them to the server. The Dockerfile refuses a base on another Debian release, whose glibc could sort text differently under an existing database.
- Without the registry, `docker build -t ghcr.io/bvigh/geogallery-db:16-3.7-pgvector-0.8.7 deploy/db` builds the same image on the server.

### `docker-compose.prod.yml`

```yaml
services:
  db:
    image: ghcr.io/bvigh/geogallery-db:16-3.7-pgvector-0.8.7   # the tag docker-compose.yml names
    restart: unless-stopped
    environment:
      POSTGRES_DB: ${POSTGRES_DB}
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes:
      - db_data:/var/lib/postgresql/data
    shm_size: 1g
    # Sized for 16 GB of RAM; see the table below for 8 GB
    command: >-
      postgres
      -c shared_buffers=4GB
      -c effective_cache_size=12GB
      -c work_mem=32MB
      -c maintenance_work_mem=1GB
      -c random_page_cost=1.1
      -c effective_io_concurrency=200
    healthcheck:
      # Over TCP: on the first start, the image creates the database on a server that listens on its socket only
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 60s

  backend:
    build: ./backend
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB}?sslmode=disable
      S3_ENDPOINT: ${S3_ENDPOINT}
      S3_ACCESS_KEY: ${S3_ACCESS_KEY}
      S3_SECRET_KEY: ${S3_SECRET_KEY}
      S3_BUCKET: ${S3_BUCKET}
      S3_REGION: ${S3_REGION}
      INGEST_WATCH_DIR: /ingest
      LOG_FORMAT: json
      PUBLIC_URL: ${PUBLIC_URL}
      OIDC_ISSUER_URL: ${OIDC_ISSUER_URL}
      OIDC_DISCOVERY_URL: ${OIDC_ISSUER_URL}
      OIDC_CLIENT_ID: ${OIDC_CLIENT_ID}
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
      SESSION_TTL_HOURS: ${SESSION_TTL_HOURS:-720}
      CAMERA_TIMEZONE: ${CAMERA_TIMEZONE}
    volumes:
      - ./ingest:/ingest
    # no ports: only nginx reaches the backend, over the compose network

  frontend:
    build: ./frontend
    restart: unless-stopped
    depends_on:
      - backend

  caddy:
    image: caddy:2
    restart: unless-stopped
    depends_on:
      - frontend
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    environment:
      SITE_DOMAIN: ${SITE_DOMAIN}
    volumes:
      - ./deploy/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config

volumes:
  db_data:
  caddy_data:
  caddy_config:
```

**PostgreSQL's memory.** The image's default is 128 MB of shared buffers. A quarter of the RAM, with the page cache behind it, holds a 4.5 GB database once it is warm on 16 GB. On a server with 8 GB, use these values:

| Setting | 8 GB | 16 GB |
|---|---|---|
| `shared_buffers` | `2GB` | `4GB` |
| `effective_cache_size` | `6GB` | `12GB` |
| `maintenance_work_mem` | `512MB` | `1GB` |

- `maintenance_work_mem` speeds up `VACUUM` and index builds.
- `shm_size` gives parallel queries and a parallel `VACUUM` the `/dev/shm` they need. Docker's default of 64 MB is too small.
- `random_page_cost` and `effective_io_concurrency` tell PostgreSQL that the disk is NVMe. Leave them out on a network or spinning disk.

### `deploy/Caddyfile`

```
{$SITE_DOMAIN} {
	encode zstd gzip
	reverse_proxy frontend:80
	# No `log` directive on purpose: Caddy then writes no access log, which keeps invite
	# tokens and OIDC codes in query strings out of the logs (as nginx does for /api/auth/).
}
```

Caddy obtains and renews the Let's Encrypt certificate itself once DNS points at the server. It sets no request body limit, so nginx's `client_max_body_size 4g` stays the effective upload limit.

### `/srv/geogallery/.env` (on the server only, never committed)

```bash
COMPOSE_FILE=docker-compose.prod.yml    # plain `docker compose ...` then uses the prod file
COMPOSE_PROJECT_NAME=geogallery

SITE_DOMAIN=geo.example.com
PUBLIC_URL=https://geo.example.com

POSTGRES_DB=geogallery
POSTGRES_USER=geogallery
POSTGRES_PASSWORD=<openssl rand -hex 24>

S3_ENDPOINT=https://fsn1.your-objectstorage.com
S3_REGION=fsn1
S3_BUCKET=geogallery-<you>
S3_ACCESS_KEY=<hetzner access key>
S3_SECRET_KEY=<hetzner secret key>

OIDC_ISSUER_URL=https://auth.example.com/oidc
OIDC_CLIENT_ID=<Logto App ID>
OIDC_CLIENT_SECRET=<Logto App secret>

# The zone camera clocks show. Required: over https the backend refuses to start without it.
# Without it, every photo time without a usable GPS timestamp or offset tag would be read in the container's UTC.
CAMERA_TIMEZONE=Europe/Warsaw
```

Run `chmod 600 .env` and keep a copy in your password manager. Because `PUBLIC_URL` is https, the backend refuses to start with the dev OIDC secret or `minioadmin` credentials, so a forgotten value fails loudly.

---

## 9. First start

```bash
cd /srv/geogallery
docker compose up -d --build
docker compose logs -f backend      # wait for migrations, OIDC discovery and "listening"
curl -fsS https://geo.example.com/api/health
```

Create the admin account. Only do this once the Logto custom domain is final:

```bash
docker compose exec backend ./server invite --admin
```

Open the printed link and sign in. The Logto user who signs in becomes the admin and owns any existing data. Invite other people from the Admin page.

**Smoke test:**
1. Upload a flat photo and check that it appears on the map.
2. Upload a 360° photo and check that it renders. This verifies CORS.
3. Upload a short video and check that it plays.
4. Log out and check that you return to `/`.

---

## 10. Moving existing local data (optional)

Do this **instead of** the first start in §9, before the backend has run against the new database. A local database that the older `postgis/postgis:16-3.4` image created holds the tiger geocoder, which the server's image lacks: drop it before the dump, as step 1 of "Switching a database to this image" (§13) shows.

```bash
# On your laptop: dump the local database and copy it to the server
docker compose exec -T db pg_dump -U geogallery -Fc geogallery > geogallery.dump
scp geogallery.dump deploy@geo.example.com:/srv/geogallery/

# On your laptop: copy the objects from local MinIO to Hetzner (rclone config: two s3 remotes)
#   [local]   provider = Minio, endpoint = http://localhost:9000, access_key_id = minioadmin, ...
#   [hetzner] provider = Other, endpoint = https://fsn1.your-objectstorage.com, region = fsn1, ...
rclone sync local:geogallery hetzner:geogallery-<you> --progress
rclone check local:geogallery hetzner:geogallery-<you>

# On the server: start only the database, restore the dump, then start everything
docker compose up -d db
docker compose exec -T db pg_restore -U geogallery -d geogallery --no-owner < geogallery.dump
docker compose up -d --build
```

`storage_key` values are bucket-relative, so the different bucket name does not matter.

**Caveat:** if you already claimed the Owner account locally through the dev Keycloak, the dump contains a Keycloak-bound user. `rebind-issuer` cannot move it to Logto because the `sub` values differ. Use a dump taken before you claimed the account, or add a command that re-opens the Owner claim.

---

## 11. Backups

There are three layers:

1. **The provider's backups of the whole disk.** Hetzner's server backups (enabled in §4) run daily and keep 7. Hostinger [backs up](https://www.hostinger.com/support/1583232-how-to-back-up-or-restore-a-vps-at-hostinger/) weekly and keeps two; daily backups are a paid option. They copy a running PostgreSQL, so a restored copy starts as after a power cut: PostgreSQL replays its write-ahead log, which normally works. Treat them as the way back for the server's files, such as `.env`, the compose file and the certificate.
2. **Nightly `pg_dump` to Object Storage.** This is the backup to rely on for the database, and it restores on any server.
3. **Media.** See the note in §3: keep the originals elsewhere, or mirror the bucket.

`/srv/geogallery/backup.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
cd /srv/geogallery
mkdir -p backups
f="backups/geogallery-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U geogallery -Fc geogallery > "$f"
rclone copy "$f" hetzner:geogallery-<you>-backups/db/
find backups -name '*.dump' -mtime +14 -delete
```

Configure the `hetzner` remote with `rclone config` as the `deploy` user. To check how fast the server reaches the bucket, copy a 100 MB file of random bytes to the backups bucket and back with `rclone copy -P`, then delete it. Then add the job with `crontab -e`:

```
30 3 * * * /srv/geogallery/backup.sh >> /srv/geogallery/backups/backup.log 2>&1
```

**Expire old dumps after 30 days.** The privacy policy promises that deleted data leaves the backups within 30 days. The script deletes local dumps after 14 days. Hetzner keeps its server backups for 7 days, and Hostinger's two weekly backups are at most about two weeks old. A provider snapshot falls under the same promise: Hostinger keeps one and deletes it after a day, while Hetzner keeps snapshots until you delete them, so delete them within 30 days. The copies in the bucket need a lifecycle rule. Save this as `lifecycle.json`:

```json
{
  "Rules": [
    {
      "ID": "expire-db-dumps",
      "Status": "Enabled",
      "Filter": { "Prefix": "db/" },
      "Expiration": { "Days": 28 }
    }
  ]
}
```

S3 expiry counts days from the upload, rounds up to the next midnight UTC and then deletes in a background job, so 28 days keeps every dump below 30. Apply the rule from your laptop, as for CORS in §3:

```bash
aws s3api put-bucket-lifecycle-configuration --bucket geogallery-<you>-backups \
  --lifecycle-configuration file://lifecycle.json \
  --endpoint-url https://fsn1.your-objectstorage.com --region fsn1
aws s3api get-bucket-lifecycle-configuration --bucket geogallery-<you>-backups \
  --endpoint-url https://fsn1.your-objectstorage.com --region fsn1
```

Leave versioning off on this bucket: with versioning on, an expired dump only becomes a noncurrent version and stays stored. If you mirror the media bucket (§3), use `rclone sync`, which deletes files from the mirror that were deleted in GeoGallery. `rclone copy` keeps them forever.

**Test a restore once**, and again after a move to another server (§13). Load a dump into a scratch database: `docker compose exec db createdb -U geogallery restore_test`, then `pg_restore` into it.

---

## 12. Manual updates

```bash
cd /srv/geogallery
./backup.sh                          # migrations run on startup, so back up first
git pull
docker compose up -d --build
docker image prune -f
```

Take a provider snapshot as well before a risky change, such as a new PostGIS image, an Ubuntu release upgrade or a large migration.

**Once, on a server that builds the database image itself.** A `docker-compose.prod.yml` made from this guide before the image was published (#97) builds `deploy/db` from the server's own Dockerfile, with `build: ./deploy/db` and a local tag. Git now tracks that Dockerfile, so `git pull` refuses to run while the server's untracked copy is in the way. Before the next update, once the package is public (§8), move the copy aside:

```bash
cd /srv/geogallery
./backup.sh
mv deploy/db/Dockerfile ~/Dockerfile.before-ghcr
git pull
```

Then, in `docker-compose.prod.yml`, replace `db`'s `build:` and `image:` lines with the `image:` line of §8, and give its health check the `-h 127.0.0.1` and `start_period` shown there. Switch to the published image:

```bash
docker compose pull db && docker compose up -d db
docker compose exec db psql -U geogallery -d geogallery -c 'SELECT postgis_full_version()'
docker image rm geogallery-db:16-3.7-pgvector-0.8.7
```

`up -d db` recreates only the database, and the backend reconnects. Both images build the same pgvector on `postgis/postgis:16-3.7`, so the database needs none of §13's switching steps. `postgis_full_version()` must not say "need upgrade"; if it does, run `SELECT postgis_extensions_upgrade()` in `geogallery`. Then finish the update as above, with `docker compose up -d --build` and `docker image prune -f`.

**Once, after the update that brings tiles and previews (#98).** Items stored before it have none, and the grids show placeholders for them. Queue them all; the backend makes them one at a time, newest first. On a laptop's core an item took 0.8–1.4 s at about one and a half cores, so 10,000 items take a few hours, more on slower shared vCPUs. That stays under the 2.4 cores a KVM 4 sustains without spending CPU credits (§1), and the backend's other work comes first:

```bash
docker compose exec backend ./server backfill-derivatives
docker compose logs -f backend | grep derive:   # "derive: item done" per item; Ctrl-C stops only the log
```

Run it again whenever its log shows `derive: item failed` for items you expect to work (it queues the failed ones again), and after the update, check that the backend's log does not say `derive: tiles and previews are not made`.

Bulk ingest on the server:

```bash
rsync -av --progress ~/Pictures/trip/ deploy@geo.example.com:/srv/geogallery/ingest/
ssh deploy@geo.example.com 'cd /srv/geogallery && docker compose exec backend ./server scan --user <id>'
```

`docker compose exec backend ./server users` lists the user IDs.

---

## 13. Moving to another server

A move copies the database once, by dump and restore. The buckets, Logto and the domain stay where they are, so sign-in, CORS and presigned URLs need no change; only the DNS records change. Sessions and API tokens are database rows, so users stay signed in.

In the commands below, `OLD` and `NEW` are `deploy@<old-ipv4>` and `deploy@<new-ipv4>`, set in your laptop's shell.

### What moves

Everything that moves sits in `/srv/geogallery`, the `deploy` user's home and two Docker volumes. Part of it is in no repository, so list it on the old server first:

```bash
cd /srv/geogallery
git log -1 --oneline && git status --short   # the commit to move on; files git does not track
crontab -l; docker compose ps; docker volume ls
```

| What | Where on the old server | On the new one |
|---|---|---|
| Database | `geogallery_db_data` volume | Dump and restore at the cutover |
| Secrets and settings | `.env` | Copy unchanged, `chmod 600` |
| Compose file and Caddy config | `docker-compose.prod.yml`, `deploy/Caddyfile`, unless committed | Copy; size the `db` settings to the new RAM (§8). The database image comes from the registry |
| Backup job | `backup.sh`, its crontab line, `~/.config/rclone/rclone.conf` | Copy; move the cron line at the cutover |
| Deploy script | `deploy.sh` (§14), if it exists | Copy |
| TLS certificate and ACME account | `geogallery_caddy_data` volume | Copy, so the new server shows a valid certificate from its first request |
| Log retention | `/etc/systemd/journald.conf.d/10-retention.conf`, `/etc/docker/daemon.json` | Recreate (§7) |
| SSH access | `~deploy/.ssh/authorized_keys` | Your keys, and the CI key line if `deploy.sh` exists |
| Files waiting for a scan | `ingest/` | Copy only if it holds any |

Old dumps in `backups/` stay behind; they go with the old server.

### 1. Prepare the new server

Set it up as §4 and §7 describe. Clone the repository and check out the commit the old server runs: newer code waits until after the move, so no migration runs during it.

Before any personal data reaches the new server, update `frontend/public/privacy.html` §4 for a new provider. Deploy that to the old server as an ordinary update; that commit is then the one both servers run.

### 2. Copy the server's own files and the certificate

`scp -3` relays between the two servers through your laptop. The real Caddyfile waits on the new server as `Caddyfile.prod`:

```bash
ssh $NEW 'mkdir -p /srv/geogallery/backups ~/.config/rclone'
scp -3 $OLD:/srv/geogallery/{.env,docker-compose.prod.yml,backup.sh} $NEW:/srv/geogallery/
scp -3 $OLD:/srv/geogallery/deploy/Caddyfile $NEW:/srv/geogallery/deploy/Caddyfile.prod
scp -3 $OLD:.config/rclone/rclone.conf $NEW:.config/rclone/
ssh $NEW 'chmod 600 /srv/geogallery/.env ~/.config/rclone/rclone.conf'
```

Then size the `db` settings in the copied compose file to the new server's RAM (§8). Copy the certificate as well. The archive holds its private key, so delete it on both servers afterwards:

```bash
ssh $OLD 'docker run --rm -v geogallery_caddy_data:/data:ro -v /srv/geogallery/backups:/out alpine tar czf /out/caddy_data.tgz -C /data .'
scp -3 $OLD:/srv/geogallery/backups/caddy_data.tgz $NEW:/srv/geogallery/backups/
ssh $NEW 'docker volume create geogallery_caddy_data && docker run --rm -v geogallery_caddy_data:/data -v /srv/geogallery/backups:/in:ro alpine tar xzf /in/caddy_data.tgz -C /data'
ssh $OLD 'rm /srv/geogallery/backups/caddy_data.tgz'; ssh $NEW 'rm /srv/geogallery/backups/caddy_data.tgz'
```

Compose warns that it did not create that volume, then uses it. If the cutover is weeks away, copy the certificate again just before it: the new server cannot renew it while DNS points at the old one.

### 3. Rehearse on a copy of the live database

A rehearsal is optional, but it makes the cutover repeat steps that already worked, and it measures the downtime instead of guessing it.

**Block writes first.** The copy uses the real bucket: a delete there removes a real original, and an upload leaves an object that no production row knows. For the rehearsal, `deploy/Caddyfile` on the new server refuses everything but reads and sign-in:

```
{$SITE_DOMAIN} {
	@writes {
		not method GET HEAD
		not path /api/auth/*
	}
	respond @writes "Rehearsal copy: read-only" 403
	encode zstd gzip
	reverse_proxy frontend:80
}
```

**Dump, copy and restore, timing each step.** The old server keeps serving meanwhile.

```bash
# laptop
ssh $OLD 'cd /srv/geogallery && time docker compose exec -T db pg_dump -U geogallery -Fc geogallery > backups/rehearsal.dump'
time scp -3 $OLD:/srv/geogallery/backups/rehearsal.dump $NEW:/srv/geogallery/backups/

# new server, in /srv/geogallery
docker compose up -d db
docker compose exec -T db sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" -T template0 "$POSTGRES_DB"'
time docker compose exec -T -e PGOPTIONS='-c maintenance_work_mem=2GB' db \
  sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error --single-transaction' < backups/rehearsal.dump
time docker compose exec -T db sh -c 'vacuumdb -U "$POSTGRES_USER" -d "$POSTGRES_DB" --analyze-only'
```

- On the database's first start, wait until `docker compose logs db` shows `PostgreSQL init process complete` before the `dropdb`. Until then the image is still creating that database.
- An empty database made from `template0` lets the dump create its own extensions, PostGIS at the image's version among them.
- `--single-transaction` makes the restore all or nothing.
- The analyze gives the planner the statistics that a dump does not carry.

**Start and look.** Run `docker compose up -d --build`, then `docker compose logs -f backend` until the migrations report no change, OIDC discovery succeeds and the backend listens. Check both addresses from your laptop, without touching DNS. Run the second check from the old server if your laptop has no IPv6:

```bash
curl -fsS --resolve geo.example.com:443:<new-ipv4> https://geo.example.com/api/health
curl -fsS --resolve 'geo.example.com:443:[<new-ipv6>]' https://geo.example.com/api/health
```

For the browser, add `<new-ipv4> geo.example.com` to your laptop's `/etc/hosts` and open a private window. The developer tools should show the new server's address as the remote address. Then check:

- You are signed in, or can sign in: the session came with the database.
- The map, a trip's gallery, a 360° photo and a video all load.
- The Checks page runs, and Admin → Storage shows the old server's totals.
- An upload or a delete answers 403.

Remove the `/etc/hosts` line again. The four timings, plus about ten minutes, are the cutover's downtime. Until then, stop the backend and frontend on the new server: `docker compose stop backend frontend`.

### 4. A day before the cutover

- At Namecheap, lower the TTL of `geo`'s A and AAAA records to 5 minutes.
- Tell your users when the app will be away.
- On the new server, put the real Caddyfile back and restart Caddy, which otherwise keeps refusing writes: `cp deploy/Caddyfile.prod deploy/Caddyfile && docker compose restart caddy`.
- Check that `git log -1` names the same commit on both servers.

### 5. Cutover

The cutover repeats the rehearsal on a frozen database. Nothing is written anywhere between stopping the old server's backend and switching DNS, so the database and the bucket stay in step.

1. **Freeze the old server.** Save and stop its nightly backup, then stop the app. Caddy then answers 502:

   ```bash
   cd /srv/geogallery
   crontab -l > backups/crontab.saved && crontab -r
   docker compose stop backend frontend
   ```

2. **Take the final dump** on the old server: `docker compose exec -T db pg_dump -U geogallery -Fc geogallery > backups/final.dump`, then `sha256sum backups/final.dump`.
3. **Restore it on the new server** as in the rehearsal, with `final.dump` and with the backend and frontend stopped there. `sha256sum` must print the same hash on both servers.
4. **Compare counts.** Save this as `counts.sql` on both servers and run `docker compose exec -T db psql -U geogallery -d geogallery < counts.sql`. Every line must match:

   ```sql
   SELECT 'media' AS t, count(*) AS n, coalesce(sum(size_bytes), 0) AS bytes FROM media
   UNION ALL SELECT 'gps_tracks', count(*), 0 FROM gps_tracks
   UNION ALL SELECT 'users', count(*), 0 FROM users
   UNION ALL SELECT 'albums', count(*), 0 FROM albums
   UNION ALL SELECT 'challenges', count(*), 0 FROM challenges
   UNION ALL SELECT 'migration', max(version), 0 FROM schema_migrations;
   ```

5. **Start the new server** with `docker compose up -d`, and check `/api/health` over both addresses with `curl --resolve`, as in the rehearsal.
6. **Switch DNS.** At Namecheap, point `geo`'s A record at the new IPv4 and its AAAA record at the new IPv6. If the new server has no IPv6, delete the AAAA record instead.
7. **Forward stragglers (optional).** Some resolvers ignore the TTL and keep sending browsers to the old server for a while. Its Caddy can pass them on. Put this in its `deploy/Caddyfile`, run `docker compose restart caddy`, and leave it for a day:

   ```
   {$SITE_DOMAIN} {
   	reverse_proxy https://<new-ipv4> {
   		transport http {
   			tls_server_name {$SITE_DOMAIN}
   		}
   	}
   }
   ```

8. **Smoke test through real DNS**, once `dig +short geo.example.com A @1.1.1.1` and `dig +short geo.example.com AAAA @1.1.1.1` print the new addresses:
   - You are signed in, or can sign in.
   - `curl -6 -fsS https://geo.example.com/api/health` answers, from a network with IPv6 or from the old server.
   - Admin → Storage shows the totals from before the freeze.
   - A flat photo, a 360° photo and a video load.
   - A small test photo uploads, shows on the map and deletes.
   - The Checks page runs, and `docker compose logs --since 15m backend` shows no errors.
9. **Back up from the new server.** Run `./backup.sh` once and find its dump in the backups bucket. Then add the line from the old server's `crontab.saved` with `crontab -e`.
10. **CI.** If the deploy workflow (§14) is set up, replace the `DEPLOY_KNOWN_HOSTS` variable with `ssh-keyscan geo.example.com` of the new server, whose host key is new.
11. **Decide go or no-go within the hour**, before people start writing.

### Rollback

Until the DNS change, rolling back is one command on the old server. After it, every write on the new server would have to be carried back, which is why go or no-go comes within the hour.

- **Before the DNS change:** on the old server, run `docker compose start backend frontend && crontab backups/crontab.saved`. Nothing is lost, and the new server's copy is discarded.
- **After the DNS change, before anyone writes:** point the A and AAAA records back at the old server, restore its Caddyfile if it forwards, and start it as above.
- **After people wrote on the new server:** stop its backend, dump its database and restore that on the old server the same way. New uploads are in the bucket either way. Deletes made on the new server have removed their objects for good.

### Retiring the old server

Keep the old server for 14 days without trouble and one restore test of a dump the new server made (§11). Then:

- Delete it at its provider, with its backups, snapshots, firewall and any IP address left over.
- Keep both buckets and the S3 credentials: the new server uses them.
- Remove its host key from your laptop's `~/.ssh/known_hosts`.
- Update `frontend/public/privacy.html` §4 if the old provider no longer processes anything.
- Optionally rotate the S3 credentials: generate a new pair, update `.env` and the rclone configuration on the new server, run `docker compose up -d`, then delete the old pair.

### Switching a database to this image

Development, CI and the hosted instance run the database image of §8. A database that the older `postgis/postgis:16-3.4` image created, such as a development database or a server set up from an earlier version of this guide, needs the steps below once. It stays on PostgreSQL 16, so there is no `pg_upgrade`. But glibc moves from 2.31 to 2.41, which can change how text sorts, and PostGIS moves from 3.4 to 3.7.

There are two ways:
- **Dump and restore** into an empty database on the new image, as in "3. Rehearse" above. A move does this anyway. The restore creates PostGIS at the image's version and builds every index anew under the new glibc. Only step 1 below is needed first.
- **In place:** the new image starts on the existing volume, and steps 2 and 3 rebuild what depends on the old versions.

The in-place steps were rehearsed on a copy of a development database with one real library (4.4 GB). They took about a minute, almost all of it the index rebuild. Before the rebuild, `amcheck` found GeoGallery's indexes still in order under the new glibc, but one of the tiger geocoder's was not. Afterwards every B-tree index passed, the backend's tests passed against the server, and a dump restored into the new image with `--exit-on-error`.

The commands are a server's, run in `/srv/geogallery`. On a development machine, run them in the repository, back up with the `pg_dump` of §10 instead of `./backup.sh`, and stop and start the natively run backend instead of the `backend` service. `docker-compose.yml` already names the new image.

**1. Drop the unused tiger geocoder.** The `16-3.4` image's init script created `postgis_tiger_geocoder` in the database and in `template_postgis`, a template database the image makes for itself. `16-3.7` no longer ships it. GeoGallery does not use it, but a dump that names it fails to restore into the new image with `--exit-on-error`. No `CASCADE` is needed, and the drop works before and after the switch:

```bash
./backup.sh
for d in geogallery template_postgis; do
  docker compose exec -T db psql -U geogallery -d "$d" -v ON_ERROR_STOP=1 \
    -c 'DROP EXTENSION postgis_tiger_geocoder' -c 'DROP SCHEMA tiger_data, tiger'
done
```

The dumps then restore into either image.

**2. Switch the image.** Set `db`'s image in the compose file to the tag of §8, and stop the backend while step 3 rebuilds the indexes, which locks their tables:

```bash
docker compose stop backend
docker compose pull db && docker compose up -d db
```

Until step 3 is done, every connection logs a warning that the database "has a collation version mismatch", and `CREATE DATABASE` refuses to copy `template1`, as the backend's integration tests and `scripts/e2e-reset-db.sh` do.

**3. Rebuild, in every database that takes connections.** Update PostGIS and its topology extension where they are installed, rebuild every index under the new glibc, then record the new collation version:

```bash
q() { docker compose exec -T db psql -U geogallery -v ON_ERROR_STOP=1 -qAt "$@"; }
for d in $(q -d postgres -c 'SELECT datname FROM pg_database WHERE datallowconn'); do
  if [ "$(q -d "$d" -c "SELECT count(*) FROM pg_extension WHERE extname = 'postgis'")" = 1 ]; then
    q -d "$d" -c 'SELECT postgis_extensions_upgrade()'
  fi
  q -d "$d" -c "REINDEX DATABASE $d" -c "ALTER DATABASE $d REFRESH COLLATION VERSION"
done
docker compose start backend
```

The topology update prints `INFO` lines and twice a warning that the attribute versions of `validatetopology_returntype` are non-monotonic; both are expected.

**4. Check.** In `geogallery`, `SELECT postgis_full_version()` no longer says "need upgrade". A connection logs no warning, and `CREATE DATABASE switch_check` followed by `DROP DATABASE switch_check` works.

A rollback from a `16-3.7` server to one still on `16-3.4` restores a dump into an older PostGIS. That is a downgrade, so rehearse it if you want that path.

---

## 14. CI and deployments (GitHub Actions)

The plan is in three stages, each more automated than the last:

| Stage | What runs | Trigger |
|---|---|---|
| A (built) | Tests, lint, build and E2E | every push to `main` and every PR (automatic) |
| B | Deploy: SSH to the server, which pulls, builds and restarts | pushing a `v*` tag, or the manual **Run workflow** button |
| C (built for the database image) | Build images in CI, push to the GitHub container registry (`ghcr.io`), the server only pulls | when on-server builds become too slow |

**GitHub-hosted runners:**
- For a public repository, the standard Linux runner (`ubuntu-latest`: 4 CPUs, 16 GB RAM) is free, without a minutes limit. A job may run up to 6 hours.
- The runners have a Docker daemon, so service containers and image builds work without workarounds.
- Actions is on by default. Workflows live in `.github/workflows/`.
- A pull request from a fork runs `ci` without access to secrets, so it can never deploy.

### A. `.github/workflows/ci.yml`

Built. It runs the `Backend`, `Frontend` and `E2E` jobs on every pull request and every push to `main`; AGENTS.md (Testing → CI) describes them.

### B. On-demand deployment over SSH

The CI key may run exactly one command on the server: a deploy script that accepts only `main` or a version tag. Nothing else is possible with that key.

**1. Create a dedicated key** on your laptop:

```bash
ssh-keygen -t ed25519 -N "" -C ci-deploy -f ci-deploy
```

**2. On the server, `/srv/geogallery/deploy.sh`** (`chmod 750`):

```bash
#!/usr/bin/env bash
set -euo pipefail
ref="${SSH_ORIGINAL_COMMAND:-main}"
[[ "$ref" =~ ^(main|v[0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "refused ref: $ref" >&2; exit 2; }

cd /srv/geogallery
exec 9>/tmp/geogallery-deploy.lock
flock -n 9 || { echo "another deploy is running" >&2; exit 3; }

log=/srv/geogallery/backups/deploy.log
{
  echo "=== $(date -u +%FT%TZ) deploying $ref"
  ./backup.sh
  git fetch --tags --prune origin
  if [[ "$ref" == main ]]; then git checkout -q main && git reset -q --hard origin/main
  else git checkout -q --detach "refs/tags/$ref"; fi
  docker compose up -d --build --remove-orphans
  docker image prune -f
} >>"$log" 2>&1

curl -fsS --retry 20 --retry-delay 3 --retry-all-errors "https://$(grep ^SITE_DOMAIN= .env | cut -d= -f2)/api/health"
echo " deployed $ref ($(git rev-parse --short HEAD))"
```

The script writes all build output to a log file, not to the SSH session. If the CI job is cancelled and the connection drops, the deploy therefore still finishes instead of dying halfway.

**3. Pin the key to the script** by adding one line to `/home/deploy/.ssh/authorized_keys`:

```
command="/srv/geogallery/deploy.sh",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 AAAA... ci-deploy
```

**4. On GitHub**, create an environment under **Settings → Environments → New environment** named `production`. Optionally restrict it to the `main` branch and `v*` tags under **Deployment branches and tags**. Add to it:
- Secret `DEPLOY_SSH_KEY`: the contents of the private key file `ci-deploy`.
- Variable `DEPLOY_HOST`: `geo.example.com`.
- Variable `DEPLOY_KNOWN_HOSTS`: the output of `ssh-keyscan geo.example.com`. Compare its fingerprints with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server. After a move to another server, scan it again (§13).

Only jobs that name the `production` environment can read these values; `ci` cannot.

**5. Add `.github/workflows/deploy.yml`:**

```yaml
name: deploy
on:
  push:
    tags: ['v*']
  workflow_dispatch:

permissions:
  contents: read

concurrency: deploy

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - name: Deploy over SSH
        env:
          KEY: ${{ secrets.DEPLOY_SSH_KEY }}
          KNOWN_HOSTS: ${{ vars.DEPLOY_KNOWN_HOSTS }}
          HOST: ${{ vars.DEPLOY_HOST }}
          REF: ${{ github.ref_type == 'tag' && github.ref_name || 'main' }}
        run: |
          install -m 700 -d ~/.ssh
          printf '%s\n' "$KEY" > ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519
          printf '%s\n' "$KNOWN_HOSTS" > ~/.ssh/known_hosts
          ssh -o BatchMode=yes deploy@"$HOST" "$REF"
```

**Releasing:** run `git tag v0.1.0 && git push origin v0.1.0`. Alternatively, use **Actions → deploy → Run workflow**, which deploys `main`. For fully automatic deploys later, add `branches: [main]` under `push`, and make the job wait for `ci` (`needs:` only works within one workflow, so merge the two files).

**Rollback:** run the workflow again for the previous tag, or run `ssh deploy@geo.example.com v0.0.9` from your laptop with the CI key. Migrations do not run backwards on their own. If a release with a new migration breaks, restore the dump that `deploy.sh` took just before it.

**No self-hosted runner.** The hosted runners are enough for this project. A self-hosted runner on a public repository is unsafe: a pull request from a fork can run its own code on it. If one is ever needed, keep it off the production server and restrict it to `push` events.

### C. Building images in CI (later)

The database image already works this way (§8): `.github/workflows/db-image.yml` builds it and pushes it with plain `docker` commands and the job's `GITHUB_TOKEN`, and its package is public (§8), so CI, development machines and servers pull it without a login.

When on-server `--build` of the backend and frontend takes too long or uses too much CPU:
1. Add a job that logs in with `docker/login-action` (registry `ghcr.io`, user `${{ github.actor }}`, password `${{ secrets.GITHUB_TOKEN }}`) and builds and pushes `backend` and `frontend` with `docker/build-push-action`. The job needs `permissions: packages: write`.
2. Tag the images `ghcr.io/bvigh/geogallery-backend:<tag>` and `ghcr.io/bvigh/geogallery-frontend:<tag>`.
3. A new package on `ghcr.io` is private. Make both public under the package's **Package settings**, or run `docker login ghcr.io` on the server with a token that has only `read:packages`.
4. In `docker-compose.prod.yml`, give each service an `image: ghcr.io/bvigh/geogallery-<svc>:${TAG}`.
5. In `deploy.sh`, replace `up --build` with `TAG=$ref docker compose pull && docker compose up -d`.

The server then only pulls images, so deploys take seconds and rollbacks only change the tag.

---

## 15. Known gaps to fix in the repo

These are not blockers for a first deployment, but they are worth fixing:

1. **`docker-compose.yml` is development-only.** It hard-codes `S3_ENDPOINT` and depends on MinIO. `docker-compose.prod.yml` (§8) works around both. Commit it, together with `deploy/Caddyfile`, so that the next move starts from git; `deploy/db/Dockerfile` is in git since #97. The hosted instance's copies still exist only on its server. Once git tracks one of these paths, `git pull` on the server refuses to overwrite the untracked copy there, so move that copy aside first.
2. **nginx timeouts for large uploads.**
   - By default nginx buffers the whole request body to disk before it proxies.
   - It waits only 60 s (`proxy_read_timeout`) for the backend's response.
   - The upload handler probes and possibly transcodes the file before it answers.

   If big video uploads end in **504** although the media appears later, add these lines to the `/api` location in `frontend/nginx.conf`: `proxy_read_timeout 900s; proxy_send_timeout 900s; proxy_request_buffering off;`.
3. **Real client IPs in logs.** nginx sends `X-Real-IP $remote_addr`, which is now Caddy's container IP. Use `proxy_set_header X-Real-IP $http_x_real_ip;` and have Caddy set the header with `header_up X-Real-IP {remote_host}`. The other option is to accept Caddy's IP.
4. **S3 compatibility switches.**
   - `UsePathStyle` is hard-coded to `true`.
   - aws-sdk-go-v2 (s3 v1.103) sends CRC32 checksums with every upload by default.
   - If Hetzner rejects uploads with checksum or `XAmzContentSHA256Mismatch` errors, set `RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired` and `ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired`.
   - If it rejects path-style URLs, make `UsePathStyle` configurable, for example through `S3_PATH_STYLE`, with a default of `true` for MinIO.
5. **No backend healthcheck in compose.** Add one for `/api/health` so that `depends_on` and `docker compose ps` reflect the real state.
