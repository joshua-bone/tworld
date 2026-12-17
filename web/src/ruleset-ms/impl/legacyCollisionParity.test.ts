import { describe, expect, it } from "vitest";
import { MS_DIRECTION as D, MS_TILE as T, msCreatureTile } from "@ruleset-ms/api/tiles";
import { advanceMsInteractiveSession, createMsInteractiveSession } from "@ruleset-ms/impl/engine";
import { createCell, createEmptyCells, createLevel, createRequest, pos } from "@ruleset-ms/impl/testSupport";

describe("MS legacy stacked occupancy", () => {
  it.each([
    [T.Key_Red, "keys", 0],
    [T.Boots_Slide, "boots", 1],
  ] as const)("collects item %i and collides with the actor underneath it", (item, slot, index) => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, item, msCreatureTile(T.Tank, D.north));
    const session = createMsInteractiveSession(createRequest(), createLevel({ cells }));
    const next = advanceMsInteractiveSession(session, D.east);
    expect(next.state.internal.chipPos).toBe(start + 1);
    expect(next.state.engine.inventory[slot][index]).toBe(1);
    expect(next.state.internal.chipStatus).toBe("collided");
    expect(next.state.engine.status).toBe("failed");
  });

  it("lets the converging block leave as a Chip sprite while the player waits for input", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    const landing = pos(5, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[landing] = createCell(landing, T.Teleport);
    // The first exit is blocked. Probing the next sends its block back
    // to the entrance but uncovers a locked socket, rejecting that exit.
    cells[pos(2, 3)] = createCell(pos(2, 3), T.Teleport);
    cells[pos(3, 3)] = createCell(pos(3, 3), T.Block_Static, T.Socket);
    cells[pos(4, 3)] = createCell(pos(4, 3), T.Teleport);
    cells[pos(5, 3)] = createCell(pos(5, 3), T.Wall);
    let session = createMsInteractiveSession(createRequest(), createLevel({ cells, chipsNeeded: 1 }));
    session = advanceMsInteractiveSession(session, D.east);
    expect(session.state.internal.chipPos).toBe(landing);
    expect(session.state.engine.map.cells[landing]!.bottom.id).toBe(T.Block_Static);
    expect(session.state.internal.chipDir).toBe(D.none);
    session = advanceMsInteractiveSession(session, D.none);
    session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.chipPos).toBe(landing);
    expect(session.state.internal.chipStatus).toBe("okay");
    expect(session.state.engine.map.cells[landing + 1]!.top.id).toBe(msCreatureTile(T.Chip, D.north));
    session = advanceMsInteractiveSession(session, D.none);
    session = advanceMsInteractiveSession(session, D.south);
    expect(session.state.internal.chipPos).toBe(landing + 32);
  });

  it.each([T.Block_Static, T.Key_Red, msCreatureTile(T.Ball, D.west)])("pushes a static block under tile %i as a single block", (tile) => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, tile, T.Block_Static);
    const session = createMsInteractiveSession(createRequest(), createLevel({ cells }));
    const next = advanceMsInteractiveSession(session, D.east);
    expect(next.state.internal.chipPos).toBe(start + 1);
    expect(next.state.engine.map.cells[start + 1]!.bottom.id).toBe(T.Empty);
    expect(next.state.engine.map.cells[start + 2]!.top.id).toBe(T.Block_Static);
    expect(next.state.engine.inventory.keys[0]).toBe(0);
  });

  it.each([T.Key_Red, msCreatureTile(T.Ball, D.west)])("reveals the blocked push beneath tile %i", (cover) => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, cover, T.Block_Static);
    cells[start + 2] = createCell(start + 2, msCreatureTile(T.Ball, D.north));
    const level = createLevel({ cells, creaturePositions: [] });
    let session = createMsInteractiveSession(createRequest(), level);
    for (let tick = 0; tick <= 4; tick++) {
      session = advanceMsInteractiveSession(session, tick % 4 === 0 ? D.east : D.none);
      expect(session.state.internal.chipStatus).toBe("okay");
      expect(session.state.internal.chipPos).toBe(start);
      expect(session.state.engine.map.cells[start + 1]!.top.id).toBe(T.Block_Static);
      expect(session.state.engine.map.cells[start + 1]!.bottom.id).toBe(T.Empty);
    }
  });

  it("starts Chip beneath a listed creature when there is no exposed player", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Teeth, D.north), msCreatureTile(T.Chip, D.south));
    cells[start + 1] = createCell(start + 1, T.Exit);
    const session = createMsInteractiveSession(createRequest(), createLevel({ cells, creaturePositions: [start] }));
    expect(session.state.internal.chipPos).toBe(start);
    expect(session.state.internal.chipDir).toBe(D.south);
    expect(advanceMsInteractiveSession(session, D.east).state.engine.status).toBe("completed");
  });
});

describe("MS clone button timing", () => {
  it.each([T.Exit, T.Empty])("resolves a cloner squish after the next floor step onto tile %i", (tile) => {
    const cells = createEmptyCells();
    const start = pos(5, 4);
    const source = pos(4, 3);
    const button = pos(3, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.west));
    cells[start - 1] = createCell(start - 1, T.Block_Static, T.Slide_South);
    cells[button] = createCell(button, T.Button_Red);
    cells[source] = createCell(source, msCreatureTile(T.Block, D.south), T.CloneMachine);
    cells[pos(4, 5)] = createCell(pos(4, 5), tile);
    const level = createLevel({ cells, cloners: [{ from: button, to: source }] });
    let session = createMsInteractiveSession(createRequest(), level);
    session = advanceMsInteractiveSession(session, D.west);
    expect(session.state.engine.status).toBe("playing");
    session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.engine.status).toBe("playing");
    session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.chipPos).toBe(pos(4, 5));
    expect(session.state.engine.status).toBe(tile === T.Exit ? "completed" : "failed");
  });

  it.each([
    [msCreatureTile(T.Block, D.north), true, T.Block_Static],
    [msCreatureTile(T.Block, D.north), false, msCreatureTile(T.Block, D.north)],
    [T.Empty, true, T.Empty],
    [T.CloneMachine, true, msCreatureTile(T.Block, D.east)],
  ] as const)("looks up the departing block during red button activation (under %i, linked %s)", (under, linked, expected) => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    const source = pos(6, 5);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, T.Button_Red);
    cells[start + 3] = createCell(start + 3, T.Wall);
    cells[pos(6, 3)] = createCell(pos(6, 3), T.Exit);
    cells[source] = createCell(source, msCreatureTile(T.Block, D.east), under);
    cells[source + 1] = createCell(source + 1, T.Button_Red);
    const cloners = [{ from: start + 1, to: source }];
    if (linked) cloners.push({ from: source + 1, to: source });
    let session = createMsInteractiveSession(createRequest(), createLevel({ cells, cloners }));
    session = advanceMsInteractiveSession(session, D.east);
    const board = session.state.engine.map.cells;
    expect(board[source]!.top.id).toBe(expected);
    expect(board[source + 1]!.top.id).toBe(T.Block_Static);
    expect(board[start + 2]!.top.id).toBe(T.Empty);
    expect(session.state.internal.blocks.filter((block) => !block.hidden)).toMatchObject([
      { pos: source + 1, dir: D.east },
    ]);
    for (let tick = 1; tick <= 8; tick++) {
      session = advanceMsInteractiveSession(session, tick === 4 ? D.east : tick === 8 ? D.north : D.none);
    }
    expect(session.state.engine.status).toBe("completed");
  });

  it("awakens a dormant monster at a red-button link without requiring a machine", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    const source = pos(8, 6);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, T.Button_Red);
    cells[source] = createCell(source, msCreatureTile(T.Ball, D.south));
    const level = createLevel({ cells, cloners: [{ from: start + 1, to: source }] });
    let session = createMsInteractiveSession(createRequest(), level);
    session = advanceMsInteractiveSession(session, D.east);
    expect(session.state.internal.creatures).toHaveLength(1);
    expect(session.state.engine.map.cells[source]!.bottom.state).toBe(0);
    for (let tick = 1; tick <= 4; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures[0]!.pos).toBe(source + 32);
    expect(session.state.engine.map.cells[source]!.top.id).toBe(T.Empty);
  });

  it("uses a turning tank's actual direction instead of its intermediate sprite for a clone probe", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    const source = pos(8, 6);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, T.Button_Red);
    cells[source] = createCell(source, msCreatureTile(T.Tank, D.west), T.CloneMachine);
    cells[source - 1] = createCell(source - 1, msCreatureTile(T.Tank, D.west));
    const level = createLevel({ cells, creaturePositions: [source - 1], cloners: [{ from: start + 1, to: source }] });
    let session = createMsInteractiveSession(createRequest(), level);
    session = advanceMsInteractiveSession(session, D.none);
    const tank = session.state.internal.creatures[0]!;
    tank.turning = true;
    tank.dir = D.south;
    session = advanceMsInteractiveSession(session, D.east);
    expect(session.state.internal.creatures).toHaveLength(1);
  });

  it("uses the exposed floor after a stacked tank removes a block's tile", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, T.Block_Static, T.Exit);
    const level = createLevel({ cells, creaturePositions: [start + 1] });
    let session = createMsInteractiveSession(createRequest(), level);
    expect(session.state.internal.blocks).toHaveLength(1);
    const floor = session.state.engine.map.cells[start + 1]!;
    floor.top.id = T.Exit;
    floor.bottom.id = T.Empty;
    session = advanceMsInteractiveSession(session, D.east);
    expect(session.state.engine.status).toBe("completed");
  });
});

describe("MS block entry", () => {
  it("rejects a dirt block before it fills water covering a clone machine", () => {
    const cells = createEmptyCells();
    const start = pos(4, 4);
    cells[start] = createCell(start, msCreatureTile(T.Chip, D.east));
    cells[start + 1] = createCell(start + 1, T.Block_Static);
    cells[start + 2] = createCell(start + 2, T.Water, T.CloneMachine);
    const session = createMsInteractiveSession(createRequest(), createLevel({ cells }));
    const next = advanceMsInteractiveSession(session, D.east);
    expect(next.state.internal.chipPos).toBe(start);
    expect(next.state.engine.map.cells[start + 1]!.top.id).toBe(T.Block_Static);
    expect(next.state.engine.map.cells[start + 2]!.top.id).toBe(T.Water);
  });
});

describe("MS creature movement parity", () => {
  it.each([
    [T.Walker, false],
    [T.Tank, false],
    [T.Walker, true],
  ] as const)("starts a forward slip on a broken teleporter for actor %i (blocked=%s)", (actor, blocked) => {
    const cells = createEmptyCells();
    const entrance = pos(5, 4);
    // Chip starts on the entrance, breaking it, then steps out of the way.
    cells[entrance] = createCell(entrance, msCreatureTile(T.Chip, D.east), T.Teleport);
    cells[entrance - 1] = createCell(entrance - 1, msCreatureTile(actor, D.east));
    cells[pos(8, 8)] = createCell(pos(8, 8), T.Teleport);
    if (blocked) cells[entrance + 1] = createCell(entrance + 1, T.Wall);
    const level = createLevel({ cells, creaturePositions: [entrance - 1] });
    let session = createMsInteractiveSession(createRequest(), level);
    session = advanceMsInteractiveSession(session, D.south);
    for (let tick = 1; tick <= 4; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures[0]).toMatchObject({
      pos: blocked ? entrance : entrance + 1,
      floorMovement: blocked ? "teleport" : "none",
    });
  });

  it.each([
    [T.Empty, true],
    [T.Gravel, false],
  ] as const)("hides a stalled duplicate tank only on passable terrain %i", (floor, hidden) => {
    const cells = createEmptyCells();
    const source = pos(5, 4);
    cells[pos(1, 1)] = createCell(pos(1, 1), msCreatureTile(T.Chip, D.east));
    cells[source] = createCell(source, msCreatureTile(T.Tank, D.east), floor);
    const level = createLevel({ cells, creaturePositions: [source, source] });
    let session = createMsInteractiveSession(createRequest(), level);
    for (let tick = 0; tick <= 4; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures[1]).toMatchObject({ pos: source, hasMoved: true, hidden: false });
    for (let tick = 5; tick <= 8; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures[0]!.pos).toBe(source + 2);
    expect(session.state.internal.creatures[1]).toMatchObject({ pos: source, hidden });
  });

  it("restores a blocked creature's sprite when a duplicate list entry vacates the same tile", () => {
    const cells = createEmptyCells();
    const source = pos(5, 4);
    cells[pos(1, 1)] = createCell(pos(1, 1), msCreatureTile(T.Chip, D.east));
    cells[source] = createCell(source, msCreatureTile(T.Ball, D.east));
    cells[source - 1] = createCell(source - 1, T.Wall);
    const level = createLevel({ cells, creaturePositions: [source, source] });
    let session = createMsInteractiveSession(createRequest(), level);
    for (let tick = 0; tick <= 4; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures.map(({ pos }) => pos)).toEqual([source + 1, source]);
    expect(session.state.engine.map.cells[source]!.top.id).toBe(msCreatureTile(T.Ball, D.east));
  });

  it("redraws a turning duplicate tank before the force floor tries to return its neighbor", () => {
    const cells = createEmptyCells();
    const ball = pos(2, 4);
    const source = pos(5, 6);
    cells[pos(1, 1)] = createCell(pos(1, 1), msCreatureTile(T.Chip, D.south));
    cells[ball] = createCell(ball, msCreatureTile(T.Ball, D.east));
    cells[ball + 1] = createCell(ball + 1, T.Button_Blue);
    cells[source] = createCell(source, msCreatureTile(T.Tank, D.west));
    cells[source + 1] = createCell(source + 1, T.Slide_West);
    const level = createLevel({ cells, creaturePositions: [ball, source, source] });
    let session = createMsInteractiveSession(createRequest(), level);
    for (let tick = 0; tick <= 4; tick++) session = advanceMsInteractiveSession(session, D.none);

    // Legacy MS redraws the second tank on the vacated cell during move selection.
    expect(session.state.internal.creatures[1]).toMatchObject({ pos: source + 1, dir: D.east });
    expect(session.state.internal.creatures[2]).toMatchObject({ pos: source, dir: D.east, hasMoved: true });
    expect(session.state.engine.map.cells[source]!.top.id).toBe(msCreatureTile(T.Tank, D.east));
  });

  it("keeps the sliding flag on a tank requeued after an ice reversal", () => {
    const cells = createEmptyCells();
    const source = pos(5, 4);
    cells[pos(1, 1)] = createCell(pos(1, 1), msCreatureTile(T.Chip, D.east));
    cells[source] = createCell(source, msCreatureTile(T.Tank, D.east));
    cells[source + 1] = createCell(source + 1, T.Ice);
    cells[source + 2] = createCell(source + 2, T.Ice);
    cells[source + 3] = createCell(source + 3, T.Wall);
    const level = createLevel({ cells, creaturePositions: [source] });
    let session = createMsInteractiveSession(createRequest(), level);
    for (let tick = 0; tick <= 6; tick++) session = advanceMsInteractiveSession(session, D.none);
    expect(session.state.internal.creatures[0]).toMatchObject({
      pos: source + 1,
      floorMovement: "ice",
      floorMovementDir: D.west,
      sliding: true,
    });
  });
});
