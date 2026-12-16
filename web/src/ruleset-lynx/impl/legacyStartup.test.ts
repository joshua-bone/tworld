import { describe, expect, it } from "vitest";
import { prepareLynxLevel } from "@ruleset-lynx/api/level";
import { createLynxInteractiveSession, createLynxReplaySession } from "@ruleset-lynx/impl/engine";
import { advanceLynxTicks, createCell, createLevel, createRequest } from "@ruleset-lynx/impl/testSupport";
import { MS_TILE as T, MS_STATUS_FLAG, MS_DIRECTION as D, msCreatureTile } from "@ruleset-ms/api/tiles";

function decoded(tiles: number[][]) {
  return {
    number: 1, timeLimitSeconds: 0, chipsNeeded: 0, hintText: "", badTiles: false,
    cells: tiles.map(([top, bottom], i) => createCell(i, top!, bottom)),
    traps: [], cloners: [], creaturePositions: [],
  };
}

describe("legacy Lynx level startup", () => {
  it("keeps a failed starting teleport escapable in the extended profile", () => {
    const { cells } = createLevel([createCell(66, msCreatureTile(T.Chip, D.south), T.Teleport), createCell(98, T.Wall)]);
    const level = prepareLynxLevel({ ...decoded([]), cells }, "extended");
    const blocked = advanceLynxTicks(createLynxInteractiveSession(createRequest(), level), 1);
    expect(advanceLynxTicks(blocked, 1, D.east).chipPos).toBe(67);
  });

  it.each([D.north, D.west, D.south, D.east])("starts classic Chip facing south for source direction %i", (dir) => {
    const { cells } = createLevel([createCell(33, msCreatureTile(T.Chip, dir)), createCell(34, T.Block_Static, T.Ice)]);
    const level = prepareLynxLevel({ ...decoded([]), cells });
    const extended = prepareLynxLevel({ ...decoded([]), cells }, "extended");
    expect(createLynxInteractiveSession(createRequest(), extended).chipDir).toBe(dir);
    const session = createLynxInteractiveSession(createRequest(), level);
    expect(session.chipDir).toBe(D.south);
    expect(advanceLynxTicks(session, 1, D.north | D.east).chipPos).toBe(34);
    const replay = createLynxReplaySession(createRequest(), level, {
      flags: 0, randomSlideDirection: D.north, stepping: 0, randomSeed: 1, moves: [], modifierMasks: [],
    });
    expect(replay.chipDir).toBe(D.south);
  });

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
