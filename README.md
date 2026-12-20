# HP Touch (GitHub + Cloudflare version)

Admin login: admin@hptouch.com / Admin@12345  (change it in the app: menu > Change password)
To use your own admin email/password, edit ADMIN_EMAIL and ADMIN_PASSWORD in wrangler.jsonc before deploying.

## Deploy
1. GitHub: New repository (name: hp-touch, Public) > "uploading an existing file" > drag ALL items inside this folder
   (worker.js, wrangler.jsonc, package.json, README.md, .gitignore, public) > Commit changes.
2. Cloudflare dashboard > Workers & Pages > Create application > Import a repository > choose hp-touch.
   Build command: leave empty. Deploy command: npx wrangler deploy. Save and Deploy.
3. Open the https://hp-touch.<name>.workers.dev link.

## APK (PWABuilder)
pwabuilder.com > paste your link > Start > Package for stores > Android > Generate > download > install the .apk.
