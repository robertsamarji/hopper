# Throwaway Prototype: `hopper runs` OpenTUI Viewer & Deletion Flow

Primary-source UI prototype created for [Prototype interactive hopper runs OpenTUI viewer and deletion flow](https://github.com/robertsamarji/hopper/issues/62).

## Variants compared

- **Variant A** (`variant-a-drilldown.tsx`): Full-screen drill-down list → collapsible accordion `Step: <name>` tree.
- **Variant B** (`variant-b-split.tsx`): Split master-detail (`Runs` sidebar + auto-expanded Step cards).
- **Variant C** (`variant-c-workspace.tsx`): Full-width `Runs` table + 5-line Quick Preview Drawer → Step Outline Rail + Output Pager.

## Verdict

Carry forward a hybrid of **Variant C's list + 5-line Quick Preview Drawer** (with inline `agy`-style delete confirmation) and **Variant A's full-screen drill-down accordion tree** on `Enter`.

## Running

```bash
cd packages/cli/runs-tui-prototype
bun install
bun index.tsx
```

Use `[` / `]` to switch variants, `f` to cycle scope/empty states, `d` / `F4` → `y` to test inline deletion, `r` to reset in-memory fixtures, and `q` to quit.
