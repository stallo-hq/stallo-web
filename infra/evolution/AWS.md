# Run the WhatsApp gateway on AWS (EC2 + Neon)

Evolution runs on a small AWS server with 2 GB of memory and keeps its data in the same **Neon** database as before. Caddy gives it HTTPS at `wa.mystallo.com`, a subdomain of Stallo's domain.

Why: on Render's free plan (512 MB) the server crashed each time a phone was linked, because WhatsApp sends every contact at once and the server ran out of room. 2 GB plus swap is plenty.

Time: about 45 minutes. Cost: about 17.50 USD a month (server, disk, IP address), paid from the AWS credits. The free plan's credits last until **24 April 2027**; move or upgrade before then (see the end).

## 0. AWS: set a budget alert

Billing and Cost Management → **Budgets** → Create budget → "Monthly cost budget", amount `20`, your email. You get an email if spending runs ahead of plan.

## 1. AWS: create the server

1. Top right, pick the region **US East (Ohio) us-east-2**. The Neon database is there, so the two stay close.
2. **EC2 → Instances → Launch instances**:
   - Name: `stallo-whatsapp`
   - Image: **Ubuntu Server 24.04 LTS**, architecture **64-bit (Arm)**
   - Instance type: **t4g.small** (2 vCPU, 2 GiB)
   - Key pair: **Create new key pair** → name `stallo-whatsapp`, type ED25519, format `.pem` → it downloads. Keep it safe; you can't download it again.
   - Network settings: tick **Allow SSH traffic from** → **My IP**, **Allow HTTPS traffic from the internet**, **Allow HTTP traffic from the internet** (Caddy needs port 80 to get its certificate).
   - Storage: **20 GiB gp3**.
3. **Launch instance**.

## 2. AWS: give it a fixed IP address

Without this the address changes when the server restarts.

1. EC2 → **Elastic IPs** → **Allocate Elastic IP address** → Allocate.
2. Select it → Actions → **Associate Elastic IP address** → Instance `stallo-whatsapp` → Associate.
3. Copy the Elastic IP (for example `3.14.15.92`).

## 3. Vercel: point the subdomain at it

1. Vercel → your team's **Domains** page (the top-level one, not the project's Settings → Domains) → `mystallo.com` → **DNS Records** → Add:
   - Name: `wa`
   - Type: `A`
   - Value: the Elastic IP
   - TTL: default
2. Check it on your laptop (PowerShell). After a minute or two it should show the Elastic IP:

```
nslookup wa.mystallo.com
```

## 4. Get the database string

The new server uses the **same Neon database** as the Render server, so nothing is lost.

Render → the WhatsApp service → **Environment** → copy the value of `DATABASE_CONNECTION_URI`. Keep it to paste in step 5; don't put it in chat or in a file.

The setup script needs Neon's **direct** string (host without `-pooler`). If it refuses the one from Render, get the direct one in Neon → **Connect** → turn off "Connection pooling".

## 5. Switch over (about 10 minutes without WhatsApp)

Do this at a quiet time. Two servers must never use the same database at once: they would fight over the same WhatsApp sessions. So Render stops first.

1. **Render** → the WhatsApp service → **Settings** → **Suspend Web Service**.
2. On your laptop, connect to the new server (use your `.pem` path and the Elastic IP):

   ```
   ssh -i C:\path\to\stallo-whatsapp.pem ubuntu@<elastic-ip>
   ```

   If it says the key file is too open, run this once and try again:

   ```
   icacls C:\path\to\stallo-whatsapp.pem /inheritance:r /grant:r "$($env:USERNAME):R"
   ```

3. On the server:

   ```
   git clone --depth 1 https://github.com/stallo-hq/stallo-web.git
   cd stallo-web/infra/evolution
   EVOLUTION_DOMAIN=wa.mystallo.com bash setup-server.sh
   ```

   It installs Docker, adds swap, asks for the database string (hidden while you paste), makes a new API key, and starts Evolution and Caddy.

4. Check it answers (from the server or your laptop). It should return a short JSON welcome with `"version":"2.3.8"`. If you get a certificate error, wait a minute and try again.

   ```
   curl -s https://wa.mystallo.com
   ```

5. Show the new API key (on the server) and copy it:

   ```
   grep '^AUTHENTICATION_API_KEY=' ~/stallo-web/infra/evolution/.env
   ```

6. On your laptop, in `frontend/`, point production at the new server and re-register the webhooks. Keep `EVOLUTION_WEBHOOK_SECRET` as it is.

   ```
   npx convex env set EVOLUTION_API_URL https://wa.mystallo.com --prod
   npx convex env set EVOLUTION_API_KEY <the key from step 5> --prod
   npx convex run --prod whatsappConnect:refreshWebhooks
   ```

7. Dashboard → **Settings → WhatsApp**. Linked numbers should stay linked. If one shows as not linked, show the QR code and scan again. Then send a test message from another phone.

**If it doesn't work:** resume the Render service, and set `EVOLUTION_API_URL` and `EVOLUTION_API_KEY` in Convex back to the Render values (the key is in Render's Environment tab). Nothing else changes.

After a few good days, delete the Render service.

## Everyday commands (on the server)

```
cd ~/stallo-web/infra/evolution
sudo docker compose -f docker-compose.neon.yml ps                  # is it running
sudo docker compose -f docker-compose.neon.yml logs -f evolution   # watch the logs (Ctrl+C to stop)
sudo docker compose -f docker-compose.neon.yml restart             # restart
free -h                                                            # memory use
```

It starts again by itself after the server reboots.

**Updating Evolution:** change the image tag in `docker-compose.neon.yml` (in git, after testing), then on the server `git pull` and `sudo docker compose -f docker-compose.neon.yml up -d`.

## Before 24 April 2027

The AWS free plan ends then, or earlier if the credits run out. When it ends, AWS pauses the account and later deletes the server. A few weeks before, either upgrade the AWS account to a paid plan (the server keeps running, about 17.50 USD a month), or set up a new server and repeat step 5 with its address.

Keep the `.pem` file and the server's `.env` private. Anyone with the API key can send messages from linked numbers.
