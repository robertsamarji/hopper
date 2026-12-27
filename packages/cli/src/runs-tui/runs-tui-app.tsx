import { useRuntime } from "@bunli/runtime/app";
import { ThemeProvider } from "@bunli/tui";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunHeader,
  RunStore,
} from "@hopper/core";
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { createRunsTuiController } from "./controller.ts";
import { RunDetailView } from "./run-detail-view.tsx";
import { RunListView } from "./run-list-view.tsx";

export interface RunsTuiAppProps {
  store: RunStore;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  initialRuns: readonly RunHeader[];
}

export const RunsTuiApp = ({
  store,
  scope,
  query,
  initialRuns,
}: RunsTuiAppProps): ReactNode => {
  const { exit } = useRuntime();
  const { width, height } = useTerminalDimensions();
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const exitRef = useRef(exit);

  useEffect(() => {
    exitRef.current = exit;
  }, [exit]);

  const [controller] = useState(() =>
    createRunsTuiController({
      store,
      scope,
      query,
      initialRuns,
      initialViewport: { width, height },
      onExit: () => {
        exitRef.current();
      },
    })
  );

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot
  );

  useEffect(() => {
    controller.setViewport({ width, height });
  }, [controller, width, height]);

  useKeyboard((key: KeyEvent) => {
    controller.handleKey(key);
  });

  const detailScrollTop =
    snapshot.screen === "detail" ? snapshot.detail.scrollTop : null;

  useEffect(() => {
    const scrollBox = detailScrollRef.current;

    if (detailScrollTop === null || scrollBox === null) {
      return;
    }

    if (scrollBox.scrollTop !== detailScrollTop) {
      scrollBox.scrollTop = detailScrollTop;
    }
  }, [detailScrollTop]);

  return (
    <ThemeProvider>
      {snapshot.screen === "list" ? (
        <RunListView
          width={snapshot.viewport.width}
          height={snapshot.viewport.height}
          runs={snapshot.runs}
          selectedIndex={snapshot.selectedIndex}
          scope={snapshot.scope}
          query={snapshot.query}
          emptyState={snapshot.emptyState}
          previewState={snapshot.previewState}
          confirmDeleteId={snapshot.confirmDeleteId}
          notice={snapshot.notice}
        />
      ) : (
        <RunDetailView
          width={snapshot.viewport.width}
          run={snapshot.detail.run}
          displayLines={snapshot.detail.displayLines}
          cursorLine={snapshot.detail.cursorLine}
          isConfirmingDelete={
            snapshot.confirmDeleteId === snapshot.detail.run.id
          }
          scrollRef={detailScrollRef}
        />
      )}
    </ThemeProvider>
  );
};
