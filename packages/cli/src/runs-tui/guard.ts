export interface RunsTuiGuardInput {
  stdoutIsTTY: boolean;
  stdinIsTTY: boolean;
  isCI: boolean;
  formatExplicit: boolean;
}

export const shouldLaunchRunsTui = ({
  stdoutIsTTY,
  stdinIsTTY,
  isCI,
  formatExplicit,
}: RunsTuiGuardInput): boolean =>
  stdoutIsTTY && stdinIsTTY && !isCI && !formatExplicit;
