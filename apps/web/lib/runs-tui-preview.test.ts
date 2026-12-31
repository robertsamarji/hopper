import { describe, expect, it } from "bun:test";

import {
  buildAllExpandedNodeIds,
  buildDefaultExpandedNodeIds,
  buildVisibleAccordionRows,
  createInitialRunsTuiState,
  formatPreviewMetadataLine,
  formatPreviewStepStrip,
  handleRunsTuiKey,
  reduceRunsTuiState,
  RUNS_TUI_FIXTURE_RUNS,
  RUNS_TUI_PALETTE,
} from "./runs-tui-preview";

describe("runs-tui-preview palette and fixture", () => {
  it("exports the exact runs-tui color palette", () => {
    expect(RUNS_TUI_PALETTE).toEqual({
      accent: "#5fd7ff",
      bg: "#121212",
      bgHighlight: "#005f87",
      bgPanel: "#1c1c1c",
      border: "#585858",
      failed: "#ff5f5f",
      interrupted: "#ffd75f",
      succeeded: "#5fd787",
      text: "#e4e4e4",
      textBright: "#ffffff",
      textMuted: "#8a8a8a",
      warning: "#ffaf00",
    });
  });

  it("defines the 3 enriched acme/checkout runs with #148 selected initially", () => {
    expect(
      RUNS_TUI_FIXTURE_RUNS.map((run) => ({
        conversation: run.conversation,
        id: run.id,
        issueNumber: run.issueNumber,
        repo: run.repo,
        status: run.status,
      }))
    ).toEqual([
      {
        conversation: "isolated",
        id: "run_01js9f4k",
        issueNumber: 148,
        repo: "acme/checkout",
        status: "succeeded",
      },
      {
        conversation: "isolated",
        id: "run_01js9g1m",
        issueNumber: 149,
        repo: "acme/checkout",
        status: "failed",
      },
      {
        conversation: "shared",
        id: "run_01js9h7q",
        issueNumber: 151,
        repo: "acme/checkout",
        status: "succeeded",
      },
    ]);

    expect(RUNS_TUI_FIXTURE_RUNS[1]?.failure?.kind).toBe(
      "unattended-agent-question"
    );

    const initial = createInitialRunsTuiState();
    expect(initial.view).toBe("list");
    expect(initial.selectedRunIndex).toBe(0);
    expect(initial.focusedNodeIndex).toBe(0);
  });

  it("auto-expands retried test step on #148, failed step on #149, and none on #151", () => {
    const [run148, run149, run151] = RUNS_TUI_FIXTURE_RUNS;

    if (!(run148 && run149 && run151)) {
      throw new Error("Expected 3 fixture runs");
    }

    const expanded148 = buildDefaultExpandedNodeIds(run148);
    expect(expanded148.has("148:test")).toBe(true);
    expect(expanded148.has("148:test:a1")).toBe(true);
    expect(expanded148.has("148:test:a1:stderr")).toBe(true);
    expect(expanded148.has("148:test:a1:onfail")).toBe(true);
    expect(expanded148.has("148:test:a1:onfail:response")).toBe(true);
    expect(expanded148.has("148:implement")).toBe(false);

    const expanded149 = buildDefaultExpandedNodeIds(run149);
    expect(expanded149.has("149:implement")).toBe(true);
    expect(expanded149.has("149:implement:agent-questions")).toBe(true);
    expect(expanded149.has("149:implement:failure")).toBe(true);

    const expanded151 = buildDefaultExpandedNodeIds(run151);
    expect(expanded151.size).toBe(0);
  });

  it("projects visible accordion rows with chevrons, depth, and body lines", () => {
    const [run148] = RUNS_TUI_FIXTURE_RUNS;

    if (!run148) {
      throw new Error("Expected run #148");
    }

    const defaultRows = buildVisibleAccordionRows(
      run148,
      buildDefaultExpandedNodeIds(run148)
    );

    const labels = defaultRows.map((row) => row.label);
    expect(labels).toContain("implement");
    expect(labels).toContain("test");
    expect(labels).toContain("Attempt 1/3: $ bun test");
    expect(labels).toContain("Attempt 2/3: $ bun test");
    expect(labels).toContain("onFail [prompt]: <primary-model-slug> -> retry");
    expect(labels).toContain("Transition: continue");

    const testRow = defaultRows.find((row) => row.id === "148:test");
    expect(testRow?.chevron).toBe("▾");
    expect(testRow?.expanded).toBe(true);

    const implementRow = defaultRows.find((row) => row.id === "148:implement");
    expect(implementRow?.chevron).toBe("▸");
    expect(implementRow?.expanded).toBe(false);

    const transitionRow = defaultRows.find(
      (row) => row.id === "148:test:transition"
    );

    expect(transitionRow?.chevron).toBe("·");
    expect(transitionRow?.collapsible).toBe(false);

    const allIds = buildAllExpandedNodeIds(run148);
    expect(allIds.has("148:implement")).toBe(true);
    expect(allIds.has("148:implement:summary")).toBe(true);
    expect(allIds.has("148:test:a2")).toBe(true);
    expect(allIds.has("148:test:transition")).toBe(false);
  });

  it("formats Quick Preview Drawer metadata and arrow-joined steps", () => {
    const [run148] = RUNS_TUI_FIXTURE_RUNS;

    if (!run148) {
      throw new Error("Expected run #148");
    }

    expect(formatPreviewMetadataLine(run148)).toBe(
      "run_01js9f4k · implement-and-ship-isolated · conv=isolated · labels=ready-for-agent, payments · parent=#140 · flow=flow_01js9f00"
    );
    expect(formatPreviewStepStrip(run148)).toBe(
      "✓ implement → ✓ test → ✓ review → ✓ ship"
    );
  });
});

describe("runs-tui-preview state and keyboard controller", () => {
  it("moves list selection with ArrowDown/ArrowUp/j/k and clamps at bounds", () => {
    const s0 = createInitialRunsTuiState();

    const r1 = handleRunsTuiKey(s0, { key: "ArrowDown" });
    expect(r1.handled).toBe(true);
    expect(r1.nextState.selectedRunIndex).toBe(1);

    const r2 = handleRunsTuiKey(r1.nextState, { key: "j" });
    expect(r2.handled).toBe(true);
    expect(r2.nextState.selectedRunIndex).toBe(2);

    const r3 = handleRunsTuiKey(r2.nextState, { key: "ArrowDown" });
    expect(r3.handled).toBe(true);
    expect(r3.nextState.selectedRunIndex).toBe(2);

    const r4 = handleRunsTuiKey(r3.nextState, { key: "k" });
    expect(r4.handled).toBe(true);
    expect(r4.nextState.selectedRunIndex).toBe(1);

    const r5 = handleRunsTuiKey(r4.nextState, { key: "ArrowUp" });
    expect(r5.handled).toBe(true);
    expect(r5.nextState.selectedRunIndex).toBe(0);
  });

  it("toggles between List and Detail view with Enter/Space and Esc, applying auto-expanded defaults", () => {
    const s0 = createInitialRunsTuiState();

    const opened148 = handleRunsTuiKey(s0, { key: "Enter" });
    expect(opened148.handled).toBe(true);
    expect(opened148.nextState.view).toBe("detail");
    expect(opened148.nextState.expandedNodeIds.has("148:test")).toBe(true);
    expect(opened148.nextState.expandedNodeIds.has("148:implement")).toBe(
      false
    );

    const backToList = handleRunsTuiKey(opened148.nextState, { key: "Escape" });
    expect(backToList.handled).toBe(true);
    expect(backToList.nextState.view).toBe("list");

    const select149 = reduceRunsTuiState(backToList.nextState, {
      index: 1,
      type: "select-run",
    });

    const opened149 = handleRunsTuiKey(select149, { key: " " });
    expect(opened149.handled).toBe(true);
    expect(opened149.nextState.view).toBe("detail");
    expect(opened149.nextState.expandedNodeIds.has("149:implement")).toBe(true);
    expect(
      opened149.nextState.expandedNodeIds.has("149:implement:agent-questions")
    ).toBe(true);
    expect(
      opened149.nextState.expandedNodeIds.has("149:implement:failure")
    ).toBe(true);
  });

  it("supports node expand/collapse, left/right navigation, and e/c expand-all/collapse-all in Detail view", () => {
    const s0 = createInitialRunsTuiState();
    const detail = reduceRunsTuiState(s0, { type: "set-view", view: "detail" });
    expect(detail.focusedNodeIndex).toBe(0);

    // Focused node 0 is "148:implement" (collapsed). ArrowRight expands it.
    const expandedImplement = handleRunsTuiKey(detail, { key: "ArrowRight" });
    expect(expandedImplement.handled).toBe(true);
    expect(
      expandedImplement.nextState.expandedNodeIds.has("148:implement")
    ).toBe(true);

    // Move down to child "148:implement:meta" (index 1, non-collapsible). ArrowLeft jumps to parent (index 0).
    const onMeta = handleRunsTuiKey(expandedImplement.nextState, {
      key: "ArrowDown",
    });

    expect(onMeta.nextState.focusedNodeIndex).toBe(1);

    const jumpedParent = handleRunsTuiKey(onMeta.nextState, {
      key: "ArrowLeft",
    });

    expect(jumpedParent.handled).toBe(true);
    expect(jumpedParent.nextState.focusedNodeIndex).toBe(0);
    expect(jumpedParent.nextState.expandedNodeIds.has("148:implement")).toBe(
      true
    );

    // ArrowLeft on expanded node collapses it.
    const collapsedImplement = handleRunsTuiKey(jumpedParent.nextState, {
      key: "ArrowLeft",
    });

    expect(collapsedImplement.handled).toBe(true);
    expect(
      collapsedImplement.nextState.expandedNodeIds.has("148:implement")
    ).toBe(false);

    // 'e' expands all collapsible nodes.
    const expandedAll = handleRunsTuiKey(collapsedImplement.nextState, {
      key: "e",
    });

    expect(expandedAll.handled).toBe(true);
    const [run148] = RUNS_TUI_FIXTURE_RUNS;

    if (!run148) {
      throw new Error("Expected run #148");
    }

    expect(expandedAll.nextState.expandedNodeIds.size).toBe(
      buildAllExpandedNodeIds(run148).size
    );

    // 'c' collapses all nodes and resets focusedNodeIndex to 0.
    const collapsedAll = handleRunsTuiKey(expandedAll.nextState, { key: "c" });
    expect(collapsedAll.handled).toBe(true);
    expect(collapsedAll.nextState.expandedNodeIds.size).toBe(0);
    expect(collapsedAll.nextState.focusedNodeIndex).toBe(0);
  });

  it("ignores typing targets and modifier-held shortcuts", () => {
    const s0 = createInitialRunsTuiState();

    const fromInput = handleRunsTuiKey(s0, {
      key: "ArrowDown",
      target: { isContentEditable: false, tagName: "INPUT" },
    });

    expect(fromInput.handled).toBe(false);
    expect(fromInput.nextState).toBe(s0);

    const fromTextarea = handleRunsTuiKey(s0, {
      key: "Enter",
      target: { isContentEditable: false, tagName: "TEXTAREA" },
    });

    expect(fromTextarea.handled).toBe(false);
    expect(fromTextarea.nextState).toBe(s0);

    const fromEditable = handleRunsTuiKey(s0, {
      key: "j",
      target: { isContentEditable: true, tagName: "DIV" },
    });

    expect(fromEditable.handled).toBe(false);
    expect(fromEditable.nextState).toBe(s0);

    const withMeta = handleRunsTuiKey(s0, {
      key: "k",
      metaKey: true,
    });

    expect(withMeta.handled).toBe(false);
    expect(withMeta.nextState).toBe(s0);
  });

  it("strictly omits the 'd' delete key in both List and Detail views so global theme toggle never conflicts", () => {
    const listState = createInitialRunsTuiState();
    const listD = handleRunsTuiKey(listState, { key: "d" });
    expect(listD.handled).toBe(false);
    expect(listD.nextState).toBe(listState);

    const detailState = reduceRunsTuiState(listState, {
      type: "set-view",
      view: "detail",
    });

    const detailD = handleRunsTuiKey(detailState, { key: "d" });
    expect(detailD.handled).toBe(false);
    expect(detailD.nextState).toBe(detailState);
  });

  it("toggles collapsible Detail nodes with Enter and Space", () => {
    const detailState = reduceRunsTuiState(createInitialRunsTuiState(), {
      type: "set-view",
      view: "detail",
    });

    // Focused node 0 is 148:implement (initially collapsed)
    const opened = handleRunsTuiKey(detailState, { key: "Enter" });
    expect(opened.handled).toBe(true);
    expect(opened.nextState.expandedNodeIds.has("148:implement")).toBe(true);

    const closed = handleRunsTuiKey(opened.nextState, { key: " " });
    expect(closed.handled).toBe(true);
    expect(closed.nextState.expandedNodeIds.has("148:implement")).toBe(false);
  });
});
