#!/usr/bin/env -S bun --no-env-file
// THROWAWAY UI PROTOTYPE for #62: Three radically different OpenTUI variants of `hopper runs`,
// switchable via `--variant A|B|C` or `[` / `]` in the floating bottom prototype bar.
// Run with: bun packages/cli/runs-tui-prototype/index.tsx

import { useCallback, useMemo, useState } from "react";
import { createCLI, defineCommand, option } from "@bunli/core";
import { useRuntime } from "@bunli/runtime/app";
import { ThemeProvider } from "@bunli/tui";
import type { KeyEvent } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { z } from "zod";
import {
  createInitialFixtureRuns,
  filterRunsByPreset,
  PALETTE,
  SCOPE_PRESET_ORDER,
  truncateLine,
  type ScopePreset,
} from "./fixtures.ts";
import { VariantADrilldown } from "./variant-a-drilldown.tsx";
import { VariantBSplit } from "./variant-b-split.tsx";
import { VariantCWorkspace } from "./variant-c-workspace.tsx";

type VariantKey = "A" | "B" | "C";

const VARIANTS: ReadonlyArray<{ key: VariantKey; name: string }> = [
  { key: "A", name: "Full-Screen Drill-Down Tree" },
  { key: "B", name: "Split Master-Detail Cards" },
  { key: "C", name: "Outline Rail + Output Pager" },
];

interface PrototypeShellProps {
  initialVariant: VariantKey;
  initialScope: ScopePreset;
}

export const RunsPrototypeShell = ({
  initialVariant,
  initialScope,
}: PrototypeShellProps) => {
  const { exit } = useRuntime();
  const { width, height } = useTerminalDimensions();

  const [variant, setVariant] = useState<VariantKey>(initialVariant);
  const [scopePreset, setScopePreset] = useState<ScopePreset>(initialScope);
  const [allRuns, setAllRuns] = useState(() => createInitialFixtureRuns());
  const [deletedCount, setDeletedCount] = useState(0);
  const [lastNotice, setLastNotice] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const filtered = useMemo(
    () => filterRunsByPreset(allRuns, scopePreset),
    [allRuns, scopePreset],
  );

  const handleDeleteRun = useCallback((runId: string) => {
    setAllRuns((prev) => prev.filter((r) => r.id !== runId));
    setDeletedCount((c) => c + 1);
    setLastNotice(`Deleted Run ${runId} (in-memory only — press [r] to reset fixtures)`);
  }, []);

  const cycleVariant = useCallback((delta: number) => {
    setVariant((cur) => {
      const idx = VARIANTS.findIndex((v) => v.key === cur);
      const next = (idx + delta + VARIANTS.length) % VARIANTS.length;
      return VARIANTS[next]?.key ?? "A";
    });
  }, []);

  const cycleScope = useCallback(() => {
    setScopePreset((cur) => {
      const idx = SCOPE_PRESET_ORDER.indexOf(cur);
      const next = (idx + 1) % SCOPE_PRESET_ORDER.length;
      return SCOPE_PRESET_ORDER[next] ?? "current";
    });
    setLastNotice(null);
  }, []);

  useKeyboard((key: KeyEvent) => {
    if (modalOpen) return;

    if (key.sequence === "[") {
      cycleVariant(-1);
    } else if (key.sequence === "]") {
      cycleVariant(1);
    } else if (key.name === "f") {
      cycleScope();
    } else if (key.name === "r") {
      setAllRuns(createInitialFixtureRuns());
      setDeletedCount(0);
      setLastNotice("Reset all 12 fixture Runs.");
    } else if (key.name === "q") {
      exit();
    }
  });

  const activeVariantInfo =
    VARIANTS.find((v) => v.key === variant) ?? VARIANTS[0]!;

  const commonProps = {
    runs: filtered.runs,
    scopeLabel: filtered.scopeLabel,
    outsideRepoFallback: filtered.outsideRepoFallback,
    emptyHeadline: filtered.emptyHeadline,
    emptyHint: filtered.emptyHint,
    lastNotice,
    onDeleteRun: handleDeleteRun,
    onModalStateChange: setModalOpen,
  };

  return (
    <ThemeProvider>
      <box
        width="100%"
        height="100%"
        style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
      >
        <box flexGrow={1} width="100%" style={{ flexDirection: "column" }}>
          {variant === "A" ? <VariantADrilldown {...commonProps} /> : null}
          {variant === "B" ? <VariantBSplit {...commonProps} /> : null}
          {variant === "C" ? <VariantCWorkspace {...commonProps} /> : null}
        </box>

        {/* Visually distinct throwaway Prototype Switcher Bar */}
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{
            flexDirection: "row",
            flexShrink: 0,
            justifyContent: "space-between",
            backgroundColor: PALETTE.bgProtoBar,
          }}
        >
          <text
            content={truncateLine(
              `◀ [ ] ▶ PROTOTYPE ${activeVariantInfo.key} (${activeVariantInfo.name})  |  [f] scope: ${scopePreset} (${filtered.runs.length}/${allRuns.length})  |  [r] reset (del:${deletedCount})  |  ${width}x${height}`,
              Math.max(20, width - 2),
            )}
            fg={PALETTE.warning}
          />
        </box>
      </box>
    </ThemeProvider>
  );
};

const prototypeCommand = defineCommand({
  name: "runs-prototype",
  description: "Throwaway interactive OpenTUI prototype for hopper runs (#62)",
  options: {
    variant: option(z.enum(["A", "B", "C"]).default("A"), {
      short: "V",
      description: "Initial UI variant (A, B, or C)",
    }),
    scope: option(
      z
        .enum([
          "current",
          "all",
          "outside",
          "failed",
          "empty-filtered",
          "empty-store",
        ])
        .default("current"),
      {
        short: "s",
        description: "Initial scope/filter demo state",
      },
    ),
  },
  tui: {
    renderer: {
      bufferMode: "alternate",
      useMouse: false,
      exitOnCtrlC: true,
    },
  },
  render: ({ flags }) => (
    <RunsPrototypeShell
      initialVariant={flags.variant}
      initialScope={flags.scope}
    />
  ),
  handler: ({ flags }) => {
    console.log(
      `hopper runs TUI prototype requires an interactive TTY (received variant=${flags.variant}, scope=${flags.scope}).`,
    );
  },
});

if (import.meta.main) {
  const cli = await createCLI({
    name: "hopper-runs-prototype",
    version: "0.0.0-prototype",
    description: "Throwaway OpenTUI prototype for hopper runs (#62)",
  });
  cli.command(prototypeCommand);
  await cli.run(["runs-prototype", ...process.argv.slice(2)]);
}
