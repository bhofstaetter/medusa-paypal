/**
 * @type {{
 *   tokenLimitIgnored: RegExp[],
 *   conventionExportNames: string[],
 *   tsdocFiles: RegExp[],
 *   entrypointsWithoutImporter: RegExp[],
 *   moduleRoots: string[],
 * }}
 */
export default {
  tokenLimitIgnored: [
    // geparkt (8): Dateigröße
    /^integration-tests\/checkout\.test\.ts$/,
    /^integration-tests\/payment-link\.test\.ts$/,
    /^src\/providers\/paypal\/__tests__\/client\.transport\.test\.ts$/,
    /^src\/providers\/paypal\/__tests__\/service\.capture-cancel\.test\.ts$/,
    /^src\/providers\/paypal\/__tests__\/service\.refund-lock\.test\.ts$/,
    /^src\/providers\/paypal\/__tests__\/service\.session\.test\.ts$/,
    /^src\/providers\/paypal\/service\.ts$/,
    /^src\/workflows\/paypal-checkout\/__tests__\/held-payment-lock\.test\.ts$/,
  ],
  conventionExportNames: [
    // flags of a Medusa route file: node_modules/@medusajs/framework/dist/http/routes-loader.js:22,28
    'AUTHENTICATE',
    'CORS',
    // optional exports of an admin route page: node_modules/@medusajs/admin-vite-plugin/dist/index.js:1653-1654
    'handle',
    'loader',
    // geparkt (2): eindeutige Exportnamen
    'orderIdOf',
    'RefundRequest',
  ],
  tsdocFiles: [
    // public API of package.json exports "./paypal-checkout" (index.ts re-exports from every file in lib/) and
    // "./env-flag", imported by code outside this repo (docs/reference.md:13, docs/setup.md:130,203)
    /^src\/workflows\/paypal-checkout\/(index|lib\/[^/]+)\.ts$/,
    /^src\/workflows\/paypal-reconciliation\/env-flag\.ts$/,
  ],
  entrypointsWithoutImporter: [
    // Medusa resolves the provider through package.json exports "./providers/*" and medusa-config:
    // node_modules/@medusajs/modules-sdk/dist/loaders/utils/load-internal.js:57
    /^src\/providers\/[^/]+\/index\.ts$/,
    // Medusa imports index.ts and hooks/ below workflows/ to register workflows and hook handlers:
    // node_modules/@medusajs/medusa/dist/loaders/index.js:126, framework/dist/workflows/workflow-loader.js:36-44
    /^src\/workflows\/[^/]+\/index\.ts$/,
    /^src\/workflows\/hooks\/[^/]+\.ts$/,
    // package.json exports "./env-flag", imported by medusa-config.ts of the host app
    /^src\/workflows\/paypal-reconciliation\/env-flag\.ts$/,
    // geparkt (1): Modul-Interface
    /^src\/providers\/paypal\/service\.ts$/,
  ],
  // Regex-Quelltext je Ordner, dessen Unterordner Deep Modules sind (index.ts, lib/, __tests__/)
  moduleRoots: [
    // Medusa registers every folder under src/modules/ as a Medusa module (CODING_STANDARDS.md, Medusa), so the deep
    // modules live below workflows/; hooks/ holds one hook handler file per foreign workflow, no module
    'src/workflows/(?!hooks/)[^/]+',
    // provider modules, loaded through package.json exports "./providers/*" -> src/providers/<name>/index.ts
    'src/providers/[^/]+',
  ],
};
