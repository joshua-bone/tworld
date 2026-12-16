import { describe, expect, it } from "vitest";
import { createEngineState, createLevel, createCell } from "@ruleset-lynx/impl/testSupport";
import { findLynxClonerTarget, findLynxTrapTarget, isLynxTrapHeldOpen } from "@ruleset-lynx/impl/trapCloner";
import { MS_TILE } from "@ruleset-ms/api/tiles";

describe("lynx trap and cloner helpers", () => {
  it("skips miswired targets before choosing the first matching trap or cloner", () => {
    const level = createLevel(
      [
        createCell(33, MS_TILE.Button_Brown),
        createCell(34, MS_TILE.Button_Red),
        createCell(35, MS_TILE.Wall),
        createCell(36, MS_TILE.Beartrap),
        createCell(37, MS_TILE.Block_Static, MS_TILE.CloneMachine),
        createCell(38, MS_TILE.Beartrap),
      ],
      undefined,
      {
        traps: [{ from: 33, to: 35 }, { from: 33, to: 36 }, { from: 33, to: 38 }],
        cloners: [{ from: 34, to: 36 }, { from: 34, to: 37 }],
      },
    );

    expect(findLynxTrapTarget(level, 33)).toBe(36);
    expect(findLynxClonerTarget(level, 34)).toBe(37);
  });

  it("treats mapped portable items as held-open brown-button occupants", () => {
    const buttonPos = 34;
    const trapPos = 70;
    const level = createLevel(
      [
        createCell(buttonPos, MS_TILE.Hook, MS_TILE.Button_Brown),
        createCell(trapPos, MS_TILE.Beartrap, MS_TILE.Empty),
      ],
      undefined,
      { traps: [{ from: buttonPos, to: trapPos }] },
    );
    const state = createEngineState(level.cells);

    expect(
      isLynxTrapHeldOpen(
        state,
        level,
        [],
        [{ tileId: MS_TILE.Hook, state: { mode: "map", pos: buttonPos, z: 1 } }],
        trapPos,
        1,
      ),
    ).toBe(true);
  });
});
