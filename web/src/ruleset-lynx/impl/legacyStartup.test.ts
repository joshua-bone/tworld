import { describe, expect, it } from "vitest";
import { prepareLynxLevel } from "@ruleset-lynx/api/level";
import { createLynxInteractiveSession, createLynxReplaySession } from "@ruleset-lynx/impl/engine";
import { createCell, createRequest } from "@ruleset-lynx/impl/testSupport";
import { MS_TILE as T, MS_STATUS_FLAG } from "@ruleset-ms/api/tiles";

function decoded(tiles: number[][]) {
  return {
    number: 1, timeLimitSeconds: 0, chipsNeeded: 0, hintText: "", badTiles: false,
    cells: tiles.map(([top, bottom], i) => createCell(i, top!, bottom)),
    traps: [], cloners: [], creaturePositions: [],
  };
}

describe("legacy Lynx level startup", () => {
  it.each([
    [[T.Empty], [T.Swimming_Chip]],
    [[T.Chip], [T.Chip + 1]],
    [[T.Chip], [T.Key_Blue, T.Water]],
    [[T.Chip], [T.Block_Static, T.Ball]],
    [[T.Chip], [T.Tank, T.Block_Static]],
    [[T.Ball, T.Chip], [T.Empty]],
  ])("rejects invalid classic cells %j and %j for manual play and replay", (a, b) => {
    const level = prepareLynxLevel(decoded([a, b]));
    expect(level.statusFlags & MS_STATUS_FLAG.Invalid).toBeTruthy();
    expect(() => createLynxInteractiveSession(createRequest(), level)).toThrow(/Lynx/);
    expect(() => createLynxReplaySession(createRequest(), level, {
      flags: 0, randomSlideDirection: 1, stepping: 0, randomSeed: 1, moves: [], modifierMasks: [],
    })).toThrow(/Lynx/);
  });

  it("accepts actors over terrain including a static block, swimming creature and covered player floor", () => {
    const level = prepareLynxLevel(decoded([[T.Chip, T.Ice], [T.Block_Static, T.Beartrap], [T.Swimming_Chip, T.Water]]));
    expect(level.statusFlags & MS_STATUS_FLAG.Invalid).toBe(0);
  });

  it("does not let a custom file code hide a buried tile or a missing player", () => {
    const custom = [T.Hook];
    expect(prepareLynxLevel(decoded([custom])).statusFlags & MS_STATUS_FLAG.Invalid).toBeTruthy();
    expect(prepareLynxLevel(decoded([[T.Chip], custom, [T.Ice, T.Water]])).statusFlags & MS_STATUS_FLAG.Invalid).toBeTruthy();
    expect(prepareLynxLevel(decoded([[T.Chip], custom])).statusFlags).toBe(0);
  });
});
