# Velaj CMS (Pages CMS 3)

Self-hosted [Pages CMS](https://pagescms.org) 3.0.1 for cms.velaj.net, created with `create-pagescms` (Node target).
Pages CMS is an npm dependency, not forked code: upgrade by bumping `pagescms` in `package.json`.

What is ours:

- `plugins/color-picker/`: the `type: color-picker` field from the 2.x fork (used by bezhe and ujeza).
- `patches/pagescms+3.0.1.patch`: lets direct-upload storage (R2) accept files above 20 MB. Submitted upstream as
  [hunvreus/pagescms#484](https://github.com/hunvreus/pagescms/pull/484); delete the patch once a release includes it.
  `npm install` applies it (postinstall); after bumping `pagescms`, check it still applies or remove it.
- `plugins/r2-media/`: media storage in Cloudflare R2, served from cdn.velaj.net (see below).
- `Dockerfile`, `docker-compose.yml`, `.github/workflows/docker-compose.yml`: image on GHCR, deployed to the server over SSH.

## Media on cdn.velaj.net (R2)

A site's media can live in the `velaj-cdn` R2 bucket instead of its repository: no 20 MB limit (up to 2 GB per file,
uploaded straight from the browser), no repository bloat, and Cloudflare resizes images on request.
In the site's `.pages.yml`:

```yaml
media:
  input: src/media                      # a name for the folder in the CMS; nothing is stored there
  output: https://cdn.velaj.net/bezhe   # what content stores; the path is the bucket prefix
  storage: r2
```

The repository must be listed with its prefix under `repositories` in `pagescms.config.ts`, so that one site's
collaborators cannot write into another site's files. The server needs `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` (an R2 API token with Object Read & Write on `velaj-cdn` only).

Uploaded images are made web-ready before they are stored (`plugins/r2-media/optimize.ts`, sharp): at most
6000 px on the long side, rotation applied, sRGB, metadata and GPS removed, same format and name at high quality.
Only that version is kept: editors keep their originals. A file that needs no resizing and would not get
smaller is kept as uploaded, with its metadata removed losslessly (a JPEG keeps only its rotation flag).
Formats sharp cannot read here (HEIC, animated GIF, SVG) are stored as uploaded, and refused above 100 MP,
which Cloudflare cannot resize. Processing runs one image at a time; the container has a 2 GB memory limit.
`plugins/r2-media/optimize-existing.ts <prefix> [--dry-run]` applies the same to files already in the bucket.

Images resize through `https://cdn.velaj.net/cdn-cgi/image/width=800,format=auto/bezhe/photo.jpg`
(bezhe's `src/lib/cdn.ts` shows a helper). HTML, scripts and executables are refused; SVGs are served with a
CSP that blocks scripts (a Cloudflare response header rule).

Moving a site: copy its media with `npx tsx plugins/r2-media/upload-folder.ts <folder> <prefix>`, rewrite paths in
its content to the CDN URL, switch its `.pages.yml`, and update templates that imported images from the folder.
`npx tsx plugins/r2-media/conformance.ts` checks the plugin against the bucket with Pages CMS's storage test kit.

## Local development

```bash
npm install
npm run setup:github-app   # once: dev GitHub App, writes .env.local
npm run migrate -- --local
npm run dev                # http://localhost:3000
```

Set `ADMIN_EMAILS` in `.env.local` to your sign-in email to see the Admin pages.

## Deployment

Pushing `main` builds `ghcr.io/degun/pages-cms:latest` and redeploys the `cms` service on the server.
Pushing `v3` only builds `ghcr.io/degun/pages-cms:v3`.

The image holds no secrets. On the server they live in `/var/www/cms/.env` (see `.env.example` and
<https://pagescms.org/docs/self-hosting/environment-variables/>). Required:
`BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `CRYPTO_KEY`, `GITHUB_APP_*`, plus `ADMIN_EMAILS` and `RESEND_*` for admin
and email sign-in. `DATABASE_URL` is set by the image (`file:/data/pagescms.db` on the `cms-data` volume).
Back up that volume.

The reverse proxy must overwrite `X-Forwarded-For` with the client IP (sign-in rate limits depend on it).

## Moving from 2.x

1. **Trial next to 2.x.** Register a separate GitHub App for the trial (`npm run setup:github-app -- --base-url cms3.velaj.net`),
   because a GitHub App has a single webhook URL. Put its credentials in `/var/www/cms/.env.v3` with
   `BETTER_AUTH_URL=https://cms3.velaj.net`, copy this `docker-compose.yml` to the server as
   `docker-compose.v3.yml`, then:
   `CMS_TAG=v3 CMS_PORT=1989 CMS_CONTAINER=cms3 CMS_ENV_FILE=.env.v3 docker compose -f docker-compose.v3.yml -p cms3 up -d cms`
   and proxy cms3.velaj.net to port 1989.
2. **Fix site configs** (in each site repo):
   - paragraf: change the `font` field to `type: file` with `options: { categories: [font] }` (keep `list: true`).
   - bezhe, ujeza, aa.arkitektur, bazament, glenelectrical, pavilion, vila31: remove `multiple: true` under `media`
     (3.0 ignores it).
3. **Collaborators.** With a backup of the 2.x PostgreSQL database:
   `COLLABORATORS_SOURCE_URL=postgres://... DATABASE_URL=file:... npm run migrate:2x` (needs `psql`).
4. **Cut over.** Freeze 2.x, do the final collaborator import, merge `v3` into `main`, put the production
   secrets in `/var/www/cms/.env`, and point the production GitHub App at the 3.x paths:
   callback `/api/auth/callback/github`, setup URL `/`, webhook `/api/webhook/github`. Everyone signs in again.

Full guide: <https://pagescms.org/docs/self-hosting/upgrading/>
