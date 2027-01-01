# Ipê City member app

This repository runs Ipê Platform, including membership, Village applications, payments and passport issuance. Keep existing `ipecity-pulse` identifiers where logs or integrations depend on them.

## Local checks and releases

- `npm run dev` starts Express and the client. Run `npm run check` and `npm test` before review. The [CI workflow](.github/workflows/ci.yml) checks both. Use `npm run build` for the Vite client or `npm run build:vercel` for the client and bundled API.
- Work on a branch from `main` and open a PR. Get approval and passing checks before merging. Production deploys from `main` to Vercel. The previous Coolify app also deployed from `main`, so confirm it is off before treating Vercel as the only deployment. Verify the deployment settings before an authorized rollback.
- Use synthetic data and isolated services. Confirm the database target before applying schema changes. Keep production writes, emails, charges and blockchain actions out of routine tests. Never include secrets, wallet material or member records in output.

## Application boundaries

- The public website forwards Village requests here. Follow [Village routes](server/routes/village.routes.ts) into [VillageApplicationService](server/services/VillageApplicationService.ts) for application status, approval, pricing and Stripe callbacks. Verify totals against the approved offer. Preserve the raw request body for signature checks.
- For authentication, follow `useAuth()` and `/api/v2/auth/me`. Use the authenticated request helpers in `client/src/lib/api.ts` for bearer tokens. `apiRequest` in `queryClient.ts` sends cookies only. Check authorization on the server. Preserve the external wallet preference in both client and server flows.
- Trace database reads and writes through `server/storage.ts` and `shared/schema.ts`. Check the specific service before changing membership transitions. [MemberAdminService](server/services/MemberAdminService.ts) creates the ENS subdomain before activating the member. Keep the failure path covered.
- [ENS issuance](server/lib/ensSubdomainService.ts) uses NameWrapper on Ethereum mainnet. Keep the owner and sponsor roles distinct. Preserve separate wallets for ENS sponsorship, Farcaster signers and EAS attestations. Verify current roles through approved operational records.
- If an approval fails with `gas required exceeds allowance`, check the sponsor wallet's ETH balance on mainnet first. The message looks like a contract revert but usually means the sponsor cannot cover gas. Each passport sends three transactions from the `ENS_ADMIN_MNEMONIC` wallet.
- For member-facing changes, follow the [design system and UI examples](context/DESIGN.md).

## Vercel and local server differences

- `server/app.ts` supplies the shared Express app. `server/index.ts` runs the long-lived server. Vercel serves static client files and a single function through `api/index.ts`. Export the Express app directly so webhook payloads reach the signature verifier intact.
- `npm run build:api` bundles `server/vercel.ts` into `dist/server` to resolve shared aliases. Keep external package imports traceable by literal name. Run the bundle tests after entry point or dependency changes.
- Await work before responding. Treat disk as read-only and memory as per-instance. Jobs in `server/jobs/` start only from `server/index.ts`, so they do not run on Vercel. Expired passports stay active there until an admin calls `POST /api/v2/admin/revoke-passport`.
- Update the content security policy in `vercel.json` and `server/middleware/validation.ts` together. Keep their parity test passing.
