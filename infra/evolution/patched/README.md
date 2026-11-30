# Patched Evolution: test it before it goes live

This image is Evolution 2.3.8 with one line of Baileys changed (see `Dockerfile`). It fixes replies that iPhones show as "Waiting for this message" in chats that WhatsApp moved to hidden `@lid` ids.

Test it on a **separate** Render service with its **own** database and a **spare** WhatsApp number. The live server, its database and the sellers' links stay exactly as they are.

Time: about 30 minutes. You need a spare phone number with WhatsApp on a phone you can hold, and the iPhone that showed the problem.

## 1. Neon: a separate database

Two Evolution servers must never share a database: they would fight over the same WhatsApp sessions.

1. Neon → your project → **Databases** → **New database** → name `evolution_test`.
2. **Connect** → pick the `evolution_test` database, turn **off** "Connection pooling" → copy the string. Add `&schema=public` at the end if it isn't there.
3. Keep it to paste in step 2. Don't put it in chat or in a file.

## 2. Render: the test service

1. Render → **New** → **Web Service** → connect the `stallo-hq/stallo-web` repository.
2. Settings:
   - Name: `stallo-whatsapp-test`
   - Branch: `main` (or the PR branch, before it's merged)
   - Root directory: `infra/evolution/patched`
   - Runtime / language: **Docker**
   - Instance type: the same as the live WhatsApp service. The free plan (512 MB) crashes while a phone links.
3. **Environment variables**: open the live WhatsApp service → Environment, and copy every variable across, **except** these three, which must be new:
   - `DATABASE_CONNECTION_URI`: the `evolution_test` string from step 1.
   - `AUTHENTICATION_API_KEY`: a new random value (in PowerShell, the command below).
   - `SERVER_URL`: `https://stallo-whatsapp-test.onrender.com` (the address Render shows for the new service).
4. **Create Web Service**. In the deploy log, look for the line `patch-baileys: patched …messages-send.js`. If the build stops with a `patch-baileys:` error instead, stop and send me the error.
5. When it's live, open `https://stallo-whatsapp-test.onrender.com`. It should answer with a short JSON welcome that says version `2.3.8`.

A new random value in PowerShell:

```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | % { $_.ToString("x2") })
```

## 3. Link the spare number

1. Open `https://stallo-whatsapp-test.onrender.com/manager` and log in with the test server's `AUTHENTICATION_API_KEY`.
2. **Instance +** → name `test-lid`, channel Baileys → **Save**, then **Get QR code**.
3. On the spare phone: WhatsApp → **Linked devices** → **Link a device** → scan.

Stallo is not connected to this server, so no customer sees anything from it.

## 4. The test

1. From the iPhone, send the spare number a message ("Hi").
2. Tell Claude. With your OK, Claude sends five short messages from the test server to the iPhone, a few seconds apart, the way Stallo replies.
3. On the iPhone: do all five open normally, or does any show "Waiting for this message"?

If all five open, the fix works and the live server can switch to this image (a short, separate step; sellers keep their links because the database stays the same). If any are stuck, the fix isn't enough and we look again.

## 5. Afterwards

Delete the test service on Render and the `evolution_test` database on Neon, and unlink the spare number (WhatsApp → Linked devices).
