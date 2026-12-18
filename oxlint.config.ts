import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import vitest from "ultracite/oxlint/vitest";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import antiSlop from "ultracite/oxlint/anti-slop";

const jsPlugins = selectJsPlugins(["github", "tsdoc"]);

export default defineConfig({
  env: core.env,
  extends: [core, vitest, jsPlugins, antiSlop],
  ignorePatterns: core.ignorePatterns,
  jsPlugins: jsPlugins.jsPlugins,
  options: { typeAware: true },
});
