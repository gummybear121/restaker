# Deploying to Vercel

Two Vercel projects: the website (`restaker`, https://restaker.vercel.app) and the API (`restaker-api`,
https://restaker-api.vercel.app). The website's `/api/*` rewrite proxies to the API, so browsers only
ever talk to the website's origin. The API is a separate project because the website must not load
`@restaker/hedera` (SDK 2.90.1; build plan Section 3.7).

## API (`restaker-api`)

The API is bundled into one ESM file and deployed as a single serverless function:

```sh
apps/api/scripts/bundle-vercel.sh                     # writes apps/api/.vercel-deploy/
cd apps/api/.vercel-deploy && vercel deploy --prod     # linked to restaker-api
```

Production environment: `RESTAKER_NETWORK=testnet`, `API_SESSION_SECRET` (random, 32+ bytes),
`API_AUTH_DOMAIN=restaker.vercel.app` (the domain in the sign-in text), `API_TRUST_PROXY=true`,
`LOG_LEVEL=warn`. `DATABASE_URL` is not set, so proposals, the dashboard data and
`/v1/mainnet/segments` are off there.

Sign-in challenges live in the function instance's memory (`MemoryChallengeStore`). That holds while
one warm instance serves the traffic; a durable challenge store is needed before real load.

## Website (`restaker`)

Built locally and uploaded prebuilt (the project's settings: root directory `apps/web`, framework
Next.js, Node 24.x):

```sh
vercel pull --yes --environment production             # from the repo root, linked to restaker
vercel build --prod && vercel deploy --prebuilt --prod
```

Production environment: `NEXT_PUBLIC_REOWN_PROJECT_ID`, `NEXT_PUBLIC_RESTAKER_NETWORK=testnet`,
`RESTAKER_API_ORIGIN=https://restaker-api.vercel.app` (read at build time by the rewrite and at run
time by server-side calls). `NEXT_PUBLIC_*` values are baked in at build time: rebuild after changing
them.

The Reown project behind `NEXT_PUBLIC_REOWN_PROJECT_ID` must list the website's origin under its
allowed domains, or WalletConnect never starts a pairing.
