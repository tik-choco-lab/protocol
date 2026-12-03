# Shared mistlib diagnostics

Canonical implementation: [`../reference/mistlibDiagnostics.ts`](../reference/mistlibDiagnostics.ts).

This module has no runtime dependencies and imports neither mistlib nor a UI framework. Applications vendor the exact same source; they do not import another application's code or require the protocol checkout at build/runtime. DOM rendering uses an isolated Shadow DOM so application styles do not alter the banner. Settings show only a GitHub link named `mistlib` and the runtime version (or `—`).

## Install and update

From the workspace containing protocol and app checkouts:

```sh
node protocol/scripts/sync-mistlib-diagnostics.mjs tc-chat tc-translate
node protocol/scripts/sync-mistlib-diagnostics.mjs tc-chat tc-translate --check
```

The script updates only `src/vendor/mistlibDiagnostics.ts`. Explicitly pass an app to opt in; there is no automatic all-app modification. Commit the vendored file with the app. Use `--check` in a workspace with the canonical checkout to detect drift. Other apps can copy this single file to their source tree; TypeScript compilation produces an ordinary browser ES module for JavaScript-only consumers.

## App integration

```ts
import { createMistlibDiagnostics, mountMistlibDiagnostics } from './vendor/mistlibDiagnostics';

const diagnostics = createMistlibDiagnostics({
  app: 'my-app', source: 'registry', development: false, environment: 'production',
});
const removeBanner = mountMistlibDiagnostics(bannerHost, diagnostics);
const removeSettings = mountMistlibDiagnostics(settingsHost, diagnostics, 'settings');

// After the app's existing initialization completed, pass that same engine module:
diagnostics.capture(engine);
// In that initialization's failure handler:
diagnostics.markLoadError();

// On UI unmount:
removeBanner();
removeSettings();
```

`source` and `development` are supplied by the application's build configuration. With the existing Vite alias, derive source from the same `MISTLIB_LOCAL` value that selects the engine. Never expose that path to the browser. Existing build commands remain the switch mechanism; this module does not change dependencies or fetch code.

Do not initialize a second node just for diagnostics. `capture` is synchronous and reads `get_build_info()` only. An existing wrapper's WASM-only initialization can also precede capture. Missing, malformed or throwing APIs yield `unverified`; node initialization failures yield `load-error`. A successful report is `reported`, not proof of artifact integrity. The store is per application/instance, not a global singleton.

Preact/React integration needs only a host ref and an effect calling `mountMistlibDiagnostics`, with its returned cleanup. Vue/Svelte/plain DOM can use the same mount API. There are no per-framework rendering implementations to maintain. The host owns placement; the common module owns only its child. Settings can be mounted/unmounted repeatedly.

## Scope and validation

Initial consumers: tc-chat and tc-translate. Both use byte-identical canonical files. tc-chat tests cover independent stores, updates to both displays, unknown/throwing APIs, minimal settings/link contract, disclosure preservation and unsubscribe/remount behavior.

The UI retains Japanese diagnostic labels. The banner is visible only for development environments, local engines, or a runtime reporting dirty=true. Regular production registry builds hide the banner from initial mount, including unavailable diagnostics or load errors. The settings version link remains visible in all environments. Settings inherit text color; the diagnostic banner has its own high-contrast colors. No switching UI or remote runtime dependency is introduced.
