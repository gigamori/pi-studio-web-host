// build-id.ts — the build ID of the pi-studio this bundle was built from (pi-studio's
// dist/build-id.json). The build (rolldown.config.ts) puts the ID in place of the text below and
// fails when pi-studio has none; scripts/check-build-id.cjs then checks the bundle holds the ID
// pi-studio has now. Unbuilt (tests), the text stays, and no build ID matches it.

export const EMBEDDED_BUILD_ID: string = "__PI_STUDIO_BUILD_ID__";
