# T3 Code Raw Model Display Name Passthrough

Date: 2026-12-13
Scope: `src/config-options.ts`, `src/index.ts`, `tests/config-options.spec.ts`, `tests/t3-p0-model-probe.spec.ts`
Supersedes: Decision 2 ("Disambiguate colliding model names without altering route IDs") in [2026-12-11-t3-p0-model-probe.md](2026-12-11-t3-p0-model-probe.md)

## Context

In `2.0.0`, `src/config-options.ts` introduced `disambiguateModelNames` for T3 Code clients (`t3Client === true`), rewriting colliding display names to `<Name> (<ProviderLabel>)` or `<Name> (<modelId>)` (for example, `Gemini 4 Neon (auto/gemini-4-neon)` or `GPT-6.3 Astra (codex/gpt-6.3-astra)`).

In practice, T3 Code's model list and picker already display the encoded `modelId` (slug) alongside each model's display name, and Pi passes through each provider's raw `model.name` verbatim. Appending `(<suffix>)` in the ACP adapter duplicated information already shown by T3 and diverged from Pi's presentation style.

## Decisions

1. **Pass raw `model.name` through verbatim for all clients**:
   - Removed `disambiguateModelNames`, `modelLabelKey`, `CLIENT_CATALOG_MAX_NAME_LENGTH`, and the unused `providerName`/`providerNames` tracking in `src/config-options.ts`, making `CatalogModelOption.name` read-only.
   - Both `configOptions` (`category: "model"`) and compat `models.availableModels` now emit each model's original `model.name` unchanged for both cross-provider and same-provider duplicate names, matching Pi and generic ACP clients.
   - Removed the now-unused `t3Client` parameter from `sessionConfigOptions` and its call site in `src/index.ts`.
2. **Preserve reversible route IDs and T3 catalog limit diagnostics**:
   - `encodeModelValue(provider, model)` and `decodeModelValue(value)` remain unchanged, so identically named models across or within providers retain unique, reversible route IDs and switch independently via `session/set_config_option`.
   - `sessionConfiguration` retains its `t3Client` parameter solely to run `warnClientCatalogLimits(ctx, catalog.entries)` (T3's 256-model / 128-character route-ID diagnostic warning) without truncating or mutating the catalog.

## Verification

- `tests/config-options.spec.ts`: verifies raw `model.name` preservation across cross-provider, duplicate-provider-name, blank-provider-name, and same-provider collisions for `sessionConfiguration(..., true)`, `sessionConfiguration(...)`, and `sessionConfigOptions(...)`, while keeping unique reversible route IDs and T3-only catalog-limit warnings.
- `tests/t3-p0-model-probe.spec.ts`: covers both in-process probes and the real built launcher (`lib/bin.js`) with cross-provider and same-provider colliding display names, confirming raw `name` passthrough in `session/new` and `session/set_config_option` plus independent switching across each route ID.
- 100% V8 per-file coverage maintained on affected runtime source (`src/config-options.ts`, `src/index.ts`), plus full `npm test`, `npm run typecheck`, `npm run test:harness`, `npm pack --dry-run`, and `git diff --check`.
