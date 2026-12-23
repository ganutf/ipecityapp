// Vercel compiles files in api/ one by one: it does not support tsconfig path
// aliases (@shared/*) or extensionless ESM imports, and server/ uses both.
// `npm run build:vercel` bundles server/vercel.ts first; this only re-exports it.
// @ts-ignore: generated file, missing until the build has run
import app from "../dist/server/vercel.mjs";

export default app;
