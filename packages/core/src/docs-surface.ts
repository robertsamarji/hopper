/**
 * Internal public-surface registry for Hopper's documentation validators.
 *
 * Intentionally NOT re-exported from `packages/core/src/index.ts` so the CLI
 * production surface contract stays minimal. Documentation scripts and tests
 * import this module directly via relative paths.
 */

import { CI_ENV_VARS } from "./runtime.ts";
import { INTERNAL_UPDATE_CHECK_ENV } from "./update-check.ts";
import {
  HOPPER_BASE_BRANCH_ENV,
  HOPPER_WORKSPACE_MODE_ENV,
} from "./workspace.ts";

export interface PublicEnvVarEntry {
  readonly name: string;
  readonly anchor: string;
  readonly referencePage:
    | "reference/environment-and-paths"
    | "reference/config/workspace";
  readonly hasDedicatedHeading: boolean;
  readonly scope: "auth" | "installer" | "runtime" | "storage" | "workspace";
  readonly aliases?: readonly string[];
}

export interface PublicTemplateVarEntry {
  readonly token: string;
  readonly anchor: string;
  readonly referencePage: "reference/templates-and-xml";
}

export interface PublicXmlTagEntry {
  readonly tag: string;
  readonly anchor: string;
  readonly referencePage: "reference/templates-and-xml";
}

const CI_GROUP_ALIASES = CI_ENV_VARS.filter((name) => name !== "CI");

export const PUBLIC_ENV_VARS: readonly PublicEnvVarEntry[] = [
  {
    name: "HOPPER_GH_TOKEN",
    anchor: "hopper-gh-token",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "auth",
  },
  {
    name: "GH_TOKEN",
    anchor: "gh-token",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "auth",
  },
  {
    name: "GITHUB_TOKEN",
    anchor: "github-token",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "auth",
  },
  {
    name: "HOPPER_VERSION",
    anchor: "hopper-version",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "installer",
  },
  {
    name: "HOPPER_INSTALL_DIR",
    anchor: "hopper-install-dir",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "installer",
  },
  {
    name: "HOPPER_RELEASES_URL",
    anchor: "hopper-releases-url",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "installer",
  },
  {
    name: "HOPPER_NO_UPDATE_CHECK",
    anchor: "hopper-no-update-check",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "runtime",
  },
  {
    name: "NO_COLOR",
    anchor: "no-color",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "runtime",
  },
  {
    name: "CI",
    anchor: "ci",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "runtime",
    aliases: CI_GROUP_ALIASES,
  },
  {
    name: "XDG_DATA_HOME",
    anchor: "xdg-data-home",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "storage",
  },
  {
    name: "XDG_STATE_HOME",
    anchor: "xdg-state-home",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "storage",
  },
  {
    name: "XDG_CACHE_HOME",
    anchor: "xdg-cache-home",
    referencePage: "reference/environment-and-paths",
    hasDedicatedHeading: true,
    scope: "storage",
  },
  {
    name: HOPPER_WORKSPACE_MODE_ENV,
    anchor: "worktree-lifecycle",
    referencePage: "reference/config/workspace",
    hasDedicatedHeading: false,
    scope: "workspace",
  },
  {
    name: HOPPER_BASE_BRANCH_ENV,
    anchor: "worktree-lifecycle",
    referencePage: "reference/config/workspace",
    hasDedicatedHeading: false,
    scope: "workspace",
  },
] as const;

export const INTERNAL_ENV_VARS: readonly string[] = [
  INTERNAL_UPDATE_CHECK_ENV,
] as const;

export const PUBLIC_TEMPLATE_VARS: readonly PublicTemplateVarEntry[] = [
  {
    token: "{{issue.number}}",
    anchor: "issue-number",
    referencePage: "reference/templates-and-xml",
  },
] as const;

export const PUBLIC_XML_TAGS: readonly PublicXmlTagEntry[] = [
  {
    tag: "hopper-issue",
    anchor: "hopper-issue",
    referencePage: "reference/templates-and-xml",
  },
  {
    tag: "hopper-parent-issue",
    anchor: "hopper-parent-issue",
    referencePage: "reference/templates-and-xml",
  },
  {
    tag: "hopper-run-context",
    anchor: "hopper-run-context",
    referencePage: "reference/templates-and-xml",
  },
  {
    tag: "step-context",
    anchor: "step-context",
    referencePage: "reference/templates-and-xml",
  },
  {
    tag: "hopper-trigger-command",
    anchor: "hopper-trigger-command",
    referencePage: "reference/templates-and-xml",
  },
  {
    tag: "hopper-prompt",
    anchor: "hopper-prompt",
    referencePage: "reference/templates-and-xml",
  },
] as const;

export const INTERNAL_CLI_FLAGS: readonly string[] = [
  "image-mode",
  "llms",
  "llms-full",
] as const;

export const getAllPublicEnvVarNames = (): ReadonlySet<string> => {
  const names = new Set<string>();

  for (const entry of PUBLIC_ENV_VARS) {
    names.add(entry.name);

    if (entry.aliases !== undefined) {
      for (const alias of entry.aliases) {
        names.add(alias);
      }
    }
  }

  return names;
};

export const getAllPublicXmlTagNames = (): ReadonlySet<string> =>
  new Set(PUBLIC_XML_TAGS.map((entry) => entry.tag));
