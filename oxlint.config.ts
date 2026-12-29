import { defineConfig } from "ultracite/bun";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import vitest from "ultracite/oxlint/vitest";

const jsPlugins = selectJsPlugins(["github", "tsdoc"]);

export default defineConfig({
  env: core.env,
  extends: [core, vitest, jsPlugins, antiSlop],
  ignorePatterns: core.ignorePatterns,
  jsPlugins: jsPlugins.jsPlugins,
  options: { typeAware: true },
  overrides: [
    {
      // `ultracite/oxlint/js-plugins`'s declaration file imports `OxlintConfig`
      // from `"oxlint"`, which is not installed under the `ultracite/bun`
      // provider; on clean installs `selectJsPlugins(...)` resolves to an error
      // type.
      files: ["oxlint.config.ts"],
      rules: {
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-member-access": "off",
      },
    },
  ],
});
