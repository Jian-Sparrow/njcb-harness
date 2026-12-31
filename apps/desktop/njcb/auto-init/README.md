# NJCB desktop initializer

`njcb-auto-init` is a desktop-profile bundle that installs selected plugins on first use. It is loaded from the bundled Host runtime, so existing desktop profiles receive it as well as newly created profiles.

## Inputs

The NSIS installer writes a per-user selection file at `%USERPROFILE%\.dsh\profiles\desktop\.njcb-auto-init\installer-selection.json`. The file contains the company registry URL and the selected package names. Without that file, the initializer still configures the bundled `http://132.1.96.62:8861/npm/` registry but installs no plugin packages.

`NJCB_PROFILE_DIR` is an installer-only override used to isolate unattended validation. The initializer itself resolves the active profile through `profileContext.dir`.

## Startup behavior

The initializer waits briefly for desktop startup, then rewrites or appends the active npm registry in the profile `.npmrc`. It also maintains `PIP_INDEX_URL=http://132.1.96.62:8862/pypi/simple/` and `PIP_TRUSTED_HOST=132.1.96.62` in the home `.dsh/.env` while retaining unrelated environment values. The installer creates that file before first launch when it is missing. The initializer writes `npmRegistry` into the plugin-manager configuration while retaining unrelated settings. It installs each selected bundle through the application's `pluginManager.installBundle` API with the company registry and waits for its installed state.

After installing `dshmarket`, the initializer adds its offline market configuration with the company npm registry and requests a plugin-manager reload. This keeps the market UI from selecting a different registry. A failure is recorded in `.njcb-auto-init/auto-init.log`; the next desktop start retries the operation.

When all selected bundles and registry settings validate, `.njcb-auto-init/state.json` records completion and later starts do not reinstall them. The initializer preserves an existing profile patch, the rest of the `.npmrc`, and unrelated `.dsh/.env` entries. Its network operations use the profile's npm/pnpm tooling; it does not bundle plugin packages into the installer.

## Validation

The build scratch tests `test-auto-init.mjs` and `test-auto-init-run.mjs` cover npmrc, pip env and patch preservation/idempotence, installer selection parsing, completion validation, and a mocked Host startup with all three selected plugins. The mock covers service replacement during reload and verifies the company registry is passed to every installation. The installer offers `dshmarket`, `kb-config`, and `skillhub-plugin`, with only `dshmarket` selected by default.

A real company-registry download and activation test requires network access to `http://132.1.96.62:8861/npm/` and the published `dshmarket`, `kb-config`, and `skillhub-plugin` packages. It is not replaced by the mocked test.
