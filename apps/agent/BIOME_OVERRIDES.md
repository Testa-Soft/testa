# Biome overrides for `apps/agent`

`biome.json` (root) has an `overrides` entry for `apps/agent/**` that turns the
rules below off. JSON has no comments, so the reasons live here. The A.3 move
was formatting-only (PRD 008 P0: "move as-is, no clean-up first"): every rule
below would need a source edit to satisfy, so each is disabled rather than
fixed. Re-enable one at a time in a follow-up, fix the findings, and delete its
line here and in `biome.json`. Counts are the findings at the time of the move.

Follow-up for every row: "re-enable the rule, fix the findings in a
behaviour-reviewed change, remove the override".

| Rule | Findings | Why it is off |
|---|---|---|
| `style/noNonNullAssertion` | 370 | Fixing means adding real null handling throughout (behaviour change). Code leans on `!` after `noUncheckedIndexedAccess`. |
| `complexity/useLiteralKeys` | 225 | Autofix turns `env["X"]` into `env.X`, which conflicts with `noPropertyAccessFromIndexSignature`-style access used on purpose. Mechanical but touches hundreds of lines. |
| `style/useTemplate` | 51 | Unsafe autofix (string concat to template literals); not formatting. |
| `style/noUnusedTemplateLiteral` | 51 | Unsafe autofix changing quoting of many literals, not formatting. |
| `style/useNumberNamespace` | 16 | Unsafe autofix (`isNaN`/`parseInt` to `Number.*`); semantics differ for `isNaN`. |
| `style/useExponentiationOperator` | 3 | Unsafe autofix (`Math.pow` to `**`). |
| `style/useShorthandFunctionType` | 1 | Unsafe autofix of a type declaration. |
| `style/noInferrableTypes` | 1 | Unsafe autofix removing a type annotation. |
| `complexity/noForEach` | 9 | Replacing `forEach` with `for...of` changes control-flow/async behaviour in places. |
| `complexity/noUselessSwitchCase` | 3 | Removing a case label is a logic edit. |
| `complexity/useOptionalChain` | 2 | Unsafe autofix, can change truthiness semantics. |
| `complexity/noUselessConstructor` | 1 | Removing a constructor is a logic edit. |
| `suspicious/noExplicitAny` | 23 | Needs real types at call sites (SDK and Playwright payloads). |
| `suspicious/noArrayIndexKey` | 15 | React keys in the two frontends; fixing needs stable IDs in the data. |
| `suspicious/noImplicitAnyLet` | 2 | Needs explicit types on `let`. |
| `suspicious/noGlobalIsNan` | 2 | Fix changes semantics (`Number.isNaN` does not coerce). |
| `suspicious/noControlCharactersInRegex` | 2 | Regexes strip control characters on purpose; rewriting them is a logic edit. |
| `suspicious/noShadowRestrictedNames` | 1 | Renaming a shadowed global is a code edit. |
| `correctness/useExhaustiveDependencies` | 14 | React hook deps in the frontends; changing them changes re-render behaviour. |
| `correctness/noUnusedVariables` | 2 | Removing the variables is a code edit; rule is on for the rest of the repo. |
| `performance/noDelete` | 5 | Replacing `delete obj.x` with `undefined` assignment changes object shape/serialization. |
| `a11y/useButtonType` | 26 | Frontend markup change (`type="button"`); needs UI review. |
| `a11y/useKeyWithClickEvents` | 6 | Needs keyboard handlers, a UI behaviour change. |
| `a11y/useValidAnchor` | 2 | Frontend markup change. |
| `a11y/noLabelWithoutControl` | 1 | Frontend markup change. |
| `a11y/noAutofocus` | 1 | Frontend behaviour change. |

Still enforced for `apps/agent` (safe autofixes were applied): formatting,
import order, `style/useImportType`, `correctness/noUnusedImports`.
