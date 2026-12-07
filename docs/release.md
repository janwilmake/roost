# Release

- `scripts/package.sh` builds `build/dist/Roost.dmg`, with Node inside the app. With `SIGN_IDENTITY` (a Developer ID Application identity) and `NOTARY_PROFILE` (from `xcrun notarytool store-credentials`), it signs and notarizes the DMG too.
- Upload the DMG as `Roost.dmg` to a GitHub release. The site's `/download` sends people to the latest one.
- The website is in `site/`: a Cloudflare Worker with the landing page, the circles API and Roost Team billing (`site/src/billing.js`). Run `npm test` there. Deploy with `npx wrangler d1 migrations apply roost-cloud --remote` and `npx wrangler deploy`. Billing needs two secrets, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (a Stripe webhook to `/api/cloud/stripe` for `checkout.session.completed` and `customer.subscription.*`), and the var `BILLING=on`.
