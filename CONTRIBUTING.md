# Contributing

Thank you for helping. This repository holds the web host that
[pi-studio](https://github.com/gigamori/pi-studio) uses to show its chat in a browser without
VS Code, and as the process behind Restricted access. It is built next to a pi-studio checkout.

## License of contributions

By opening a pull request you agree that your contribution is licensed under the MIT License,
the same license as this repository (see [LICENSE](LICENSE)).

## Before you open a pull request

CI checks this repository out next to pi-studio and pi-web-ui at the commits pinned in
`.github/pins.json`. To run the same checks locally, put checkouts of
[pi-studio](https://github.com/gigamori/pi-studio) and
[pi-web-ui](https://github.com/gigamori/pi-web-ui) next to this one, build pi-web-ui
(`npm ci --ignore-scripts && npm run build`), build pi-studio (`pnpm install --frozen-lockfile`
and `pnpm build`), then run in this repository (Node.js 24):

```bash
npm ci --ignore-scripts
npm run build
npx oxlint .
npm run typecheck
npm test
npm run smoke
```

A change that touches pi-studio's `src/` is made in pi-studio, not here.

## What to leave to the maintainer

- Do not change `version` in `package.json`.
- Do not change `.github/pins.json`; the maintainer moves the pin after pi-studio changes.
- Avoid changing `package-lock.json`, `.github/` and `scripts/ci/` unless the change is the point
  of the pull request; say so in the description when it is.

## How pull requests are merged

Pull requests are merged by squash after the `ci-gate` check passes.

## Security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).
