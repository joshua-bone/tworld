import { describe, expect, it } from "vitest";
import type { ReplaySolutionPayload } from "@game-core/api/codec";
import { encodeRuntimeInputCode, GAME_INPUT_CODES, GAME_INPUT_MODIFIER_MASKS } from "@game-core/api/command";
import {
  PET_CARRIER_ACTION_COOLDOWN_TICKS,
  createPetCarrierCooldownState,
  createPetCarrierState,
} from "@game-core/impl/petCarrier";
import { findStatefulActorRuntime } from "@game-core/impl/statefulActorRuntime";
import { expectOverlayAbsent, expectOverlayPresent } from "@game-core/impl/testOverlays";
import {
  advanceMsInteractiveSession,
  createMsInteractiveSession,
  createMsReplaySession,
  initializeMsGameState,
  runMsReplayTrace,
  runMsReplayTraceDebug,
} from "@ruleset-ms/impl/engine";
import { prepareMsLevel, type MsLevel } from "@ruleset-ms/api/level";
import {
  MS_DIRECTION,
  MS_FLOOR_STATE,
  MS_GRID_HEIGHT,
  MS_GRID_WIDTH,
  MS_SOUND,
  MS_STATUS_FLAG,
  MS_TILE,
  msCreatureDir,
  msCreatureId,
  msCreatureTile,
} from "@ruleset-ms/api/tiles";
import {
  createEmptyCells,
  createEmptyCellsAtZ,
  createLevel,
  createRequest,
  msStatefulActorsForTest,
  msTileOverlays,
  pos,
} from "@ruleset-ms/impl/testSupport";
import type { MsStatefulActorRuntimeEntry } from "@ruleset-ms/impl/statefulActors";

const TEST_MOUSE_RANGE_MIN = -9;
const TEST_MOUSE_RANGE = 19;
const TEST_CMD_MOUSE_MOVE_FIRST = (MS_DIRECTION.north | MS_DIRECTION.west | MS_DIRECTION.south | MS_DIRECTION.east) + 1;

function relativeMouseMoveCode(chipPos: number, targetPos: number): number {
  const dx = (targetPos % MS_GRID_WIDTH) - (chipPos % MS_GRID_WIDTH);
  const dy = Math.floor(targetPos / MS_GRID_WIDTH) - Math.floor(chipPos / MS_GRID_WIDTH);
  return TEST_CMD_MOUSE_MOVE_FIRST + (dy - TEST_MOUSE_RANGE_MIN) * TEST_MOUSE_RANGE + (dx - TEST_MOUSE_RANGE_MIN);
}

function absoluteMouseMoveCode(targetPos: number): number {
  return 512 + targetPos;
}

function addCarriedMsPetCarrier(
  session: ReturnType<typeof createMsInteractiveSession>,
  petCarrierState = createPetCarrierState(),
): void {
  session.state.engine.inventory.tools = [MS_TILE.PetCarrier];
  session.state.internal.portableTools.portableItems.push({
    serial: session.state.internal.portableTools.nextPortableItemSerial,
    family: "pet-carrier",
    tileId: MS_TILE.PetCarrier,
    inventorySlot: "tools",
    petCarrierState,
    state: { mode: "carried" },
  });
  session.state.internal.portableTools.nextPortableItemSerial += 1;
}

function advanceMsTicksForTest(
  session: ReturnType<typeof createMsInteractiveSession>,
  ticks: number,
  inputCode: number = GAME_INPUT_CODES.none,
): ReturnType<typeof createMsInteractiveSession> {
  let current = session;
  for (let tick = 0; tick < ticks; tick += 1) {
    current = advanceMsInteractiveSession(current, inputCode);
  }
  return current;
}

describe("MS engine regressions", () => {
  it("accepts long games and stops before latching input at the legacy 23-bit clock boundary", () => {
    const cells = createEmptyCells();
    cells[33]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    const level = createLevel({ cells, timeLimitTicks: 0 });
    const session = createMsInteractiveSession(createRequest(), level);
    const last = 0x7ffffe;
    Object.assign(session.state.engine.timer, { tick: last - 1, currentTime: last - 1 });
    const playable = advanceMsInteractiveSession(session, 0);
    expect(playable.state.engine.status).toBe("playing");
    expect(playable.state.engine.timer.currentTime).toBe(last);
    const stopped = advanceMsInteractiveSession(playable, MS_DIRECTION.east);
    expect(stopped.state.engine.status).toBe("failed");
    expect(stopped.state.engine.timer.currentTime).toBe(last + 1);
    expect(stopped.recordedMoves).toHaveLength(0);

    const replay = createMsReplaySession(createRequest(), level, {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 1,
      moves: [{ when: last + 1, dir: MS_DIRECTION.east }],
    });
    Object.assign(replay.state.engine.timer, { tick: last, currentTime: last, timeOffset: -2 });
    const expired = advanceMsInteractiveSession(replay, 0);
    expect(expired.state.engine.status).toBe("failed");
    expect(expired.replayPlan?.cursor).toBe(0);
  });

  it("treats Chip in the DAT creature list as an inert entry, not the player start", () => {
    const cells = createEmptyCells();
    const listed = pos(3, 3);
    cells[listed]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    const level = prepareMsLevel({
      ...createLevel({ cells, creaturePositions: [listed] }),
      timeLimitSeconds: 100,
      badTiles: false,
      layers: undefined,
    });
    const session = advanceMsTicksForTest(createMsInteractiveSession(createRequest(), level), 4);
    expect(session.state.internal.chipPos).toBe(0);
    expect(session.state.internal.creatures).toMatchObject([{ id: MS_TILE.Chip, pos: listed, dir: MS_DIRECTION.west }]);
  });

  it("preserves cloned runtime map layers and z-aware connection metadata during initialization", () => {
    const cells = createEmptyCells();
    const upperCells = createEmptyCells().map((cell) => ({
      ...cell,
      position: {
        ...cell.position,
        z: 2,
      },
    }));
    const chipPos = pos(1, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upperCells[pos(2, 2)]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east);

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells, traps: [{ from: 10, to: 11 }], cloners: [{ from: 12, to: 13 }], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upperCells, traps: [{ from: 20, to: 21 }], cloners: [{ from: 22, to: 23 }], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    expect(state.engine.map.layers?.map((layer) => layer.z)).toEqual([1, 2]);
    expect(state.engine.map.layers?.[0]?.cells).toBe(state.engine.map.cells);
    expect(state.engine.map.layers?.[1]?.cells).not.toBe(upperCells);
    expect(state.internal.traps).toEqual([
      { from: 10, to: 11, fromZ: 1, toZ: 1 },
      { from: 20, to: 21, fromZ: 2, toZ: 2 },
    ]);
    expect(state.internal.cloners).toEqual([
      { from: 12, to: 13, fromZ: 1, toZ: 1 },
      { from: 22, to: 23, fromZ: 2, toZ: 2 },
    ]);
    expect(state.engine.actors.map((actor) => actor.position)).toEqual([
      { x: 1, y: 1, pos: chipPos },
      { x: 2, y: 2, z: 2, pos: pos(2, 2) },
    ]);
  });

  it("seeds runtime creature order across layers with z1 actors before z2 actors", () => {
    const cells = createEmptyCells();
    const upperCells = createEmptyCells().map((cell) => ({
      ...cell,
      position: {
        ...cell.position,
        z: 2,
      },
    }));
    const chipPos = pos(1, 1);
    const lowerBugPos = pos(2, 1);
    const upperFireballPos = pos(3, 1);

    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[lowerBugPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east);
    upperCells[upperFireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.north);

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, lowerBugPos],
        layers: [
          { z: 1, cells, traps: [], cloners: [], creaturePositions: [chipPos, lowerBugPos], hintText: "" },
          { z: 2, cells: upperCells, traps: [], cloners: [], creaturePositions: [upperFireballPos], hintText: "" },
        ],
      }),
    );

    expect(
      state.internal.creatures.map((creature) => ({
        id: creature.id,
        pos: creature.pos,
        z: creature.z,
      })),
    ).toEqual([
      { id: MS_TILE.Bug, pos: lowerBugPos, z: 1 },
      { id: MS_TILE.Fireball, pos: upperFireballPos, z: 2 },
    ]);
  });

  it("seeds runtime creature order from creaturePositions instead of row-major cell order", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const earlyBugPos = pos(2, 1);
    const lateFireballPos = pos(10, 10);

    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[earlyBugPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east);
    cells[lateFireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.north);

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, lateFireballPos, earlyBugPos],
      }),
    );

    expect(
      state.internal.creatures.map((creature) => ({
        id: creature.id,
        pos: creature.pos,
      })),
    ).toEqual([
      { id: MS_TILE.Fireball, pos: lateFireballPos },
      { id: MS_TILE.Bug, pos: earlyBugPos },
    ]);
  });

  it("turns a z2 cloud into air when Chip exits it", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(1, 1);
    const eastPos = pos(2, 1);
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Cloud;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(eastPos);
    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.engine.map.layers?.[1]?.cells[chipPos]?.top.id).toBe(MS_TILE.Air);
  });

  it("uses same-layer trap connections when Chip presses a brown button on z2", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(14, 15);
    const buttonPos = pos(13, 15);
    const lowerTrapPos = pos(12, 13);
    const upperTrapPos = pos(12, 14);
    lower[buttonPos]!.top.id = MS_TILE.Button_Brown;
    lower[lowerTrapPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south);
    lower[lowerTrapPos]!.bottom.id = MS_TILE.Beartrap;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    upper[buttonPos]!.top.id = MS_TILE.Button_Brown;
    upper[upperTrapPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south);
    upper[upperTrapPos]!.bottom.id = MS_TILE.Beartrap;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells: lower,
          creaturePositions: [lowerTrapPos],
          layers: [
            {
              z: 1,
              cells: lower,
              traps: [{ from: buttonPos, to: lowerTrapPos, fromZ: 1, toZ: 1 }],
              cloners: [],
              creaturePositions: [lowerTrapPos],
              hintText: "",
            },
            {
              z: 2,
              cells: upper,
              traps: [{ from: buttonPos, to: upperTrapPos, fromZ: 2, toZ: 2 }],
              cloners: [],
              creaturePositions: [chipPos, upperTrapPos],
              hintText: "",
            },
          ],
        }),
      ),
      MS_DIRECTION.west,
    );

    expect(next.state.internal.chipZ).toBe(2);
    expect(next.state.internal.creatures.find((creature) => creature.pos === upperTrapPos && creature.z === 2)?.released).toBe(true);
    expect(next.state.internal.creatures.find((creature) => creature.pos === lowerTrapPos && creature.z === 1)?.released).toBe(false);
  });

  it("uses the active z-layer when Chip teleports on z2", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(13, 9);
    const entryTeleportPos = pos(14, 9);
    const lowerExitPos = pos(10, 9);
    const upperExitPos = pos(11, 9);
    lower[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    lower[lowerExitPos]!.top.id = MS_TILE.Teleport;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    upper[upperExitPos]!.top.id = MS_TILE.Teleport;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells: lower,
          creaturePositions: [],
          layers: [
            { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
            { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          ],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.internal.chipZ).toBe(2);
    expect(next.state.internal.chipPos).toBe(upperExitPos);
    expect(next.state.engine.map.cells[upperExitPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("keeps teeth targeting Chip by x/y even when they are on a different z-layer", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(10, 8);
    const teethPos = pos(10, 10);
    const wallPos = pos(10, 9);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upper[teethPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.east);
    upper[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [teethPos], hintText: "" },
        ],
      }),
    );

    for (let tick = 0; tick < 9; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const teeth = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Teeth && actor.position.z === 2);
    expect(teeth?.dir).toBe("north");
    expect(teeth?.position.pos).toBe(teethPos);
  });

  it("arms unsupported air immediately and drops Chip on the first floor-movement cadence", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(8, 8);
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.floorMovement).toBe("air");

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.floorMovement).toBe("air");

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.floorMovement).toBe("none");
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(session.state.engine.map.layers?.[1]?.cells[chipPos]?.top.id).toBe(MS_TILE.Air);
  });

  it("does not drop Chip from air when the immediately lower layer supports him", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(9, 8);
    lower[chipPos]!.top.id = MS_TILE.Wall;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.top.id).toBe(MS_TILE.Wall);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
  });

  it("drops Chip from air when the immediately lower layer is only an ice corner", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(9, 9);
    lower[chipPos]!.top.id = MS_TILE.IceWall_Northwest;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.bottom.id).toBe(MS_TILE.IceWall_Northwest);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
  });

  it("does not drop Chip from air when an elevator is directly below", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(10, 8);
    lower[chipPos]!.top.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.top.id).toBe(MS_TILE.Elevator);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("moves Chip upward from an elevator into air on the first floor tick", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(11, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.top.id).toBe(MS_TILE.Elevator);
  });

  it("lifts Chip through another elevator when a higher layer elevator is directly above", () => {
    const lower = createEmptyCells();
    const middle = createEmptyCellsAtZ(2);
    const upper = createEmptyCellsAtZ(3);
    const chipPos = pos(11, 9);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    middle[chipPos]!.top.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: middle, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 3, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    for (let tick = 0; tick < 6; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.chipZ).toBe(3);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(session.state.engine.map.layers?.[1]?.cells[chipPos]?.top.id).toBe(MS_TILE.Elevator);
  });

  it("denies an elevator rise into non-air terrain", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(12, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.layers?.[0]?.cells[chipPos]?.bottom.id).toBe(MS_TILE.Elevator);
    expect(session.state.engine.map.layers?.[1]?.cells[chipPos]?.top.id).toBe(MS_TILE.Wall);
  });

  it("treats a blocked elevator as ordinary floor for Chip", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(12, 8);
    const eastPos = pos(13, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(eastPos);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("treats supported air as ordinary floor for Chip", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(10, 8);
    const eastPos = pos(11, 8);
    lower[chipPos]!.top.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Air;
    upper[eastPos]!.top.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(eastPos);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("arms force-floor movement after an elevator rise onto a force floor", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(13, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.floorMovement).toBe("slide");
    expect(session.state.internal.floorMovementDir).toBe(MS_DIRECTION.south);
  });

  it("completes the level after an elevator rise into an exit", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(14, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Exit;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.completed).toBe(true);
    expect(session.state.engine.status).toBe("completed");
  });

  it("pushes a block on the upper layer before rising into its elevator destination", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(15, 8);
    const pushedBlockPos = pos(16, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[chipPos]!.bottom.id = MS_TILE.Elevator;
    upper[chipPos]!.top.id = MS_TILE.Block_Static;
    upper[chipPos]!.bottom.id = MS_TILE.Air;
    upper[pushedBlockPos]!.top.id = MS_TILE.Empty;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(2);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.layers?.[1]?.cells[pushedBlockPos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("raises a tracked block from an elevator into air on the first non-chip floor tick", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(16, 8);
    lower[blockPos]!.top.id = MS_TILE.Block_Static;
    lower[blockPos]!.bottom.id = MS_TILE.Elevator;
    upper[blockPos]!.top.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.Elevator);
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks.find((block) => !block.hidden && block.pos === blockPos)?.z).toBe(2);
  });

  it("arms block force-floor movement after an elevator rise onto a force floor", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(17, 8);
    lower[blockPos]!.top.id = MS_TILE.Block_Static;
    lower[blockPos]!.bottom.id = MS_TILE.Elevator;
    upper[blockPos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden && entry.pos === blockPos);
    expect(block?.z).toBe(2);
    expect(block?.floorMovement).toBe("slide");
    expect(block?.floorMovementDir).toBe(MS_DIRECTION.south);
  });

  it("blocks a non-player elevator rise into another non-player occupant", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const creaturePos = pos(18, 8);
    lower[creaturePos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east);
    lower[creaturePos]!.bottom.id = MS_TILE.Elevator;
    upper[creaturePos]!.top.id = MS_TILE.Block_Static;
    upper[creaturePos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [creaturePos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [creaturePos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [creaturePos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bug = session.state.internal.creatures.find((entry) => !entry.hidden && entry.id === MS_TILE.Bug);
    expect(bug?.z).toBe(1);
    expect(session.state.engine.map.layers?.[1]?.cells[creaturePos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("kills Chip when a block rises into the player's elevator destination", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(19, 8);
    lower[blockPos]!.top.id = MS_TILE.Block_Static;
    lower[blockPos]!.bottom.id = MS_TILE.Elevator;
    upper[blockPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [blockPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipStatus).toBe("collided");
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks.find((block) => !block.hidden && block.pos === blockPos)?.z).toBe(2);
  });

  it("drops a tracked block from unsupported air into water on the first non-chip floor tick", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(11, 8);
    lower[blockPos]!.top.id = MS_TILE.Water;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.Dirt);
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Air);
    expect(session.state.internal.blocks.find((block) => block.pos === blockPos && (block.z ?? 1) === 2)?.hidden).toBe(true);
    expect((session.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)) !== 0).toBe(true);
  });

  it("does not drop a tracked block from air when another non-player below supports it", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(12, 8);
    lower[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden);
    expect(block?.z).toBe(2);
    expect(block?.pos).toBe(blockPos);
    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("keeps a non-player supported over a real blue wall without normalizing it", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(13, 8);
    lower[blockPos]!.top.id = MS_TILE.BlueWall_Real;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden);
    expect(block?.z).toBe(2);
    expect(block?.pos).toBe(blockPos);
    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.BlueWall_Real);
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.BlueWall_Real);
  });

  it("keeps a non-player supported over a fake blue wall", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(14, 8);
    lower[blockPos]!.top.id = MS_TILE.BlueWall_Fake;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden);
    expect(block?.z).toBe(2);
    expect(block?.pos).toBe(blockPos);
    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.BlueWall_Fake);
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.BlueWall_Fake);
  });

  it("drops a non-player from unsupported air onto Chip and collides on landing", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const sharedPos = pos(13, 8);
    lower[sharedPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upper[sharedPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    upper[sharedPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [sharedPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [sharedPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [sharedPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bug = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug);
    expect(session.state.internal.chipStatus).toBe("collided");
    expect(bug?.z).toBe(1);
    expect(bug?.pos).toBe(sharedPos);
    expect(session.state.engine.map.cells[sharedPos]?.top.id).toBe(msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west));
  });

  it("arms and applies force-floor movement when teeth fall from unsupported air onto a slide floor", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(2, 2);
    const teethPos = pos(13, 8);
    const southPos = pos(13, 9);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    lower[teethPos]!.top.id = MS_TILE.Slide_South;
    upper[teethPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.west);
    upper[teethPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [teethPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const teethAfterLanding = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(teethAfterLanding?.z).toBe(1);
    expect(teethAfterLanding?.pos).toBe(teethPos);
    expect(teethAfterLanding?.floorMovement).toBe("slide");
    expect(teethAfterLanding?.floorMovementDir).toBe(MS_DIRECTION.south);

    session = advanceMsTicksForTest(session, 2);

    const carriedTeeth = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(carriedTeeth?.z).toBe(1);
    expect(carriedTeeth?.pos).toBe(southPos);
  });

  it("keeps slide movement armed when teeth walk onto unsupported air and land on a slide floor", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(2, 2);
    const airPos = pos(13, 8);
    const startPos = pos(14, 8);
    const southPos = pos(13, 9);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    lower[airPos]!.top.id = MS_TILE.Slide_South;
    upper[airPos]!.top.id = MS_TILE.Air;
    upper[startPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.west);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [startPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsTicksForTest(session, 9);

    const teethAfterLanding = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(teethAfterLanding?.z).toBe(1);
    expect(teethAfterLanding?.pos).toBe(airPos);
    expect(teethAfterLanding?.floorMovement).toBe("slide");
    expect(teethAfterLanding?.floorMovementDir).toBe(MS_DIRECTION.south);

    session = advanceMsTicksForTest(session, 2);

    const carriedTeeth = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(carriedTeeth?.z).toBe(1);
    expect(carriedTeeth?.pos).toBe(southPos);
  });

  it("drops a non-player after Chip opens a supporting green door beneath it", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(12, 8);
    const sharedPos = pos(13, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[sharedPos]!.top.id = MS_TILE.Door_Green;
    upper[sharedPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    upper[sharedPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [sharedPos], hintText: "" },
        ],
      }),
    );
    session.state.engine.inventory.keys[3] = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(sharedPos);
    expect(session.state.engine.inventory.keys[3]).toBe(1);
    expect(session.state.engine.map.layers?.[0]?.cells[sharedPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bug = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug);
    expect(session.state.internal.chipStatus).toBe("collided");
    expect(bug?.z).toBe(1);
    expect(bug?.pos).toBe(sharedPos);
  });

  it("drops a non-player after Chip opens a supporting socket beneath it", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(14, 8);
    const sharedPos = pos(15, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[sharedPos]!.top.id = MS_TILE.Socket;
    upper[sharedPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    upper[sharedPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        chipsNeeded: 0,
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [sharedPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(sharedPos);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.SocketOpened)).not.toBe(0);
    expect(session.state.engine.map.layers?.[0]?.cells[sharedPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bug = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug);
    expect(session.state.internal.chipStatus).toBe("collided");
    expect(bug?.z).toBe(1);
    expect(bug?.pos).toBe(sharedPos);
  });

  it("collects a top-layer key when Chip falls from unsupported air", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(14, 8);
    lower[chipPos]!.top.id = MS_TILE.Key_Yellow;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.inventory.keys[2]).toBe(1);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[chipPos]?.bottom.id).toBe(MS_TILE.Empty);
  });

  it("does not duplicate Chip tiles when he falls onto a key and keeps moving", () => {
    const chipPos = pos(14, 8);
    const nextPos = pos(15, 8);
    const runScenario = (inputs: number[]) => {
      const lower = createEmptyCells();
      const upper = createEmptyCellsAtZ(2);
      lower[chipPos]!.top.id = MS_TILE.Key_Yellow;
      lower[nextPos]!.top.id = MS_TILE.Empty;
      upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
      upper[chipPos]!.bottom.id = MS_TILE.Air;
      upper[nextPos]!.top.id = MS_TILE.Empty;

      let session = createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells: lower,
          creaturePositions: [],
          layers: [
            { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
            { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          ],
        }),
      );

      for (const input of inputs) {
        session = advanceMsInteractiveSession(session, input);
      }

      const chipLikeTiles = (session.state.engine.map.layers ?? [{ z: 1, cells: session.state.engine.map.cells }])
        .flatMap((layer) => layer.cells)
        .filter((cell) => {
          const topBase = msCreatureId(cell.top.id);
          const bottomBase = msCreatureId(cell.bottom.id);
          return (
            topBase === MS_TILE.Chip ||
            topBase === MS_TILE.Swimming_Chip ||
            bottomBase === MS_TILE.Chip ||
            bottomBase === MS_TILE.Swimming_Chip
          );
        });

      return { session, chipLikeTiles };
    };

    const scenarios = [
      [MS_DIRECTION.none, MS_DIRECTION.none, MS_DIRECTION.none, MS_DIRECTION.east],
      [MS_DIRECTION.none, MS_DIRECTION.none, MS_DIRECTION.east],
    ];

    for (const inputs of scenarios) {
      const { session, chipLikeTiles } = runScenario(inputs);
      expect(chipLikeTiles).toHaveLength(1);
      expect(session.state.internal.chipPos).toBe(nextPos);
      expect(chipLikeTiles[0]?.position.pos).toBe(session.state.internal.chipPos);
      expect(chipLikeTiles[0]?.position.z ?? 1).toBe(session.state.internal.chipZ ?? 1);
      expect(session.state.engine.map.cells[nextPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    }
  });

  it("does not arm ice movement when Chip falls from unsupported air onto ice", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(15, 8);
    lower[chipPos]!.top.id = MS_TILE.Ice;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.floorMovement).toBe("none");
    expect(session.state.internal.floorMovementDir).toBe(MS_DIRECTION.none);
  });

  it("arms force-floor movement when Chip falls from unsupported air onto a force floor", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(16, 8);
    lower[chipPos]!.top.id = MS_TILE.Slide_South;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.floorMovement).toBe("slide");
    expect(session.state.internal.floorMovementDir).toBe(MS_DIRECTION.south);
  });

  it("bombs Chip when he falls from unsupported air onto a bomb", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(16, 9);
    lower[chipPos]!.top.id = MS_TILE.Bomb;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.chipStatus).toBe("bombed");
    expect((session.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)) !== 0).toBe(true);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Bombed_Chip);
  });

  it("keeps a pickup under a block when the block falls from unsupported air", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(17, 8);
    lower[blockPos]!.top.id = MS_TILE.Key_Red;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden);
    expect(block?.z).toBe(1);
    expect(block?.pos).toBe(blockPos);
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[blockPos]?.bottom.id).toBe(MS_TILE.Key_Red);
  });

  it("seeds Chip's runtime direction from the lower tile when Chip starts on the top layer", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[chipPos]!.bottom.id = MS_TILE.Empty;

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    expect(state.internal.chipPos).toBe(chipPos);
    expect(state.internal.chipDir).toBe(MS_DIRECTION.west);
  });

  it("keeps replay lastMove latched across a blocked movement cycle", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[pos(11, 10)]!.top.id = MS_TILE.Wall;

    const level = createLevel({
      cells,
      creaturePositions: [chipPos],
    });
    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTrace(createRequest(), level, replay, 5);

    expect(trace.steps.slice(0, 4).map((step) => step.lastMove)).toEqual(["east", "east", "east", "east"]);
    expect(trace.steps[4]?.lastMove).toBe("none");
  });

  it("processes the last pending move before applying the saved-time deadline", () => {
    const cells = createEmptyCells();
    cells[33]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[34]!.top.id = MS_TILE.Exit;
    const level = createLevel({ cells, timeLimitTicks: 0 });
    const replay = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 1,
      bestTimeTicks: 0,
      moves: [{ when: 80, dir: MS_DIRECTION.east }],
    };
    const request = createRequest();
    let session = createMsReplaySession(request, level, replay);
    for (let tick = 0; tick <= 80; tick++) session = advanceMsInteractiveSession(session, 0);
    expect(session.state.engine.status).toBe("completed");
    expect(session.state.engine.replay.cursor).toBe(1);
    for (const run of [runMsReplayTrace, runMsReplayTraceDebug]) {
      const trace = run(request, level, replay, 85);
      expect(trace.result).toMatchObject({ status: "completed", finalTick: 80 });
    }
  });

  it("fails a replay immediately after its recorded best time expires with no remaining moves", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    const replay = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [],
      bestTimeTicks: 0,
    } satisfies ReplaySolutionPayload & { bestTimeTicks: number };

    const trace = runMsReplayTrace(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      5,
    );

    expect(trace.steps.map((step) => step.status)).toEqual(["playing", "playing", "failed"]);
    expect(trace.result).toMatchObject({
      status: "failed",
      finalTick: 2,
      stepCount: 3,
    });
  });

  it("emits no debug phases on the replay-deadline failure tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    const replay = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [],
      bestTimeTicks: 0,
    } satisfies ReplaySolutionPayload & { bestTimeTicks: number };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      5,
    );

    expect(trace.steps[2]).toMatchObject({
      status: "failed",
      currentTime: 2,
    });
    expect(trace.steps[2]?.phases).toEqual([]);
  });

  it("initializes tracked blocks from creature positions when the map cell is Block_Static", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const trackedBlockPos = pos(12, 10);
    const untrackedBlockPos = pos(13, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[trackedBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[trackedBlockPos]!.bottom.id = MS_TILE.Button_Brown;
    cells[untrackedBlockPos]!.top.id = MS_TILE.Block_Static;

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [trackedBlockPos],
      }),
    );

    expect(state.internal.blocks).toHaveLength(1);
    expect(state.internal.blocks[0]).toMatchObject({
      pos: trackedBlockPos,
      dir: MS_DIRECTION.none,
      hidden: false,
      released: false,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("initializes tracked ice blocks with their species id from creature positions", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const trackedBlockPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[trackedBlockPos]!.top.id = MS_TILE.IceBlock_Static;

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [trackedBlockPos],
      }),
    );

    expect(state.internal.blocks).toHaveLength(1);
    expect(state.internal.blocks[0]).toMatchObject({
      id: MS_TILE.IceBlock,
      pos: trackedBlockPos,
      dir: MS_DIRECTION.none,
      hidden: false,
    });
  });

  it("advances a red-button block source even when the cloner target is not a clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const buttonPos = pos(3, 2);
    const sourcePos = pos(13, 10);
    const nextPos = pos(14, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[buttonPos]!.top.id = MS_TILE.Button_Red;
    cells[sourcePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.east);
    cells[sourcePos]!.bottom.id = MS_TILE.Ice;
    cells[nextPos]!.top.id = MS_TILE.Empty;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: buttonPos, to: sourcePos }],
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 4; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[sourcePos]?.top.id).toBe(MS_TILE.Ice);
    expect(session.state.engine.map.cells[nextPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pos: nextPos,
          dir: MS_DIRECTION.east,
          hidden: false,
        }),
      ]),
    );
  });

  it("records post-chip-input after currentInput is cleared for debug traces", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[chipPos]!.bottom.id = MS_TILE.Empty;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      1,
    );

    const postChipInput = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-input");

    expect(postChipInput?.currentInput).toBe("none");
    expect(postChipInput?.currentInputCode).toBe(MS_DIRECTION.none);
    expect(postChipInput?.activeCreatures[0]?.dir).toBe("west");
    expect(postChipInput?.activeCreatures[0]?.tdir).toBe("east");
  });

  it("keeps raw replay mouse-goal commands in debug input and lastMove state", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: relativeMouseMoveCode(chipPos, targetPos) }],
    };
    const mouseCode = relativeMouseMoveCode(chipPos, targetPos);

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      1,
    );
    expect(trace.steps[0]?.inputCode).toBe(mouseCode);
    expect(trace.steps[0]?.phases[0]?.currentInputCode).toBe(mouseCode);
    expect(trace.steps[0]?.chip?.position.pos).toBe(chipPos);
  });

  it("advances a manual absolute mouse-goal through legacy preserve polls", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    const afterClick = advanceMsInteractiveSession(session, absoluteMouseMoveCode(targetPos));
    const afterPreserve1 = advanceMsInteractiveSession(afterClick, GAME_INPUT_CODES.preserve);
    const afterPreserve2 = advanceMsInteractiveSession(afterPreserve1, GAME_INPUT_CODES.preserve);

    expect(afterClick.state.internal.goalPos).toBe(targetPos);
    expect(afterPreserve1.state.internal.goalPos).toBe(targetPos);
    expect(afterPreserve2.state.internal.chipPos).toBe(targetPos);
    expect(afterPreserve2.recordedMoves).toEqual([
      { when: 0, dir: relativeMouseMoveCode(chipPos, targetPos), modifierMask: 0 },
    ]);
  });

  it("records each direct manual absolute mouse retarget on the tick it is consumed", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const eastTargetPos = pos(11, 10);
    const westTargetPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    session = advanceMsInteractiveSession(session, absoluteMouseMoveCode(eastTargetPos));
    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.preserve);
    session = advanceMsInteractiveSession(session, absoluteMouseMoveCode(westTargetPos));
    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.none);

    expect(session.recordedMoves).toEqual([
      { when: 0, dir: relativeMouseMoveCode(chipPos, eastTargetPos), modifierMask: 0 },
      { when: 2, dir: relativeMouseMoveCode(chipPos, westTargetPos), modifierMask: 0 },
    ]);
  });

  it("records a keyboard override after a mouse-goal on the consumed tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    session = advanceMsInteractiveSession(session, absoluteMouseMoveCode(targetPos));
    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.preserve);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);
    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.none);

    expect(session.recordedMoves).toEqual([
      { when: 0, dir: relativeMouseMoveCode(chipPos, targetPos), modifierMask: 0 },
      { when: 2, dir: MS_DIRECTION.west, modifierMask: 0 },
    ]);
  });

  it("moves Chip toward a replay mouse-goal on step-two cadence", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: relativeMouseMoveCode(chipPos, targetPos) }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      3,
    );

    expect(trace.steps[0]?.chip?.position.pos).toBe(chipPos);
    expect(trace.steps[2]?.chip?.position.pos).toBe(targetPos);
    expect(trace.steps[2]?.phases[6]?.goalPos).toBe(-1);
  });

  it("clears replay mouse-goal lastMove on the tick after the input is recorded", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: relativeMouseMoveCode(chipPos, targetPos) }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      2,
    );

    expect(trace.steps[0]?.lastMoveCode).toBe(relativeMouseMoveCode(chipPos, targetPos));
    expect(trace.steps[1]?.lastMove).toBe("none");
  });

  it("records a direct replay move on the tick it is applied even after Chip has moved", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[targetPos]!.top.id = MS_TILE.Empty;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 1, dir: MS_DIRECTION.north }],
    };

    const trace = runMsReplayTrace(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      2,
    );

    expect(trace.steps[1]?.inputCode).toBe(MS_DIRECTION.north);
    expect(trace.steps[1]?.lastMove).toBe("north");
  });

  it("keeps the current replay move as lastMove on the completion tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const exitPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[exitPos]!.top.id = MS_TILE.Exit;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.south }],
    };

    const trace = runMsReplayTrace(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      1,
    );

    expect(trace.steps[0]?.status).toBe("completed");
    expect(trace.steps[0]?.lastMove).toBe("south");
  });

  it("keeps a replay mouse-goal lastMove while the goal is still active after Chip has moved", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const goalPos = pos(8, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);

    const session = createMsReplaySession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      {
        flags: 0,
        randomSlideDirection: MS_DIRECTION.north,
        stepping: 0,
        randomSeed: 123456789,
        moves: [],
      },
    );
    const mouseCode = relativeMouseMoveCode(chipPos, goalPos);
    session.state.engine.lastMove = { code: mouseCode, name: `cmd-${mouseCode}` };
    session.state.internal.goalPos = goalPos;
    session.state.internal.chipHasMoved = true;
    session.state.engine.timer.currentTime = 1;
    session.state.engine.timer.tick = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.engine.lastMove).toEqual({ code: mouseCode, name: `cmd-${mouseCode}` });
  });

  it("keeps the previous replay lastMove when Chip already moved and a direct input arrives without a goal", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);

    const session = createMsReplaySession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      {
        flags: 0,
        randomSlideDirection: MS_DIRECTION.north,
        stepping: 0,
        randomSeed: 123456789,
        moves: [{ when: 2, dir: MS_DIRECTION.east }],
      },
    );
    session.state.engine.lastMove = { code: MS_DIRECTION.west, name: "west" };
    session.state.internal.goalPos = -1;
    session.state.internal.chipHasMoved = true;
    session.state.engine.timer.currentTime = 1;
    session.state.engine.timer.tick = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.engine.lastMove).toEqual({ code: MS_DIRECTION.west, name: "west" });
  });

  it("keeps the previous replay lastMove when Chip completes during floor movement before chip input", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 2);
    const exitPos = pos(1, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[chipPos]!.bottom.id = MS_TILE.Empty;
    cells[exitPos]!.top.id = MS_TILE.Empty;
    cells[exitPos]!.bottom.id = MS_TILE.Exit;

    const session = createMsReplaySession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      {
        flags: 0,
        randomSlideDirection: MS_DIRECTION.north,
        stepping: 0,
        randomSeed: 123456789,
        moves: [{ when: 2, dir: MS_DIRECTION.north }],
      },
    );
    session.state.engine.lastMove = { code: MS_DIRECTION.west, name: "west" };
    session.state.internal.floorMovement = "slide";
    session.state.internal.floorMovementDir = MS_DIRECTION.north;
    session.state.internal.lastSlipDir = MS_DIRECTION.north;
    session.state.internal.chipDir = MS_DIRECTION.north;
    session.state.engine.timer.currentTime = 1;
    session.state.engine.timer.tick = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.engine.status).toBe("completed");
    expect(next.state.engine.lastMove).toEqual({ code: MS_DIRECTION.west, name: "west" });
  });

  it("keeps deferred WaterSplash when Chip completes by pushing a block into water on an exit tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const exitPos = pos(1, 2);
    const waterPos = pos(0, 2);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[exitPos]!.top.id = MS_TILE.Block_Static;
    cells[exitPos]!.bottom.id = MS_TILE.Exit;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [exitPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.west);

    expect(next.state.engine.status).toBe("completed");
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.ChipWins)).not.toBe(0);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).not.toBe(0);
  });

  it("applies native non-existence hazard checks when a tracked creature is no longer on the map", () => {
    const cells = createEmptyCells();
    const chipPos = pos(5, 5);
    const fireballPos = pos(0, 0);
    const firePos = pos(1, 0);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[firePos]!.top.id = MS_TILE.Fire;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.engine.timer.currentTime = 7;
    session.state.engine.timer.tick = 7;
    session.state.engine.map.cells[fireballPos]!.top.id = MS_TILE.Empty;
    session.state.engine.map.cells[firePos]!.top.id = MS_TILE.Fire;
    session.state.internal.creatures = [
      {
        serial: 1,
        id: MS_TILE.Fireball,
        dir: MS_DIRECTION.north,
        tdir: MS_DIRECTION.none,
        pos: fireballPos,
        hidden: false,
        moving: 0,
        frame: 0,
        cloning: false,
        released: false,
        turning: false,
        hasMoved: false,
        floorMovement: "none",
        floorMovementDir: MS_DIRECTION.none,
        sliding: false,
      },
    ];
    session.state.internal.creatureIndexBySerial = new Map([[1, 0]]);

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    const creature = next.state.internal.creatures[0]!;

    expect(creature.dir).toBe(MS_DIRECTION.east);
    expect(creature.hidden).toBe(true);
    expect(creature.pos).toBe(fireballPos);
    expect(next.state.engine.map.cells[fireballPos]!.top.id).toBe(MS_TILE.Empty);
    expect(next.state.engine.map.cells[firePos]!.top.id).toBe(MS_TILE.Fire);
  });

  it("clears a replay mouse goal as soon as Chip lands on the target slide tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const targetPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[targetPos]!.top.id = MS_TILE.Slide_North;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: relativeMouseMoveCode(chipPos, targetPos) }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      3,
    );

    expect(trace.steps[2]?.phases[6]?.goalPos).toBe(-1);
    expect(trace.steps[2]?.phases[6]?.chipFloor.movementMode).toBe("slide");
    expect(trace.steps[2]?.phases[6]?.slipList[0]?.creature?.position.pos).toBe(targetPos);
  });

  it("rechecks a pushed block probe before choosing a replay mouse-goal direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(14, 20);
    const targetPos = pos(13, 18);
    const blockPos = pos(14, 19);
    const blockLandingPos = pos(14, 18);
    const westPos = pos(13, 20);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.BlueWall_Real;
    cells[westPos]!.top.id = MS_TILE.ICChip;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: relativeMouseMoveCode(chipPos, targetPos) }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      3,
    );

    expect(trace.steps[2]?.phases[6]?.activeCreatures[0]?.tdir).toBe("west");
    expect(trace.steps[2]?.chip?.position.pos).toBe(westPos);
    expect(trace.steps[2]?.chipsNeeded).toBe(0);
    expect(trace.steps[2]?.phases[6]?.blocks[0]?.position.pos).toBe(blockLandingPos);
  });

  it("records a creature-movement debug phase on even ticks", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      3,
    );

    const stepTwoPhases = trace.steps[2]?.phases.map((phase) => phase.phase);

    expect(stepTwoPhases).toContain("post-creature-movement");
    expect(stepTwoPhases?.indexOf("post-creature-movement")).toBeLessThan(stepTwoPhases?.indexOf("post-chip-floor-movement") ?? -1);
  });

  it("keeps a non-Chip creature on a slide floor in slip state until it successfully floor-moves", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(10, 10);
    const slidePos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[slidePos]!.top.id = MS_TILE.Slide_West;

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos],
      }),
      {
        flags: 0,
        randomSlideDirection: MS_DIRECTION.north,
        stepping: 0,
        randomSeed: 123456789,
        moves: [],
      },
      5,
    );

    const postCreatureMovement = trace.steps[4]?.phases.find((phase) => phase.phase === "post-creature-movement");
    const ball = postCreatureMovement?.activeCreatures.find((actor) => actor.id === MS_TILE.Ball);

    expect(ball?.state).toBe(0x10);
    expect(ball?.stateFlags).toContain("slip");
    expect(ball?.stateFlags).not.toContain("slide");
    expect(ball?.floor.movementMode).toBe("slide");
  });

  it("does not move ordinary creatures on step 2, but does on step 4", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const fireballPos = pos(19, 12);
    const gliderPos = pos(9, 14);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[gliderPos]!.top.id = msCreatureTile(MS_TILE.Glider, MS_DIRECTION.south);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.south }],
    };

    const trace = runMsReplayTrace(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos, gliderPos],
      }),
      replay,
      5,
    );

    const fireballAtStep2 = trace.steps[2]?.creatures.find((actor) => actor.id === MS_TILE.Fireball);
    const gliderAtStep2 = trace.steps[2]?.creatures.find((actor) => actor.id === MS_TILE.Glider);
    const fireballAtStep4 = trace.steps[4]?.creatures.find((actor) => actor.id === MS_TILE.Fireball);
    const gliderAtStep4 = trace.steps[4]?.creatures.find((actor) => actor.id === MS_TILE.Glider);

    expect(fireballAtStep2?.position.pos).toBe(fireballPos);
    expect(gliderAtStep2?.position.pos).toBe(gliderPos);
    expect(fireballAtStep4?.position.pos).toBe(fireballPos + 1);
    expect(gliderAtStep4?.position.pos).toBe(gliderPos + MS_GRID_WIDTH);
  });

  it("keeps turning tanks rendered in their turning pose on step 6", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const tankPos = pos(12, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.north);

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );
    session.state.engine.timer.tick = 5;
    session.state.engine.timer.currentTime = 5;
    session.state.internal.creatures[0]!.dir = MS_DIRECTION.west;
    session.state.internal.creatures[0]!.turning = true;
    session.state.internal.creatures[0]!.hasMoved = true;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.engine.map.cells[tankPos]?.top.id).toBe(msCreatureTile(MS_TILE.Tank, MS_DIRECTION.north));
    expect(next.state.internal.creatures[0]).toMatchObject({
      dir: MS_DIRECTION.west,
      turning: true,
      hasMoved: true,
    });
  });

  it("keeps a blocked bug's preferred tdir on step 4", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const bugPos = pos(20, 20);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[bugPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    cells[pos(19, 20)]!.top.id = MS_TILE.Wall;
    cells[pos(20, 19)]!.top.id = MS_TILE.Wall;
    cells[pos(20, 21)]!.top.id = MS_TILE.Wall;
    cells[pos(21, 20)]!.top.id = MS_TILE.Wall;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bugPos],
      }),
      replay,
      5,
    );

    const postCreatureMovement = trace.steps[4]?.phases.find((phase) => phase.phase === "post-creature-movement");
    const bug = postCreatureMovement?.activeCreatures.find((actor) => actor.id === MS_TILE.Bug);

    expect(bug?.dir).toBe("west");
    expect(bug?.tdir).toBe("west");
  });

  it("preserves controllerDir through post-initial-housekeeping on step 6", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const bugPos = pos(20, 20);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[bugPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bugPos],
      }),
      replay,
      7,
    );

    const stepFourPostCreature = trace.steps[4]?.phases.find((phase) => phase.phase === "post-creature-movement");
    const stepSixHousekeeping = trace.steps[6]?.phases.find((phase) => phase.phase === "post-initial-housekeeping");

    expect(stepFourPostCreature?.controllerDir).toBe("north");
    expect(stepSixHousekeeping?.controllerDir).toBe("north");
  });

  it("does not invent a slide slipDir in post-chip-movement when Chip was not forced that tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_West;
    cells[pos(9, 10)]!.top.id = MS_TILE.Slide_West;
    cells[pos(8, 10)]!.top.id = MS_TILE.Slide_West;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 4, dir: MS_DIRECTION.north }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      replay,
      5,
    );

    const postChipMovement = trace.steps[4]?.phases.find((phase) => phase.phase === "post-chip-movement");

    expect(postChipMovement?.activeCreatures[0]?.floor.movementMode).toBe("none");
    expect(postChipMovement?.activeCreatures[0]?.floor.slipDir).toBe("none");
  });

  it("clears carried slide slipDir in post-chip-movement after a same-tick manual move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_West;
    cells[pos(9, 10)]!.top.id = MS_TILE.Empty;
    cells[pos(9, 10)]!.bottom.id = MS_TILE.Empty;
    cells[pos(9, 9)]!.top.id = MS_TILE.Empty;
    cells[pos(9, 9)]!.bottom.id = MS_TILE.Empty;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.north }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      replay,
      3,
    );

    const postChipMovement = trace.steps[2]?.phases.find((phase) => phase.phase === "post-chip-movement");

    expect(postChipMovement?.activeCreatures[0]?.floor.movementMode).toBe("none");
    expect(postChipMovement?.activeCreatures[0]?.floor.slipDir).toBe("none");
    expect(trace.steps[2]?.chip?.dir).toBe("north");
  });

  it("carries slide slipDir through post-chip-movement after an odd-tick manual move off a slide", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const firstSlidePos = pos(11, 10);
    const secondSlidePos = pos(12, 10);
    const exitPos = pos(12, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[firstSlidePos]!.top.id = MS_TILE.Slide_East;
    cells[secondSlidePos]!.top.id = MS_TILE.Slide_East;
    cells[exitPos]!.top.id = MS_TILE.Empty;
    cells[exitPos]!.bottom.id = MS_TILE.Empty;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [
        { when: 0, dir: MS_DIRECTION.east },
        { when: 2, dir: MS_DIRECTION.north },
      ],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      replay,
      3,
    );

    const postChipInput = trace.steps[2]?.phases.find((phase) => phase.phase === "post-chip-input");
    const postChipMovement = trace.steps[2]?.phases.find((phase) => phase.phase === "post-chip-movement");
    const postCloneRelease = trace.steps[2]?.phases.find((phase) => phase.phase === "post-clone-release");

    expect(postChipInput?.chipFloor.movementMode).toBe("slide");
    expect(postChipInput?.chipFloor.slipDir).toBe("east");
    expect(postChipMovement?.chipFloor.movementMode).toBe("none");
    expect(postChipMovement?.chipFloor.slipDir).toBe("east");
    expect(postChipMovement?.slipList).toHaveLength(1);
    expect(postCloneRelease?.chipFloor.slipDir).toBe("none");
    expect(postCloneRelease?.slipList).toHaveLength(0);
  });

  it("resolves deferred block-pushed button effects before post-chip-movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(10, 11);
    const brownButtonPos = pos(10, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[brownButtonPos]!.top.id = MS_TILE.Button_Brown;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.south }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      replay,
      1,
    );

    const postChipMovement = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-movement");

    expect((postChipMovement?.soundEffects ?? 0) & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(postChipMovement?.boardFlags).toEqual([]);
  });

  it("clears turning and updates the tile before a blocked step-8 creature attempt", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const tankPos = pos(12, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.north);
    cells[pos(11, 12)]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );
    session.state.engine.timer.tick = 7;
    session.state.engine.timer.currentTime = 7;
    session.state.internal.creatures[0]!.dir = MS_DIRECTION.west;
    session.state.internal.creatures[0]!.turning = true;
    session.state.internal.creatures[0]!.hasMoved = true;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.internal.creatures[0]).toMatchObject({
      dir: MS_DIRECTION.west,
      turning: false,
      hasMoved: true,
    });
    expect(next.state.engine.map.cells[tankPos]?.top.id).toBe(msCreatureTile(MS_TILE.Tank, MS_DIRECTION.west));
  });

  it("keeps has-moved through housekeeping and clears it during choose on every fourth tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [
        { when: 0, dir: MS_DIRECTION.east },
        { when: 4, dir: MS_DIRECTION.south },
      ],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      5,
    );

    const stepFour = trace.steps[4];
    const housekeeping = stepFour?.phases.find((phase) => phase.phase === "post-initial-housekeeping");
    const postChipInput = stepFour?.phases.find((phase) => phase.phase === "post-chip-input");

    expect(housekeeping?.activeCreatures[0]?.stateFlags).toContain("has-moved");
    expect(postChipInput?.activeCreatures[0]?.stateFlags).not.toContain("has-moved");
    expect(postChipInput?.activeCreatures[0]?.tdir).toBe("south");
    expect(postChipInput?.lastMove).toBe("south");
    expect(stepFour?.lastMove).toBe("south");
  });

  it("does not allow chipsNeeded to go negative when collecting an extra computer chip", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const chipTarget = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipTarget]!.top.id = MS_TILE.ICChip;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        chipsNeeded: 0,
        creaturePositions: [chipPos],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.inventory.chipsNeeded).toBe(0);
    expect(next.state.engine.map.cells[chipTarget]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("does not play ButtonPushed or turn tanks when Chip opens a socket covering a blue button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const socketPos = pos(3, 2);
    const tankPos = pos(8, 8);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[socketPos]!.top.id = MS_TILE.Socket;
    cells[socketPos]!.bottom.id = MS_TILE.Button_Blue;
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.east);

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.SocketOpened)).not.toBe(0);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).toBe(0);
    expect(next.state.engine.actors.find((actor) => actor.id === MS_TILE.Tank)?.dir).toBe("east");
    expect(next.state.engine.map.cells[socketPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.engine.map.cells[socketPos]?.bottom.id).toBe(MS_TILE.Button_Blue);
  });

  it("toggles switch walls across z-layers when Chip presses a green button", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(2, 2);
    const buttonPos = pos(3, 2);
    const switchWallPos = pos(7, 7);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[buttonPos]!.top.id = MS_TILE.Button_Green;
    upper[switchWallPos]!.top.id = MS_TILE.SwitchWall_Closed;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells: lower,
          creaturePositions: [chipPos],
          layers: [
            { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
            { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          ],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.engine.map.layers?.[1]?.cells[switchWallPos]?.top.id).toBe(MS_TILE.SwitchWall_Open);
  });

  it("reverses tanks across z-layers when Chip presses a blue button", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(2, 2);
    const buttonPos = pos(3, 2);
    const tankPos = pos(8, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[buttonPos]!.top.id = MS_TILE.Button_Blue;
    upper[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.east);

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells: lower,
          creaturePositions: [chipPos],
          layers: [
            { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
            { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [tankPos], hintText: "" },
          ],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.internal.creatures.find((creature) => creature.id === MS_TILE.Tank)).toMatchObject({
      dir: MS_DIRECTION.west,
      turning: true,
      hasMoved: true,
    });
  });

  it("makes fireballs explode bombs", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(10, 10);
    const bombPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos],
      }),
    );
    let next = session;
    for (let tick = 0; tick < 5; tick += 1) {
      next = advanceMsInteractiveSession(next, MS_DIRECTION.none);
    }

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
    expect(next.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
    expect(next.state.engine.map.cells[bombPos]?.bottom.id).toBe(MS_TILE.Empty);
    expect(next.state.engine.actors.some((actor) => actor.id === MS_TILE.Fireball)).toBe(false);
  });

  it("plays WaterSplash when a teleport exit pushes a block into water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const startTeleportPos = pos(10, 11);
    const exitTeleportPos = pos(5, 5);
    const blockPos = pos(5, 6);
    const waterPos = pos(5, 7);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[startTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[exitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.Teleporting)).not.toBe(0);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).not.toBe(0);
    expect(next.state.engine.map.cells[exitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(next.state.engine.map.cells[exitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Empty);
    expect(next.state.engine.map.cells[waterPos]?.top.id).toBe(MS_TILE.Dirt);
  });

  it("plays BombExplodes when a teleport exit pushes a block into a bomb", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const startTeleportPos = pos(10, 11);
    const exitTeleportPos = pos(5, 5);
    const blockPos = pos(5, 6);
    const bombPos = pos(5, 7);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[startTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[exitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.Teleporting)).not.toBe(0);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
    expect(next.state.engine.map.cells[exitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(next.state.engine.map.cells[exitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Empty);
    expect(next.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("melts an ice block while probing a creature teleport exit", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(9, 10);
    const entryTeleportPos = pos(10, 10);
    const exitTeleportPos = pos(5, 5);
    const blockedExitStepPos = pos(6, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[exitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockedExitStepPos]!.top.id = MS_TILE.IceBlock_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[exitTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[blockedExitStepPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball)).toHaveLength(1);
  });

  it("turns blocked teeth toward their preferred target direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 8);
    const teethPos = pos(10, 10);
    const wallPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[teethPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.east);
    cells[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, teethPos],
      }),
    );

    for (let tick = 0; tick < 9; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const teeth = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Teeth);
    expect(teeth?.dir).toBe("north");
    expect(teeth?.position.pos).toBe(teethPos);
  });

  it("applies source wall leave checks before choosing a creature fallback direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const parameciumPos = pos(10, 10);
    const eastPos = pos(11, 10);
    const southPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[parameciumPos]!.top.id = msCreatureTile(MS_TILE.Paramecium, MS_DIRECTION.east);
    cells[parameciumPos]!.bottom.id = MS_TILE.Wall_South;
    cells[eastPos]!.top.id = MS_TILE.Empty;
    cells[southPos]!.top.id = MS_TILE.Empty;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, parameciumPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const paramecium = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Paramecium);
    expect(paramecium?.position.pos).toBe(eastPos);
    expect(paramecium?.dir).toBe("east");
  });

  it("applies creature ice-floor movement in the same movement cycle", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const tankPos = pos(10, 10);
    const iceCornerPos = pos(10, 11);
    const forcedDestination = pos(9, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.south);
    cells[iceCornerPos]!.top.id = MS_TILE.IceWall_Northwest;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const tank = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Tank);
    expect(tank?.position.pos).toBe(forcedDestination);
    expect(tank?.dir).toBe("west");
  });

  it("moves creatures through a slide in the same even-tick floor phase", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(5, 11);
    const slidePos = pos(6, 11);
    const exitPos = pos(7, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[slidePos]!.top.id = MS_TILE.Slide_East;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const ball = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Ball);
    expect(ball?.position.pos).toBe(exitPos);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Ball)?.floorMovement).toBe("none");
  });

  it("requeues a blocked slipping creature to the end of the slip list", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const eastBallPos = pos(5, 11);
    const southLeftPos = pos(7, 9);
    const southRightPos = pos(8, 9);
    const eastSlidePos = pos(6, 11);
    const eastExitPos = pos(7, 11);
    const southLeftSlidePos = pos(7, 10);
    const southRightSlidePos = pos(8, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[eastBallPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[southLeftPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[southRightPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[eastSlidePos]!.top.id = MS_TILE.Slide_East;
    cells[southLeftSlidePos]!.top.id = MS_TILE.Slide_South;
    cells[southRightSlidePos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastBallPos, southLeftPos, southRightPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const ballPositions = session.state.engine.actors
      .filter((actor) => actor.id === MS_TILE.Ball)
      .map((actor) => actor.position.pos)
      .sort((left, right) => left - right);

    expect(ballPositions).toEqual([southLeftSlidePos, southRightSlidePos, eastExitPos]);
  });

  it("marks a slipping creature as sliding after a successful even-tick floor move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(5, 10);
    const nextPos = pos(6, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[ballPos]!.bottom.id = MS_TILE.Ice;
    cells[nextPos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos],
      }),
    );

    const ball = session.state.internal.creatures.find((creature) => creature.pos === ballPos);
    expect(ball).toBeDefined();
    ball!.floorMovement = "ice";
    ball!.floorMovementDir = MS_DIRECTION.east;
    ball!.sliding = false;
    session.state.internal.creatureSlipList = [{ serial: ball!.serial, dir: MS_DIRECTION.east, slipOrder: 0 }];
    session.state.internal.nextSlipOrder = 1;

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const movedBall = session.state.internal.creatures.find((creature) => creature.pos === nextPos);
    expect(movedBall?.floorMovement).toBe("ice");
    expect(movedBall?.sliding).toBe(true);
  });

  it("requeues a blocked ice retry to the tail so it can move again before an earlier slipper", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockedBallPos = pos(4, 10);
    const skippedBallPos = pos(10, 4);
    const trailingBallPos = pos(15, 10);
    const blockedWallPos = pos(3, 10);
    const blockedRetryPos = pos(5, 10);
    const blockedSecondRetryPos = pos(6, 10);
    const trailingNextPos = pos(16, 10);
    const skippedNextPos = pos(10, 5);

    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockedBallPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.west);
    cells[blockedBallPos]!.bottom.id = MS_TILE.Ice;
    cells[skippedBallPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[skippedBallPos]!.bottom.id = MS_TILE.Ice;
    cells[trailingBallPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[trailingBallPos]!.bottom.id = MS_TILE.Ice;
    cells[blockedWallPos]!.top.id = MS_TILE.Wall;

    for (const floorPos of [blockedRetryPos, blockedSecondRetryPos, skippedNextPos, trailingNextPos]) {
      cells[floorPos]!.top.id = MS_TILE.Ice;
    }

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockedBallPos, skippedBallPos, trailingBallPos],
      }),
    );

    const blockedBall = session.state.internal.creatures.find((creature) => creature.pos === blockedBallPos);
    const skippedBall = session.state.internal.creatures.find((creature) => creature.pos === skippedBallPos);
    const trailingBall = session.state.internal.creatures.find((creature) => creature.pos === trailingBallPos);
    expect(blockedBall).toBeDefined();
    expect(skippedBall).toBeDefined();
    expect(trailingBall).toBeDefined();

    for (const creature of [blockedBall, skippedBall, trailingBall]) {
      creature!.floorMovement = "ice";
    }
    blockedBall!.floorMovementDir = MS_DIRECTION.west;
    skippedBall!.floorMovementDir = MS_DIRECTION.south;
    trailingBall!.floorMovementDir = MS_DIRECTION.east;
    session.state.internal.creatureSlipList = [
      { serial: blockedBall!.serial, dir: MS_DIRECTION.west, slipOrder: 0 },
      { serial: skippedBall!.serial, dir: MS_DIRECTION.south, slipOrder: 1 },
      { serial: trailingBall!.serial, dir: MS_DIRECTION.east, slipOrder: 2 },
    ];
    session.state.internal.nextSlipOrder = 3;

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const actors = session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Ball);
    expect(actors.find((actor) => actor.position.pos === blockedSecondRetryPos)?.dir).toBe("east");
    expect(actors.find((actor) => actor.position.pos === skippedBallPos)?.dir).toBe("south");
    expect(actors.find((actor) => actor.position.pos === trailingNextPos)?.dir).toBe("east");
  });

  it("clears controller direction on every even tick after tick zero", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.controllerDir = MS_DIRECTION.west;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.controllerDir).toBe(MS_DIRECTION.west);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.controllerDir).toBe(MS_DIRECTION.west);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.controllerDir).toBe(MS_DIRECTION.none);
  });

  it("resets idle Chip facing to south after chipwait saturates", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    for (let tick = 0; tick < 13; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.chipWait).toBe(3);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(session.state.engine.actors[0]?.dir).toBe("south");
  });

  it("keeps idle Chip facing unchanged while carrying a portable item", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    for (let tick = 0; tick < 13; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.chipWait).toBe(3);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(session.state.engine.actors[0]?.dir).toBe("east");
  });

  it("resets chipwait on a blocked Chip move attempt", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const wallPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    for (let tick = 0; tick < 9; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }
    expect(session.state.internal.chipWait).toBe(3);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipWait).toBe(0);

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("keeps a tank's visible tile facing forward when it hits a blue button mid-move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const tankPos = pos(10, 10);
    const blueButtonPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.east);
    cells[blueButtonPos]!.top.id = MS_TILE.Button_Blue;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    let tank = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Tank);
    expect(tank?.position.pos).toBe(blueButtonPos);
    expect(tank?.dir).toBe("east");
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Tank)?.dir).toBe(MS_DIRECTION.west);

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    tank = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Tank);
    expect(tank?.position.pos).toBe(tankPos);
    expect(tank?.dir).toBe("west");
  });

  it("awakens clone-machine creatures and duplicates only when they move off the machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const cloneMachinePos = pos(10, 10);
    const bombPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[cloneMachinePos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: cloneMachinePos }],
        creaturePositions: [chipPos, cloneMachinePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 4; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const fireballs = session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball);
    expect(fireballs).toHaveLength(1);
    expect(fireballs[0]?.position.pos).toBe(cloneMachinePos);
    expect(session.state.engine.map.cells[cloneMachinePos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("melts an ice block during clone-machine exit probing", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const cloneMachinePos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[cloneMachinePos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;

    const session = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          cloners: [{ from: redButtonPos, to: cloneMachinePos }],
          creaturePositions: [chipPos, cloneMachinePos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(session.state.engine.map.cells[cloneMachinePos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[cloneMachinePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball)).toHaveLength(1);
  });

  it("duplicates clone-machine creatures once they leave the machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const cloneMachinePos = pos(10, 10);
    const exitPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[cloneMachinePos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: cloneMachinePos }],
        creaturePositions: [chipPos, cloneMachinePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const fireballs = session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball);
    expect(fireballs).toHaveLength(2);
    expect(fireballs.map((actor) => actor.position.pos).sort((left, right) => left - right)).toEqual([
      cloneMachinePos,
      exitPos,
    ]);
    expect(session.state.engine.map.cells[cloneMachinePos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[cloneMachinePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[exitPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
  });

  it("chains a block cloner into a downstream creature cloner immediately", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const sourceRedButtonPos = pos(3, 2);
    const blockClonePos = pos(10, 10);
    const downstreamRedButtonPos = pos(10, 11);
    const ballClonePos = pos(10, 12);
    const blueButtonPos = pos(10, 13);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[sourceRedButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[blockClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.south);
    cells[blockClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[downstreamRedButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[ballClonePos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[ballClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[blueButtonPos]!.top.id = MS_TILE.Button_Blue;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [
          { from: sourceRedButtonPos, to: blockClonePos },
          { from: downstreamRedButtonPos, to: ballClonePos },
        ],
        creaturePositions: [chipPos, blockClonePos, ballClonePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 4; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const balls = session.state.engine.actors
      .filter((actor) => actor.id === MS_TILE.Ball)
      .map((actor) => actor.position.pos)
      .sort((left, right) => left - right);

    expect(session.state.engine.map.cells[blockClonePos]?.top.id).toBe(msCreatureTile(MS_TILE.Block, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[blockClonePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[downstreamRedButtonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(balls).toEqual([ballClonePos, blueButtonPos]);
  });

  it("keeps the source block on a clone machine when the cloned copy explodes on a bomb", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const blockClonePos = pos(10, 10);
    const bombPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[blockClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.south);
    cells[blockClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: blockClonePos }],
        creaturePositions: [chipPos, blockClonePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
    expect(session.state.engine.map.cells[blockClonePos]?.top.id).toBe(msCreatureTile(MS_TILE.Block, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[blockClonePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("creates a clone when the clone machine exit is occupied by a same-direction creature", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const clonePos = pos(10, 10);
    const blockerPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[clonePos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south);
    cells[clonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[blockerPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.south);

    const session = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          cloners: [{ from: redButtonPos, to: clonePos }],
          creaturePositions: [chipPos, clonePos, blockerPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.map.cells[clonePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[clonePos]?.bottom.state & MS_FLOOR_STATE.Cloning).not.toBe(0);
    expect(
      session.state.internal.creatures.filter((creature) => creature.id === MS_TILE.Bug && creature.pos === clonePos && !creature.hidden),
    ).toHaveLength(1);
  });

  it("does not arm a first-slide delay when a clone-machine block lands on a slide floor", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const blockClonePos = pos(10, 10);
    const slidePos = pos(10, 11);
    const nextSlidePos = pos(10, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[blockClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.south);
    cells[blockClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[slidePos]!.top.id = MS_TILE.Slide_South;
    cells[nextSlidePos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: blockClonePos }],
        creaturePositions: [chipPos, blockClonePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    const clonedBlock = session.state.internal.blocks.find((block) => !block.hidden && block.pos === slidePos);
    expect(clonedBlock).toMatchObject({
      dir: MS_DIRECTION.south,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
      slideDelayPending: true,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.blocks.some((block) => !block.hidden && block.pos === nextSlidePos)).toBe(true);
  });

  it("preserves a red button under a block pushed by Chip", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const redButtonPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[redButtonPos]!.top.id = MS_TILE.Empty;
    cells[redButtonPos]!.bottom.id = MS_TILE.Button_Red;

    const session = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos, blockPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(session.state.engine.map.cells[redButtonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[redButtonPos]?.bottom.id).toBe(MS_TILE.Button_Red);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).toBe(0);
  });

  it("does not let a slide-pushed block enter a one-way wall from a blocked direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 17);
    const blockPos = pos(10, 16);
    const wallPos = pos(10, 15);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_North;
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[wallPos]!.top.id = MS_TILE.Wall_South;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos, blockPos],
        }),
      ),
      MS_DIRECTION.none,
    );

    expect(next.state.engine.actors.find((actor) => actor.id === MS_TILE.Chip)?.position.pos).toBe(chipPos);
    expect(next.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.engine.map.cells[wallPos]?.top.id).toBe(MS_TILE.Wall_South);
  });

  it("processes a red-button clone block in the same block-floor phase before the older queued slip entry", () => {
    const cells = createEmptyCells();
    const chipPos = pos(6, 3);
    const southBlockPos = pos(7, 4);
    const eastBlockPos = pos(5, 4);
    const redButtonPos = pos(7, 5);
    const blockClonePos = pos(2, 6);
    const cloneFirstIcePos = pos(3, 6);
    const cloneSecondIcePos = pos(4, 6);

    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[southBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[southBlockPos]!.bottom.id = MS_TILE.Ice;
    cells[eastBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[eastBlockPos]!.bottom.id = MS_TILE.Ice;
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[blockClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.east);
    cells[blockClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[cloneFirstIcePos]!.top.id = MS_TILE.Ice;
    cells[cloneSecondIcePos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: blockClonePos }],
        creaturePositions: [chipPos, southBlockPos, eastBlockPos, blockClonePos],
      }),
    );

    const southBlock = session.state.internal.blocks.find((block) => !block.hidden && block.pos === southBlockPos);
    const eastBlock = session.state.internal.blocks.find((block) => !block.hidden && block.pos === eastBlockPos);
    expect(southBlock).toBeDefined();
    expect(eastBlock).toBeDefined();

    Object.assign(southBlock!, {
      dir: MS_DIRECTION.east,
      floorMovement: "slide" as const,
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });
    Object.assign(eastBlock!, {
      dir: MS_DIRECTION.east,
      floorMovement: "slide" as const,
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 1,
    });
    session.state.internal.nextSlipOrder = 2;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const visibleBlocks = session.state.internal.blocks.filter((block) => !block.hidden);
    const clonedBlock = visibleBlocks.find((block) => block.pos === cloneSecondIcePos);
    const queuedBlocks = visibleBlocks
      .filter((block) => block.floorMovement !== "none" && block.floorMovementDir !== MS_DIRECTION.none)
      .sort((left, right) => left.slipOrder - right.slipOrder)
      .map((block) => block.pos);

    expect(visibleBlocks.some((block) => block.pos === redButtonPos && block.floorMovement === "none")).toBe(true);
    expect(visibleBlocks.some((block) => block.pos === eastBlockPos)).toBe(true);
    expect(visibleBlocks.some((block) => block.pos === cloneFirstIcePos)).toBe(false);
    expect(clonedBlock).toMatchObject({
      dir: MS_DIRECTION.east,
      floorMovement: "ice",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
    });
    expect(queuedBlocks).toEqual([eastBlockPos, cloneSecondIcePos]);
  });

  it("plays WaterSplash when Chip pushes a block into water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const waterPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).not.toBe(0);
    expect(next.state.engine.map.cells[waterPos]?.top.id).toBe(MS_TILE.Dirt);
    expect(next.state.engine.map.cells[blockPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        pos: blockPos,
        dir: MS_DIRECTION.east,
        hidden: true,
        released: false,
        floorMovement: "none",
        floorMovementDir: MS_DIRECTION.none,
        sliding: false,
      }),
    );
  });

  it("lets Chip chain-push an ice block through another ice block", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const firstBlockPos = pos(11, 10);
    const secondBlockPos = pos(12, 10);
    const exitPos = pos(13, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[firstBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[secondBlockPos]!.top.id = MS_TILE.IceBlock_Static;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.internal.chipPos).toBe(firstBlockPos);
    expect(next.state.engine.map.cells[firstBlockPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.engine.map.cells[secondBlockPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.engine.map.cells[exitPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(
      next.state.internal.blocks.filter((block) => !block.hidden).map((block) => ({ id: block.id, pos: block.pos })),
    ).toEqual(
      expect.arrayContaining([
        { id: MS_TILE.IceBlock, pos: secondBlockPos },
        { id: MS_TILE.IceBlock, pos: exitPos },
      ]),
    );
  });

  it("blocks an ice block from chain-pushing a dirt block", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const dirtBlockPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[dirtBlockPos]!.top.id = MS_TILE.Block_Static;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect(next.state.internal.chipPos).toBe(chipPos);
    expect(next.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.engine.map.cells[dirtBlockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: iceBlockPos,
        hidden: false,
      }),
    );
  });

  it("turns water into ice when Chip pushes an ice block into water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const waterPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).not.toBe(0);
    expect(next.state.engine.map.cells[waterPos]?.top.id).toBe(MS_TILE.Ice);
    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: iceBlockPos,
        hidden: true,
      }),
    );
  });

  it("turns fire into water when Chip pushes an ice block into fire", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const firePos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[firePos]!.top.id = MS_TILE.Fire;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).not.toBe(0);
    expect(next.state.engine.map.cells[firePos]?.top.id).toBe(MS_TILE.Water);
    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: iceBlockPos,
        hidden: true,
      }),
    );
  });

  it("treats portable special items as walls to pushed ice blocks", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const hookPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[hookPos]!.top.id = MS_TILE.Hook;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect(next.state.internal.chipPos).toBe(chipPos);
    expect(next.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.engine.map.cells[hookPos]?.top.id).toBe(MS_TILE.Hook);
    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: iceBlockPos,
        hidden: false,
      }),
    );
  });

  it("melts an ice block on plain floor and stays put when no fallback move is available", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const northWallPos = pos(10, 9);
    const southWallPos = pos(10, 11);
    const westWallPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[northWallPos]!.top.id = MS_TILE.Wall;
    cells[southWallPos]!.top.id = MS_TILE.Wall;
    cells[westWallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[fireballPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball)).toHaveLength(1);
  });

  it("reroutes a fireball after melting an ice block on floor", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const southPos = pos(10, 11);
    const northWallPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[northWallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const fireball = session.state.engine.actors.find((actor) => actor.id === MS_TILE.Fireball);

    expect(session.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.engine.map.cells[fireballPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[southPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south));
    expect(fireball?.position.pos).toBe(southPos);
  });

  it("does not melt an ice block over non-floor terrain when a fireball hits it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[iceBlockPos]!.bottom.id = MS_TILE.Gravel;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[fireballPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[iceBlockPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.engine.map.cells[iceBlockPos]?.bottom.id).toBe(MS_TILE.Gravel);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Fireball)).toHaveLength(1);
  });

  it("melts supported ice beneath a fireball but delays the fall until the next floor tick", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(2, 2);
    const fireballPos = pos(10, 10);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    lower[fireballPos]!.top.id = MS_TILE.IceBlock_Static;
    upper[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    upper[fireballPos]!.bottom.id = MS_TILE.Air;
    upper[pos(10, 9)]!.top.id = MS_TILE.Wall;
    upper[pos(9, 10)]!.top.id = MS_TILE.Wall;
    upper[pos(11, 10)]!.top.id = MS_TILE.Wall;
    upper[pos(10, 11)]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [fireballPos], hintText: "" },
        ],
      }),
    );

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.layers?.[0]?.cells[fireballPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.engine.map.layers?.[1]?.cells[fireballPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east));
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Fireball && !creature.hidden)?.z).toBe(2);

    for (let tick = 0; tick < 2; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.layers?.[1]?.cells[fireballPos]?.top.id).toBe(MS_TILE.Air);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Fireball)?.hidden).toBe(true);
  });

  it("lets Chip push an ice block into an empty clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const iceBlockPos = pos(11, 10);
    const cloneMachinePos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.engine.map.cells[cloneMachinePos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.engine.map.cells[cloneMachinePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(next.state.internal.blocks.find((block) => !block.hidden && block.pos === cloneMachinePos)?.id).toBe(MS_TILE.IceBlock);
  });

  it("duplicates clone-machine ice blocks once they leave the machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const redButtonPos = pos(3, 2);
    const cloneMachinePos = pos(10, 10);
    const exitPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[cloneMachinePos]!.top.id = msCreatureTile(MS_TILE.IceBlock, MS_DIRECTION.east);
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: redButtonPos, to: cloneMachinePos }],
        creaturePositions: [chipPos, cloneMachinePos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const releasedIceBlock = session.state.internal.blocks.find((block) => !block.hidden && block.pos === exitPos);

    expect(session.state.engine.map.cells[cloneMachinePos]?.top.id).toBe(msCreatureTile(MS_TILE.IceBlock, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[cloneMachinePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[exitPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(releasedIceBlock?.id).toBe(MS_TILE.IceBlock);
  });

  it("releases a trapped creature when a pushed ice block lands on a brown button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(14, 15);
    const iceBlockPos = pos(13, 15);
    const buttonPos = pos(12, 15);
    const trapPos = pos(12, 13);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south);
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          traps: [{ from: buttonPos, to: trapPos }],
          creaturePositions: [chipPos, trapPos],
        }),
      ),
      MS_DIRECTION.west,
    );

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(next.state.engine.map.cells[buttonPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.internal.creatures.find((creature) => creature.pos === trapPos)?.released).toBe(true);
    expect(next.state.internal.blocks.find((block) => !block.hidden && block.pos === buttonPos)?.id).toBe(MS_TILE.IceBlock);
  });

  it("lets Chip push an ice block out of a held-open beartrap", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const buttonPos = pos(9, 11);
    const trapPos = pos(10, 11);
    const exitPos = pos(10, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[buttonPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[buttonPos]!.bottom.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          traps: [{ from: buttonPos, to: trapPos }],
          creaturePositions: [chipPos],
        }),
      ),
      MS_DIRECTION.south,
    );

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).toBe(0);
    expect(next.state.engine.map.cells[trapPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(next.state.engine.map.cells[exitPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.internal.blocks.find((block) => !block.hidden && block.pos === exitPos)?.id).toBe(MS_TILE.IceBlock);
  });

  it("teleports a sliding ice block during block floor movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const iceBlockPos = pos(14, 13);
    const entryTeleportPos = pos(15, 13);
    const destinationTeleportPos = pos(5, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[iceBlockPos]!.bottom.id = MS_TILE.Slide_East;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[destinationTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      id: MS_TILE.IceBlock,
      pos: iceBlockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[destinationTeleportPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: destinationTeleportPos,
        dir: MS_DIRECTION.east,
        floorMovement: "teleport",
        floorMovementDir: MS_DIRECTION.east,
        sliding: true,
      }),
    );
  });

  it("turns a cloud into air when an ice block exits it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const cloudPos = pos(11, 10);
    const exitPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[cloudPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[cloudPos]!.bottom.id = MS_TILE.Cloud;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.engine.map.cells[cloudPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.engine.map.cells[cloudPos]?.bottom.id).toBe(MS_TILE.Air);
    expect(next.state.engine.map.cells[exitPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(next.state.internal.blocks.find((block) => !block.hidden && block.pos === exitPos)?.id).toBe(MS_TILE.IceBlock);
  });

  it("keeps the slide bit after a slipping ice block takes its next ice move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const iceBlockPos = pos(7, 15);
    const firstIcePos = pos(8, 15);
    const secondIcePos = pos(9, 15);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[iceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[iceBlockPos]!.bottom.id = MS_TILE.Slide_East;
    cells[firstIcePos]!.top.id = MS_TILE.Ice;
    cells[secondIcePos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      id: MS_TILE.IceBlock,
      pos: iceBlockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[secondIcePos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        id: MS_TILE.IceBlock,
        pos: secondIcePos,
        dir: MS_DIRECTION.east,
        floorMovement: "ice",
        floorMovementDir: MS_DIRECTION.east,
        sliding: true,
      }),
    );
  });

  it("keeps a hidden debug block at the source after a pushed block splashes into water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const waterPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      replay,
      5,
    );
    const debugPhase = trace.steps[4]?.phases.find((phase) => phase.phase === "post-chip-movement");
    const hiddenBlock = debugPhase?.blocks.find((block) => block.position.pos === blockPos);

    expect(hiddenBlock?.hidden).toBe(true);
    expect(hiddenBlock?.dir).toBe("east");
    expect(hiddenBlock?.floor.movementMode).toBe("none");
  });

  it("keeps CantMove when a blocked ice move is followed by a successful reverse and manual move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 10);
    const blockedPos = pos(0, 10);
    const reversePos = pos(2, 10);
    const manualPos = pos(3, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[chipPos]!.bottom.id = MS_TILE.Ice;
    cells[blockedPos]!.top.id = MS_TILE.Block_Static;
    cells[reversePos]!.top.id = MS_TILE.Button_Green;
    cells[manualPos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.internal.floorMovement = "ice";
    session.state.internal.floorMovementDir = MS_DIRECTION.west;
    session.state.internal.chipDir = MS_DIRECTION.west;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect(session.state.internal.chipPos).toBe(manualPos);
    expect(session.state.engine.map.cells[manualPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("activates a static block when Chip attempts a blocked push", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const wallPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[wallPos]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.internal.blocks).toContainEqual(
      expect.objectContaining({
        pos: blockPos,
        dir: MS_DIRECTION.none,
        hidden: false,
        floorMovement: "none",
        floorMovementDir: MS_DIRECTION.none,
        sliding: false,
      }),
    );
  });

  it("turns an already tracked block toward Chip's attempted blocked push", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const wallPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[wallPos]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockPos],
      }),
    );
    session.state.internal.blocks[0]!.dir = MS_DIRECTION.south;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.internal.blocks[0]?.dir).toBe(MS_DIRECTION.east);
    expect(next.state.internal.chipPos).toBe(chipPos);
  });

  it("queues a temporary reveal overlay when Chip presses a permanent invisible wall", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const wallPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[wallPos]!.top.id = MS_TILE.HiddenWall_Perm;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(chipPos);
    expectOverlayPresent(msTileOverlays(session.state.engine), {
      z: 1,
      pos: wallPos,
      kind: "hidden-wall-reveal",
      ttl: 10,
    });

    for (let tick = 0; tick < 10; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expectOverlayAbsent(msTileOverlays(session.state.engine), {
      z: 1,
      pos: wallPos,
      kind: "hidden-wall-reveal",
    });
  });

  it("queues a temporary reveal overlay when slide movement hits a permanent invisible wall", () => {
    const cells = createEmptyCells();
    const chipPos = pos(12, 10);
    const wallPos = pos(13, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_East;
    cells[wallPos]!.top.id = MS_TILE.HiddenWall_Perm;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.internal.floorMovement = "slide";
    session.state.internal.floorMovementDir = MS_DIRECTION.east;
    session.state.internal.lastSlipDir = MS_DIRECTION.east;
    session.state.internal.chipDir = MS_DIRECTION.east;
    session.state.engine.timer.currentTime = 1;
    session.state.engine.timer.tick = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.internal.chipPos).toBe(chipPos);
    expectOverlayPresent(msTileOverlays(next.state.engine), {
      z: 1,
      pos: wallPos,
      kind: "hidden-wall-reveal",
      ttl: 10,
    });
  });

  it("shows pushed-under pickups beneath Chip for two extra ticks in MS mode", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Key_Yellow;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(blockPos);
    expect(session.state.engine.inventory.keys[2]).toBe(1);
    expectOverlayPresent(msTileOverlays(session.state.engine), {
      z: 1,
      pos: blockPos,
      kind: "push-pickup-reveal",
      ttl: 3,
      tileId: MS_TILE.Key_Yellow,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expectOverlayPresent(msTileOverlays(session.state.engine), {
      z: 1,
      pos: blockPos,
      kind: "push-pickup-reveal",
      ttl: 1,
      tileId: MS_TILE.Key_Yellow,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expectOverlayAbsent(msTileOverlays(session.state.engine), {
      z: 1,
      pos: blockPos,
      kind: "push-pickup-reveal",
    });
  });

  it("allows a perpendicular manual move after a blocked slide push on the same even tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(3, 4);
    const blockedPos = pos(4, 4);
    const manualPos = pos(3, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_East;
    cells[blockedPos]!.top.id = MS_TILE.Wall;
    cells[manualPos]!.top.id = MS_TILE.Slide_East;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.engine.timer.currentTime = 13;
    session.state.internal.floorMovement = "slide";
    session.state.internal.floorMovementDir = MS_DIRECTION.east;
    session.state.internal.chipDir = MS_DIRECTION.east;
    session.state.internal.chipHasMoved = true;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect(session.state.internal.chipPos).toBe(manualPos);
    expect(session.state.internal.chipDir).toBe(MS_DIRECTION.east);
    expect(session.state.engine.map.cells[manualPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
  });

  it("keeps nested cloner bomb sounds when a cloned block lands on another red button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const fireballPos = pos(6, 5);
    const outerButtonPos = pos(5, 5);
    const outerClonePos = pos(10, 10);
    const innerButtonPos = pos(10, 11);
    const innerClonePos = pos(20, 10);
    const bombPos = pos(20, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.west);
    cells[outerButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[outerClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.south);
    cells[outerClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[innerButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[innerClonePos]!.top.id = msCreatureTile(MS_TILE.Block, MS_DIRECTION.south);
    cells[innerClonePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [
          { from: outerButtonPos, to: outerClonePos },
          { from: innerButtonPos, to: innerClonePos },
        ],
        creaturePositions: [chipPos, fireballPos, outerClonePos, innerClonePos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
    expect(session.state.engine.map.cells[outerButtonPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.west));
    expect(session.state.engine.map.cells[outerButtonPos]?.bottom.id).toBe(MS_TILE.Button_Red);
    expect(session.state.engine.map.cells[innerButtonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[innerButtonPos]?.bottom.id).toBe(MS_TILE.Button_Red);
    expect(session.state.engine.map.cells[innerClonePos]?.top.id).toBe(msCreatureTile(MS_TILE.Block, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[innerClonePos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("plays TimeLow when the timer hits the native 15-second warning boundary", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        timeLimitTicks: 1200,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.timer.currentTime = 899;
    session.state.engine.timer.tick = 900;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.engine.timer.currentTime).toBe(900);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.TimeLow)).not.toBe(0);
  });

  it("fails with TimeOut only when the timer expires before Chip movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const exitPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[exitPos]!.top.id = MS_TILE.Exit;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        timeLimitTicks: 3,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.timer.currentTime = 2;
    session.state.engine.timer.tick = 3;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.status).toBe("failed");
    expect(session.state.internal.chipStatus).toBe("outoftime");
    expect(session.state.engine.soundEffects).toBe(1 << MS_SOUND.TimeOut);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.cells[exitPos]?.top.id).toBe(MS_TILE.Exit);
  });

  it("uses controller direction for paramecia moving off clone machines", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(5, 10);
    const cloneMachinePos = pos(10, 10);
    const cloneExitPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.west);
    cells[cloneMachinePos]!.top.id = msCreatureTile(MS_TILE.Paramecium, MS_DIRECTION.west);
    cells[cloneMachinePos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos, cloneMachinePos],
      }),
    );

    session.state.internal.creatures.push({
      serial: session.state.internal.nextCreatureSerial,
      id: MS_TILE.Paramecium,
      dir: MS_DIRECTION.west,
      tdir: MS_DIRECTION.none,
      pos: cloneMachinePos,
      hidden: false,
      moving: 0,
      frame: 0,
      cloning: false,
      released: false,
      turning: false,
      hasMoved: false,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
    session.state.internal.nextCreatureSerial += 1;

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const paramecia = session.state.engine.actors
      .filter((actor) => actor.id === MS_TILE.Paramecium)
      .map((actor) => actor.position.pos)
      .sort((left, right) => left - right);

    expect(paramecia).toEqual([cloneExitPos, cloneMachinePos]);
  });

  it("does not move a trapped paramecium just because controller direction is set", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(10, 18);
    const trapButtonPos = pos(14, 19);
    const trapPos = pos(16, 21);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[trapButtonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = msCreatureTile(MS_TILE.Paramecium, MS_DIRECTION.north);
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: trapButtonPos, to: trapPos }],
        creaturePositions: [chipPos, ballPos, trapPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const paramecium = session.state.engine.actors.find(
      (actor) => actor.id === MS_TILE.Paramecium && actor.position.pos === trapPos,
    );

    expect(paramecium?.dir).toBe("north");
    expect(session.state.engine.map.cells[trapPos]?.bottom.id).toBe(MS_TILE.Beartrap);
    expect(session.state.engine.map.cells[pos(16, 22)]?.top.id).toBe(MS_TILE.Empty);
  });

  it("does not mark a creature released when it enters a closed wired beartrap", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(10, 8);
    const trapButtonPos = pos(14, 19);
    const trapPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[trapButtonPos]!.top.id = MS_TILE.Button_Brown;
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[trapPos]!.top.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: trapButtonPos, to: trapPos }],
        creaturePositions: [chipPos, ballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const ball = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Ball);
    expect(ball?.released).toBe(false);
    expect(ball?.pos).toBe(trapPos);
  });

  it("treats an open empty-top beartrap cell as empty floor when a creature enters it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const ballPos = pos(10, 8);
    const trapButtonPos = pos(14, 19);
    const trapPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[trapButtonPos]!.top.id = MS_TILE.Wall;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: trapButtonPos, to: trapPos }],
        creaturePositions: [chipPos, ballPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const ball = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Ball && !creature.hidden);
    expect(ball).toMatchObject({
      pos: trapPos,
      released: false,
    });
    expect(session.state.engine.map.cells[trapPos]?.top.id).toBe(msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[trapPos]?.bottom.id).toBe(MS_TILE.Empty);
  });

  it("does not let Chip leave a closed wired beartrap immediately after entering it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 8);
    const trapButtonPos = pos(14, 19);
    const trapPos = pos(10, 9);
    const trapExitPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[trapButtonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: trapButtonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.south);
    expect(session.state.internal.chipReleased).toBe(false);
    expect(session.state.engine.map.cells[trapPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));

    session = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(session.state.internal.chipReleased).toBe(false);
    expect(session.state.engine.map.cells[trapPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[trapExitPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("renders Chip as Swimming_Chip while standing on water with flippers", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const waterPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[waterPos]!.top.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.boots[3] = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(next.state.engine.map.cells[waterPos]?.bottom.id).toBe(MS_TILE.Water);
    expect(next.state.engine.map.cells[waterPos]?.top.id).toBe(msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.north));
  });

  it("preserves bottom-layer water when Chip moves onto an empty-top water cell with flippers", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const waterPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[waterPos]!.top.id = MS_TILE.Empty;
    cells[waterPos]!.bottom.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.boots[3] = 1;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(next.state.engine.map.cells[waterPos]?.bottom.id).toBe(MS_TILE.Water);
    expect(next.state.engine.map.cells[waterPos]?.top.id).toBe(msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.north));
  });

  it("collects a top-layer yellow key while leaving the bottom floor alone", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const keyPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[keyPos]!.top.id = MS_TILE.Key_Yellow;
    cells[keyPos]!.bottom.id = MS_TILE.Empty;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.west);

    expect(next.state.engine.inventory.keys[2]).toBe(1);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.ItemCollected)).not.toBe(0);
    expect(next.state.engine.map.cells[keyPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west));
    expect(next.state.engine.map.cells[keyPos]?.bottom.id).toBe(MS_TILE.Empty);
  });

  it("keeps the green key after Chip opens a green door", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const keyPos = pos(11, 10);
    const doorPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[keyPos]!.top.id = MS_TILE.Key_Green;
    cells[doorPos]!.top.id = MS_TILE.Door_Green;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const withKey = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    let throughDoor = withKey;
    for (let tick = 0; tick < 8 && throughDoor.state.internal.chipPos !== doorPos; tick += 1) {
      throughDoor = advanceMsInteractiveSession(throughDoor, MS_DIRECTION.east);
    }

    expect(withKey.state.engine.inventory.keys[3]).toBe(1);
    expect(throughDoor.state.engine.inventory.keys[3]).toBe(1);
    expect(throughDoor.state.internal.chipPos).toBe(doorPos);
  });

  it("strips Chip's boots and carried tool on a burglar tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const burglarPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[burglarPos]!.top.id = MS_TILE.Burglar;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.boots[2] = 1;
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.inventory.boots).toEqual([0, 0, 0, 0]);
    expect(next.state.engine.inventory.tools).toEqual([0]);
    expect(next.state.engine.soundEffects & (1 << MS_SOUND.BootsStolen)).not.toBe(0);
  });

  it("preserves Chip and water when a creature dies moving into Chip's water tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const ballPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[chipPos]!.bottom.id = MS_TILE.Water;
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos],
      }),
    );
    session.state.engine.inventory.boots[3] = 1;

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.chipStatus).toBe("okay");
    expect(msCreatureId(session.state.engine.map.cells[chipPos]?.top.id ?? MS_TILE.Nothing)).toBe(MS_TILE.Chip);
    expect(msCreatureDir(session.state.engine.map.cells[chipPos]?.top.id ?? MS_TILE.Nothing)).toBe(MS_DIRECTION.north);
    expect(session.state.engine.map.cells[chipPos]?.bottom.id).toBe(MS_TILE.Water);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Ball)).toHaveLength(0);
  });

  it("preserves the underlying water when a creature dies on a bomb sitting over water", () => {
    const cells = createEmptyCells();
    const tankPos = pos(9, 18);
    const bombPos = pos(9, 19);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.south);
    cells[bombPos]!.top.id = MS_TILE.Bomb;
    cells[bombPos]!.bottom.id = MS_TILE.Water;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [tankPos],
      }),
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[bombPos]?.bottom.id).toBe(MS_TILE.Water);
    expect(session.state.engine.actors.filter((actor) => actor.id === MS_TILE.Tank)).toHaveLength(0);
  });

  it("keeps a hidden dead creature in debug traces at its original position after a water collision", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const ballPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[chipPos]!.bottom.id = MS_TILE.Water;
    cells[ballPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, ballPos],
      }),
      replay,
      5,
    );

    const hiddenBallPhase = trace.steps
      .flatMap((step) =>
        step.phases.map((phase) => ({
          phase,
          ball: phase.activeCreatures.find((actor) => actor.id === MS_TILE.Ball && actor.hidden),
        })),
      )
      .find((entry) => entry.ball);

    expect(hiddenBallPhase?.phase.chipStatus).toBe("okay");
    expect(hiddenBallPhase?.ball?.position.pos).toBe(ballPos);
    expect(hiddenBallPhase?.ball?.dir).toBe("east");
  });

  it("keeps Swimming_Chip visible in exported replay traces", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const flippersPos = pos(11, 10);
    const waterPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[flippersPos]!.top.id = MS_TILE.Boots_Water;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const level = createLevel({
      cells,
      creaturePositions: [chipPos],
    });
    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [
        { when: 0, dir: MS_DIRECTION.east },
        { when: 4, dir: MS_DIRECTION.east },
      ],
    };

    const trace = runMsReplayTrace(createRequest(), level, replay, 8);

    expect(trace.steps[4]?.chip?.id).toBe(MS_TILE.Swimming_Chip);
    expect(trace.steps[4]?.chip?.position.pos).toBe(12 + 10 * MS_GRID_WIDTH);
  });

  it("keeps debug runtime Chip actors on the base Chip id while standing on water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const flippersPos = pos(11, 10);
    const waterPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[flippersPos]!.top.id = MS_TILE.Boots_Water;
    cells[waterPos]!.top.id = MS_TILE.Water;

    const level = createLevel({
      cells,
      creaturePositions: [chipPos],
    });
    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [
        { when: 0, dir: MS_DIRECTION.east },
        { when: 4, dir: MS_DIRECTION.east },
      ],
    };

    const trace = runMsReplayTraceDebug(createRequest(), level, replay, 8);
    const debugPhase = trace.steps[4]?.phases.find((phase) => phase.phase === "post-chip-movement");

    expect(debugPhase?.activeCreatures[0]?.id).toBe(MS_TILE.Chip);
  });

  it("replays a bowling ball throw from an Action1-modified replay input", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const bowlingBallPos = pos(9, 10);
    const throwPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = MS_TILE.BowlingBall_Still;

    let session = createMsReplaySession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
      {
        flags: 0,
        randomSlideDirection: MS_DIRECTION.north,
        stepping: 0,
        randomSeed: 123456789,
        moves: [
          { when: 0, dir: MS_DIRECTION.east },
          { when: 4, dir: GAME_INPUT_CODES.none },
        ],
        modifierMasks: [0, GAME_INPUT_MODIFIER_MASKS.action1],
      },
    );

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.none);
    }

    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);

    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(session.state.internal.chipPos).toBe(bowlingBallPos);
    expect(bowlingBall?.pos).toBeGreaterThan(bowlingBallPos);
    expect(bowlingBall?.dir).toBe(MS_DIRECTION.east);
    expect(session.recordedMoves).toEqual([
      { when: 0, dir: MS_DIRECTION.east, modifierMask: 0 },
      { when: 4, dir: GAME_INPUT_CODES.none, modifierMask: GAME_INPUT_MODIFIER_MASKS.action1 },
    ]);
  });

  it("does not drown Chip when moving onto an empty-top water-bottom cell", () => {
    const cells = createEmptyCells();
    const startPos = pos(25, 26);
    const waterPos = pos(25, 25);
    cells[startPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[waterPos]!.top.id = MS_TILE.Empty;
    cells[waterPos]!.bottom.id = MS_TILE.Water;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [startPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(session.state.internal.chipStatus).toBe("okay");
    expect(session.state.internal.chipPos).toBe(waterPos);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.WaterSplash)).toBe(0);
    expect(session.state.engine.map.cells[waterPos]?.bottom.id).toBe(MS_TILE.Water);
    expect(session.state.engine.map.cells[waterPos]?.top.id).toBe(msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.north));
  });

  it("tracks view from internal chipPos instead of the first chip-like actor on the board", () => {
    const cells = createEmptyCells();
    const straySwimmingChipPos = pos(5, 5);
    const realChipPos = pos(23, 26);
    cells[straySwimmingChipPos]!.top.id = msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.east);
    cells[realChipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [realChipPos],
      }),
    );

    expect(session.state.internal.chipPos).toBe(realChipPos);
    expect(session.state.engine.chip?.position.pos).toBe(straySwimmingChipPos);
    expect(session.state.engine.view).toEqual({
      x: (realChipPos % MS_GRID_WIDTH) * 8,
      y: Math.floor(realChipPos / MS_GRID_WIDTH) * 8,
    });
  });

  it("shows hint status from internal chipPos instead of the first chip-like actor on the board", () => {
    const cells = createEmptyCells();
    const straySwimmingChipPos = pos(5, 5);
    const realChipPos = pos(23, 26);
    cells[straySwimmingChipPos]!.top.id = msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.east);
    cells[realChipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[realChipPos]!.bottom.id = MS_TILE.HintButton;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [realChipPos],
      }),
    );

    expect(session.state.internal.chipPos).toBe(realChipPos);
    expect(session.state.engine.chip?.position.pos).toBe(straySwimmingChipPos);
    expect(session.state.engine.statusFlags & MS_STATUS_FLAG.ShowHint).not.toBe(0);
  });

  it("does not show hint status when only a stray chip-like actor is standing on the hint button", () => {
    const cells = createEmptyCells();
    const straySwimmingChipPos = pos(5, 5);
    const realChipPos = pos(23, 26);
    cells[straySwimmingChipPos]!.top.id = msCreatureTile(MS_TILE.Swimming_Chip, MS_DIRECTION.east);
    cells[straySwimmingChipPos]!.bottom.id = MS_TILE.HintButton;
    cells[realChipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [realChipPos],
      }),
    );

    expect(session.state.internal.chipPos).toBe(realChipPos);
    expect(session.state.engine.chip?.position.pos).toBe(straySwimmingChipPos);
    expect(session.state.engine.statusFlags & MS_STATUS_FLAG.ShowHint).toBe(0);
  });

  it("clears a pending goal when Chip already moved and receives another input", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session.state.internal.goalPos = pos(6, 6);
    session.state.internal.chipHasMoved = true;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(session.state.internal.goalPos).toBe(-1);
    expect(session.state.internal.chipPos).toBe(chipPos);
  });

  it("clears a pending goal when a blocked Chip move fails", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const wallPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.goalPos = pos(10, 5);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(session.state.internal.goalPos).toBe(-1);
    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
  });

  it("keeps pushed blocks moving on ice until they hit a bomb", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(10, 11);
    const icePos = pos(10, 12);
    const bombPos = pos(10, 13);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[icePos]!.top.id = MS_TILE.Ice;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.south);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
    expect(session.state.engine.map.cells[icePos]?.top.id).toBe(MS_TILE.Ice);
    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("releases a trapped creature when a pushed block lands on a brown button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(14, 15);
    const blockPos = pos(13, 15);
    const buttonPos = pos(12, 15);
    const trapPos = pos(12, 13);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south);
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos, trapPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);

    const trappedCreature = session.state.internal.creatures.find((creature) => creature.pos === trapPos);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.map.cells[buttonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(trappedCreature?.released).toBe(true);
  });

  it("materializes and releases a trapped static block during initialization", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const buttonPos = pos(12, 10);
    const trapPos = pos(12, 8);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = MS_TILE.Block_Static;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    const state = initializeMsGameState(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    expect(state.internal.blocks).toHaveLength(1);
    expect(state.internal.blocks[0]).toMatchObject({
      pos: trapPos,
      released: true,
      hidden: false,
    });
  });

  it("materializes and releases a trapped static block when a brown button is pressed", () => {
    const cells = createEmptyCells();
    const chipPos = pos(14, 15);
    const pushedBlockPos = pos(13, 15);
    const buttonPos = pos(12, 15);
    const trapPos = pos(12, 13);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[pushedBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = MS_TILE.Block_Static;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);

    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.map.cells[buttonPos]?.top.id).toBe(MS_TILE.Block_Static);
    const trappedBlock = session.state.internal.blocks.find(
      (block) => block.pos === trapPos && !block.hidden,
    );
    expect(trappedBlock).toMatchObject({
      pos: trapPos,
      released: true,
      hidden: false,
    });
  });

  it("clears controllerDir when a has-moved creature stalls before a released teeth on a beartrap", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const fireballPos = pos(5, 5);
    const stalledBallPos = pos(6, 5);
    const trapPos = pos(14, 22);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[fireballPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.east);
    cells[stalledBallPos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.south);
    cells[trapPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.east);
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, fireballPos, stalledBallPos, trapPos],
      }),
    );

    const stalledBall = session.state.internal.creatures.find((creature) => creature.pos === stalledBallPos);
    const trappedTeeth = session.state.internal.creatures.find((creature) => creature.pos === trapPos);
    expect(stalledBall).toBeDefined();
    expect(trappedTeeth).toBeDefined();
    stalledBall!.hasMoved = true;
    trappedTeeth!.released = true;

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const teethAfter = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(teethAfter).toMatchObject({
      pos: trapPos,
      dir: MS_DIRECTION.east,
      tdir: MS_DIRECTION.none,
      released: true,
    });
  });

  it("keeps a bottom-layer popup wall under Chip when he steps onto it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(14, 12);
    const popupWallPos = pos(14, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[popupWallPos]!.top.id = MS_TILE.Empty;
    cells[popupWallPos]!.bottom.id = MS_TILE.PopupWall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.north);

    expect(session.state.engine.chip?.position.pos).toBe(popupWallPos);
    expect(session.state.engine.map.cells[popupWallPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north));
    expect(session.state.engine.map.cells[popupWallPos]?.bottom.id).toBe(MS_TILE.PopupWall);
  });

  it("does not arm immediate ice floor movement when Chip collects a top-layer chip sitting on ice", () => {
    const cells = createEmptyCells();
    const chipPos = pos(11, 15);
    const targetPos = pos(12, 15);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Ice;
    cells[targetPos]!.top.id = MS_TILE.ICChip;
    cells[targetPos]!.bottom.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        chipsNeeded: 42,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.chip?.position.pos).toBe(targetPos);
    expect(session.state.engine.inventory.chipsNeeded).toBe(41);
    expect(session.state.internal.floorMovement).toBe("none");
    expect(session.state.internal.floorMovementDir).toBe(MS_DIRECTION.none);
  });

  it("does not arm forced ice movement when Chip collects a sandbag sitting on ice in MS", () => {
    const cells = createEmptyCells();
    const chipPos = pos(11, 15);
    const targetPos = pos(12, 15);
    const exitPos = pos(13, 15);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[targetPos]!.top.id = MS_TILE.Sandbag;
    cells[targetPos]!.bottom.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.chip?.position.pos).toBe(targetPos);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
    expect(session.state.internal.floorMovement).toBe("none");
    expect(session.state.internal.floorMovementDir).toBe(MS_DIRECTION.none);

    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.none);
    session = advanceMsInteractiveSession(session, GAME_INPUT_CODES.none);

    expect(session.state.engine.chip?.position.pos).toBe(targetPos);
  });

  it("plays ButtonPushed when a sliding block lands on a brown button during block floor movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(14, 13);
    const buttonPos = pos(13, 13);
    const trapPos = pos(21, 18);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_West;
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.north);
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos, trapPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.west,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.west,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const trappedCreature = session.state.internal.creatures.find((creature) => creature.pos === trapPos);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(session.state.engine.map.cells[buttonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(trappedCreature?.released).toBe(true);
  });

  it("does not move a slipping block off the map", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(0, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_West;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.west,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.west,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(
      session.state.internal.blocks.every(
        (block) => block.pos >= 0 && block.pos < MS_GRID_WIDTH * MS_GRID_HEIGHT,
      ),
    ).toBe(true);
    expect(session.state.engine.soundEffects).toBe(0);
  });

  it("clears block floor movement after it moves from ice onto a brown button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(7, 15);
    const buttonPos = pos(7, 16);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Ice;
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "ice",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[buttonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks).toHaveLength(1);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: buttonPos,
      dir: MS_DIRECTION.south,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("keeps the slide bit after a slipping block takes its next ice move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(7, 15);
    const firstIcePos = pos(8, 15);
    const secondIcePos = pos(9, 15);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_East;
    cells[firstIcePos]!.top.id = MS_TILE.Ice;
    cells[secondIcePos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[secondIcePos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: secondIcePos,
      dir: MS_DIRECTION.east,
      floorMovement: "ice",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
    });
  });

  it("keeps a slipping block on the slip list when a closed beartrap blocks its next move", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const buttonPos = pos(6, 16);
    const trapPos = pos(7, 16);
    const nextPos = pos(7, 17);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[trapPos]!.top.id = MS_TILE.Block_Static;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;
    cells[nextPos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: trapPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "ice",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pos: trapPos,
          dir: MS_DIRECTION.south,
          floorMovement: "slide",
          floorMovementDir: MS_DIRECTION.south,
          sliding: false,
        }),
      ]),
    );
    expect(
      session.state.internal.blocks.find(
        (block) =>
          block.pos === trapPos &&
          block.dir === MS_DIRECTION.south &&
          block.floorMovement === "slide" &&
          block.floorMovementDir === MS_DIRECTION.south,
      ),
    ).toMatchObject({
      pos: trapPos,
      dir: MS_DIRECTION.south,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
    });
  });

  it("does not arm floor movement when Chip pushes a block onto an open beartrap", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(10, 11);
    const trapPos = pos(10, 12);
    const buttonPos = pos(9, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[trapPos]!.top.id = MS_TILE.Beartrap;
    cells[buttonPos]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: trapPos,
      dir: MS_DIRECTION.south,
      released: true,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("does not let Chip push a block out of a closed beartrap", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const trapPos = pos(10, 11);
    const exitPos = pos(10, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[trapPos]!.top.id = MS_TILE.Block_Static;
    cells[trapPos]!.bottom.id = MS_TILE.Beartrap;
    cells[exitPos]!.top.id = MS_TILE.Empty;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(next.state.engine.soundEffects & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect(next.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south));
    expect(next.state.engine.map.cells[trapPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.engine.map.cells[trapPos]?.bottom.id).toBe(MS_TILE.Beartrap);
    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: trapPos,
      dir: MS_DIRECTION.none,
      released: false,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("keeps a pushed block active after it lands on normal floor", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const landingPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[landingPos]!.top.id = MS_TILE.Empty;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.engine.map.cells[landingPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: landingPos,
      dir: MS_DIRECTION.east,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
    });
  });

  it("sets controllerDir when a pushed block lands on a forcing floor", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const landingPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[landingPos]!.top.id = MS_TILE.Slide_South;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: landingPos,
      dir: MS_DIRECTION.east,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
    });
    expect(next.state.internal.controllerDir).toBe(MS_DIRECTION.south);
  });

  it("moves a newly pushed block on the next even tick instead of inventing an extra slide delay", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const slidePos = pos(12, 10);
    const nextSlidePos = pos(12, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[slidePos]!.top.id = MS_TILE.Slide_South;
    cells[nextSlidePos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: slidePos,
      dir: MS_DIRECTION.east,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
      slideDelayPending: true,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: slidePos,
      dir: MS_DIRECTION.east,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
      slideDelayPending: true,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: nextSlidePos,
      dir: MS_DIRECTION.south,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
    });
  });

  it("restarts block floor movement after an ice retry so slide-random consumes a second RNG advance", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(24, 30);
    const retryPos = pos(24, 29);
    const blockedPos = pos(24, 31);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Ice;
    cells[retryPos]!.top.id = MS_TILE.Slide_Random;
    cells[blockedPos]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      { ...createRequest(), randomSeed: 1980468217 },
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "ice",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });
    session.state.internal.nextSlipOrder = 1;
    session.state.engine.timer.tick = 241;
    session.state.engine.timer.currentTime = 241;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: retryPos,
      dir: MS_DIRECTION.north,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
    });
    expect(next.state.internal.randomState.value).toBe(1985890719n);
  });

  it.each([
    ["ice", MS_TILE.Ice],
    ["teleport", MS_TILE.Teleport],
  ] as const)("restarts Chip's %s retry on random force with a second direction draw", (movement, floor) => {
    const cells = createEmptyCells();
    const chipPos = pos(24, 30);
    const retryPos = pos(24, 29);
    const blockedPos = pos(24, 31);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[chipPos]!.bottom.id = floor;
    cells[retryPos]!.top.id = MS_TILE.Slide_Random;
    cells[blockedPos]!.top.id = MS_TILE.Wall;

    const session = createMsInteractiveSession(
      { ...createRequest(), randomSeed: 1980468217 },
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.floorMovement = movement;
    session.state.internal.floorMovementDir = MS_DIRECTION.south;
    session.state.internal.chipDir = MS_DIRECTION.south;
    session.state.engine.timer.tick = 241;
    session.state.engine.timer.currentTime = 241;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(next.state.internal.chipPos).toBe(retryPos);
    expect(next.state.internal.chipDir).toBe(MS_DIRECTION.east);
    expect(next.state.internal.floorMovement).toBe("slide");
    expect(next.state.internal.floorMovementDir).toBe(MS_DIRECTION.east);
    expect(next.state.internal.randomState.value).toBe(1985890719n);
  });

  it("keeps a slipping tank facing east when it returns onto a blue button", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const tankPos = pos(10, 10);
    const landingPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.west);
    cells[tankPos]!.bottom.id = MS_TILE.Slide_East;
    cells[landingPos]!.top.id = MS_TILE.Button_Blue;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );

    const tank = session.state.internal.creatures.find((candidate) => candidate.pos === tankPos);
    expect(tank).toBeDefined();
    tank!.floorMovement = "slide";
    tank!.floorMovementDir = MS_DIRECTION.east;
    tank!.sliding = false;
    session.state.internal.creatureSlipList = [{ serial: tank!.serial, dir: MS_DIRECTION.east, slipOrder: 0 }];
    session.state.internal.nextSlipOrder = 1;
    session.state.engine.timer.tick = 315;
    session.state.engine.timer.currentTime = 315;

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    const movedTank = next.state.internal.creatures.find((candidate) => candidate.serial === tank!.serial);

    expect(movedTank).toMatchObject({
      pos: landingPos,
      dir: MS_DIRECTION.east,
      turning: true,
      hasMoved: true,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("does not let slideDelayPending suppress a pushed block's next even-tick floor move behind earlier slip entries", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const creaturePos = pos(10, 10);
    const creatureNextPos = pos(11, 10);
    const blockPos = pos(5, 5);
    const blockNextPos = pos(5, 6);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[creaturePos]!.top.id = msCreatureTile(MS_TILE.Ball, MS_DIRECTION.east);
    cells[creaturePos]!.bottom.id = MS_TILE.Slide_East;
    cells[creatureNextPos]!.top.id = MS_TILE.Slide_East;
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_South;
    cells[blockNextPos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, creaturePos],
      }),
    );

    const creature = session.state.internal.creatures.find((candidate) => candidate.pos === creaturePos);
    expect(creature).toBeDefined();
    creature!.floorMovement = "slide";
    creature!.floorMovementDir = MS_DIRECTION.east;
    creature!.sliding = false;
    session.state.internal.creatureSlipList = [{ serial: creature!.serial, dir: MS_DIRECTION.east, slipOrder: 0 }];
    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
      slideDelayPending: true,
      slipOrder: 1,
    });
    session.state.internal.nextSlipOrder = 2;

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: blockNextPos,
      dir: MS_DIRECTION.south,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
    });
  });

  it("does not requeue a successfully moving sliding block behind the next slipping block", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const firstBlockPos = pos(5, 5);
    const secondBlockPos = pos(7, 5);
    const firstNextPos = pos(5, 6);
    const secondNextPos = pos(7, 6);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[firstBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[firstBlockPos]!.bottom.id = MS_TILE.Slide_South;
    cells[secondBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[secondBlockPos]!.bottom.id = MS_TILE.Slide_South;
    cells[firstNextPos]!.top.id = MS_TILE.Slide_South;
    cells[secondNextPos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: firstBlockPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });
    session.state.internal.blocks.push({
      pos: secondBlockPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 1,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pos: firstNextPos, dir: MS_DIRECTION.south, floorMovement: "slide", sliding: true }),
        expect.objectContaining({ pos: secondNextPos, dir: MS_DIRECTION.south, floorMovement: "slide", sliding: true }),
      ]),
    );
  });

  it("moves an already tracked block instead of duplicating it when Chip pushes it again", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const landingPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[landingPos]!.top.id = MS_TILE.Empty;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
      slideDelayPending: false,
      slipOrder: -1,
    });

    const next = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: landingPos,
      dir: MS_DIRECTION.east,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
      sliding: false,
    });
  });

  it("teleports a sliding block during block floor movement instead of leaving it on the entry teleport", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(14, 13);
    const entryTeleportPos = pos(15, 13);
    const destinationTeleportPos = pos(5, 5);
    const exitPos = pos(6, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_East;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[destinationTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[exitPos]!.top.id = MS_TILE.Empty;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.east,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
      slideDelayPending: false,
      slipOrder: 0,
    });

    for (let tick = 0; tick < 3; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[destinationTeleportPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.blocks).toHaveLength(1);
    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: destinationTeleportPos,
      dir: MS_DIRECTION.east,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.east,
      sliding: true,
    });
  });

  it("keeps a blocked creature on teleport floor movement with its original slip direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const creaturePos = pos(10, 10);
    const blockedExitPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[creaturePos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.west);
    cells[creaturePos]!.bottom.id = MS_TILE.Teleport;
    cells[blockedExitPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [creaturePos],
      }),
    );
    const creature = session.state.internal.creatures[0]!;
    creature.dir = MS_DIRECTION.west;
    creature.floorMovement = "teleport";
    creature.floorMovementDir = MS_DIRECTION.south;
    creature.sliding = false;
    session.state.internal.creatureSlipList = [{ serial: creature.serial, dir: MS_DIRECTION.south, slipOrder: 0 }];
    session.state.internal.nextSlipOrder = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.creatures[0]).toMatchObject({
      pos: creaturePos,
      dir: MS_DIRECTION.west,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
    });
    expect(session.state.internal.creatureSlipList).toEqual([{ serial: creature.serial, dir: MS_DIRECTION.south, slipOrder: 0 }]);
  });

  it("keeps a turning tank rendered in its turning pose after creature teleport floor movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const sourcePos = pos(10, 10);
    const entryTeleportPos = pos(10, 9);
    const destinationTeleportPos = pos(5, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[sourcePos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.west);
    cells[sourcePos]!.bottom.id = MS_TILE.Slide_North;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[destinationTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [sourcePos],
      }),
    );
    const creature = session.state.internal.creatures[0]!;
    creature.dir = MS_DIRECTION.south;
    creature.turning = true;
    creature.hasMoved = true;
    creature.floorMovement = "slide";
    creature.floorMovementDir = MS_DIRECTION.north;
    creature.sliding = true;
    session.state.internal.creatureSlipList = [{ serial: creature.serial, dir: MS_DIRECTION.north, slipOrder: 0 }];
    session.state.internal.nextSlipOrder = 1;
    session.state.engine.timer.currentTime = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.creatures[0]).toMatchObject({
      pos: destinationTeleportPos,
      dir: MS_DIRECTION.north,
      turning: true,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.north,
    });
    expect(session.state.engine.map.cells[destinationTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Tank, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[destinationTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
  });

  it("does not choose a creature teleport destination whose exit points into its still-occupied origin", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const creaturePos = pos(26, 3);
    const entryTeleportPos = pos(25, 3);
    const wrappedTeleportPos = pos(27, 3);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[creaturePos]!.top.id = msCreatureTile(MS_TILE.Paramecium, MS_DIRECTION.west);
    cells[creaturePos]!.bottom.id = MS_TILE.Slide_West;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[wrappedTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [creaturePos],
      }),
    );
    const creature = session.state.internal.creatures[0]!;
    creature.dir = MS_DIRECTION.west;
    creature.floorMovement = "slide";
    creature.floorMovementDir = MS_DIRECTION.west;
    creature.sliding = true;
    session.state.internal.creatureSlipList = [{ serial: creature.serial, dir: MS_DIRECTION.west, slipOrder: 0 }];
    session.state.internal.nextSlipOrder = 1;
    session.state.engine.timer.currentTime = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.creatures[0]).toMatchObject({
      pos: entryTeleportPos,
      dir: MS_DIRECTION.west,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.west,
      sliding: true,
    });
    expect(session.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Paramecium, MS_DIRECTION.west));
    expect(session.state.engine.map.cells[entryTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[wrappedTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
  });

  it("allows a Chip teleport destination whose exit pushes a block into Chip's just-vacated origin tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(13, 9);
    const entryTeleportPos = pos(14, 9);
    const preferredExitTeleportPos = pos(11, 9);
    const blockingBlockPos = pos(12, 9);
    const fallbackExitTeleportPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockingBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[fallbackExitTeleportPos]!.top.id = MS_TILE.Teleport;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos, blockingBlockPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.engine.map.cells[fallbackExitTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
  });

  it("allows Chip to choose a teleport exit whose first step lands on the just-vacated origin tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(6, 19);
    const entryTeleportPos = pos(7, 19);
    const preferredExitTeleportPos = pos(5, 19);
    const fallbackExitTeleportPos = pos(4, 19);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.top.state = 0;
    cells[chipPos]!.bottom.id = MS_TILE.Empty;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[fallbackExitTeleportPos]!.top.id = MS_TILE.Teleport;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos],
        }),
      ),
      MS_DIRECTION.east,
    );

    expect(next.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east));
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[fallbackExitTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("allows a Chip teleport exit whose first step is occupied by a creature", () => {
    const cells = createEmptyCells();
    const chipPos = pos(20, 10);
    const entryTeleportPos = pos(19, 10);
    const preferredExitTeleportPos = pos(17, 10);
    const occupiedExitStepPos = pos(18, 10);
    const laterExitTeleportPos = pos(16, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[occupiedExitStepPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south);
    cells[laterExitTeleportPos]!.top.id = MS_TILE.Teleport;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos, occupiedExitStepPos],
        }),
      ),
      MS_DIRECTION.west,
    );

    expect(next.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west));
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[occupiedExitStepPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south));
    expect(next.state.engine.map.cells[laterExitTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
  });

  it("allows a Chip teleport exit whose first step is occupied by a trapped creature", () => {
    const cells = createEmptyCells();
    const chipPos = pos(20, 10);
    const entryTeleportPos = pos(19, 10);
    const preferredExitTeleportPos = pos(17, 10);
    const occupiedExitStepPos = pos(18, 10);
    const laterExitTeleportPos = pos(16, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[occupiedExitStepPos]!.top.id = msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south);
    cells[occupiedExitStepPos]!.bottom.id = MS_TILE.Beartrap;
    cells[laterExitTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, occupiedExitStepPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);

    expect(session.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(session.state.engine.map.cells[preferredExitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west));
    expect(session.state.engine.map.cells[preferredExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[occupiedExitStepPos]?.top.id).toBe(msCreatureTile(MS_TILE.Fireball, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[occupiedExitStepPos]?.bottom.id).toBe(MS_TILE.Beartrap);
    expect(session.state.engine.map.cells[laterExitTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
  });

  it("keeps a teleported pushed block from exiting through its just-vacated source cell", () => {
    const cells = createEmptyCells();
    const chipPos = pos(13, 13);
    const entryTeleportPos = pos(13, 12);
    const preferredExitTeleportPos = pos(11, 12);
    const pushedBlockPos = pos(11, 11);
    const pushedBlockEntryTeleportPos = pos(11, 10);
    const blockedBlockExitTeleportPos = pos(13, 12);
    const fallbackBlockExitTeleportPos = pos(13, 10);
    const blockingBlockExitStepPos = pos(13, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[pushedBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[pushedBlockEntryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockedBlockExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[fallbackBlockExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[blockingBlockExitStepPos]!.top.id = MS_TILE.Block_Static;

    const next = advanceMsInteractiveSession(
      createMsInteractiveSession(
        createRequest(),
        createLevel({
          cells,
          creaturePositions: [chipPos],
        }),
      ),
      MS_DIRECTION.north,
    );

    expect(next.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.top.id).toBe(msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north));
    expect(next.state.engine.map.cells[preferredExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[fallbackBlockExitTeleportPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.engine.map.cells[fallbackBlockExitTeleportPos]?.bottom.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[pushedBlockPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("preserves a clone-machine source block when block floor movement dies on a bomb", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(5, 5);
    const bombPos = pos(5, 6);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.CloneMachine;
    cells[bombPos]!.top.id = MS_TILE.Bomb;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockPos],
      }),
    );

    session.state.internal.blocks[0]!.floorMovement = "slide";
    session.state.internal.blocks[0]!.floorMovementDir = MS_DIRECTION.south;
    session.state.internal.blocks[0]!.sliding = false;
    session.state.internal.blocks[0]!.slipOrder = 0;
    session.state.internal.nextSlipOrder = 1;
    session.state.engine.timer.currentTime = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: blockPos,
      dir: MS_DIRECTION.south,
      hidden: true,
      floorMovement: "none",
      floorMovementDir: MS_DIRECTION.none,
    });
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[blockPos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[bombPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.soundEffects & (1 << MS_SOUND.BombExplodes)).not.toBe(0);
  });

  it("keeps a blocked tracked block on teleport floor movement with its original slip direction", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(10, 10);
    const blockedExitPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Teleport;
    cells[blockedExitPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.west,
      hidden: false,
      released: false,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
      slideDelayPending: false,
      slipOrder: 0,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.blocks[0]).toMatchObject({
      pos: blockPos,
      dir: MS_DIRECTION.west,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.south,
      sliding: false,
    });
  });

  it("teleports a pushed block immediately instead of leaving it on the entry teleport", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(10, 11);
    const entryTeleportPos = pos(10, 12);
    const destinationTeleportPos = pos(5, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[destinationTeleportPos]!.top.id = MS_TILE.Teleport;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    const next = advanceMsInteractiveSession(session, MS_DIRECTION.south);

    expect(next.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(next.state.engine.map.cells[destinationTeleportPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(next.state.internal.blocks).toHaveLength(1);
    expect(next.state.internal.blocks[0]).toMatchObject({
      pos: destinationTeleportPos,
      dir: MS_DIRECTION.south,
      floorMovement: "teleport",
      floorMovementDir: MS_DIRECTION.south,
    });
  });

  it("pushes a block when a teleported ice block exits into it on the next tick", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 12);
    const pushedIceBlockPos = pos(10, 11);
    const entryTeleportPos = pos(10, 10);
    const destinationTeleportPos = pos(5, 5);
    const exitBlockPos = pos(5, 4);
    const pushedExitPos = pos(5, 3);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.north);
    cells[pushedIceBlockPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[destinationTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[exitBlockPos]!.top.id = MS_TILE.IceBlock_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.north);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const visibleBlocks = session.state.internal.blocks
      .filter((block) => !block.hidden)
      .map((block) => ({ pos: block.pos, id: block.id }))
      .sort((left, right) => left.pos - right.pos);

    expect(visibleBlocks).toEqual([
      { pos: pushedExitPos, id: MS_TILE.IceBlock },
      { pos: exitBlockPos, id: MS_TILE.IceBlock },
    ]);
    expect(session.state.engine.map.cells[entryTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[destinationTeleportPos]?.top.id).toBe(MS_TILE.Teleport);
    expect(session.state.engine.map.cells[exitBlockPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.engine.map.cells[pushedExitPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
  });

  it("does not let block floor movement wrap east off the right edge", () => {
    const cells = createEmptyCells();
    const chipPos = pos(2, 2);
    const blockPos = pos(31, 2);
    const wrappedPos = pos(0, 3);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.Slide_East;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
    );
    session.state.internal.blocks.push({
      pos: blockPos,
      dir: MS_DIRECTION.south,
      hidden: false,
      released: false,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.east,
      sliding: false,
      slideDelayPending: false,
      slipOrder: 0,
    });
    session.state.engine.timer.currentTime = 1;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.blocks[0]?.pos).toBe(blockPos);
    expect(session.state.engine.map.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[wrappedPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("resolves a Chip-pushed red button block immediately during post-chip-movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const redButtonPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockPos],
      }),
      replay,
      1,
    );

    const postChipMovement = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-movement");
    const redButtonCell = postChipMovement?.map.cells[redButtonPos];

    expect(postChipMovement).toBeDefined();
    expect(redButtonCell?.top.id).toBe(MS_TILE.Block_Static);
    expect(redButtonCell?.bottom.id).toBe(MS_TILE.Button_Red);
    expect(redButtonCell?.bottom.state).toBe(0);
    expect((postChipMovement?.soundEffects ?? 0) & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
  });

  it("clears deferred buttons after a failed Chip push that moves a block", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const pushedBlockPos = pos(11, 10);
    const redButtonPos = pos(12, 10);
    const cloneSourcePos = pos(20, 20);
    const cloneExitPos = pos(21, 20);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pushedBlockPos]!.top.id = MS_TILE.Block_Static;
    cells[pushedBlockPos]!.bottom.id = MS_TILE.CloneMachine;
    cells[redButtonPos]!.top.id = MS_TILE.Button_Red;
    cells[cloneSourcePos]!.top.id = msCreatureTile(MS_TILE.Glider, MS_DIRECTION.east);
    cells[cloneSourcePos]!.bottom.id = MS_TILE.CloneMachine;
    cells[cloneExitPos]!.top.id = MS_TILE.Empty;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
        cloners: [{ from: redButtonPos, to: cloneSourcePos }],
      }),
      replay,
      1,
    );

    const postChipMovement = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-movement");
    const postCloneRelease = trace.steps[0]?.phases.find((phase) => phase.phase === "post-clone-release");

    expect(postChipMovement).toBeDefined();
    expect(postChipMovement?.map.cells[redButtonPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(postChipMovement?.map.cells[redButtonPos]?.bottom.id).toBe(MS_TILE.Button_Red);
    expect(postChipMovement?.map.cells[redButtonPos]?.bottom.state).toBe(0);
    expect(postChipMovement?.boardFlags).toEqual([]);
    expect((postChipMovement?.soundEffects ?? 0) & (1 << MS_SOUND.CantMove)).not.toBe(0);
    expect((postChipMovement?.soundEffects ?? 0) & (1 << MS_SOUND.ButtonPushed)).not.toBe(0);
    expect(postCloneRelease?.map.cells[cloneSourcePos]?.bottom.state).toBe(0);
    expect(postCloneRelease?.activeCreatures?.some((creature) => creature.position.pos === cloneSourcePos)).toBe(false);
  });

  it("keeps a clone-machine block facing none after a failed Chip push", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const blockPos = pos(11, 10);
    const wallPos = pos(12, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[blockPos]!.bottom.id = MS_TILE.CloneMachine;
    cells[wallPos]!.top.id = MS_TILE.Wall;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.east }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockPos],
      }),
      replay,
      1,
    );

    const postChipMovement = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-movement");
    expect(postChipMovement).toBeDefined();
    expect(postChipMovement?.blocks[0]?.dir).toBe("none");
    expect((postChipMovement?.soundEffects ?? 0) & (1 << MS_SOUND.CantMove)).not.toBe(0);
  });

  it("arms teleport floor movement without setting lastSlipDir until the forced move runs", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const teleportPos = pos(10, 11);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[teleportPos]!.top.id = MS_TILE.Teleport;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.south }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      1,
    );

    const postChipMovement = trace.steps[0]?.phases.find((phase) => phase.phase === "post-chip-movement");

    expect(postChipMovement?.chipFloor.movementMode).toBe("teleport");
    expect(postChipMovement?.chipFloor.slipDir).toBe("south");
    expect(postChipMovement?.lastSlipDir).toBe("none");
    expect(postChipMovement?.slipList).toHaveLength(1);
    expect(postChipMovement?.slipList[0]).toMatchObject({
      creatureIndex: 0,
      dir: "south",
    });
  });

  it("records post-chip-floor-movement after Chip's forced teleport step", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const teleportPos = pos(10, 11);
    const exitPos = pos(10, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    cells[teleportPos]!.top.id = MS_TILE.Teleport;

    const replay: ReplaySolutionPayload = {
      flags: 0,
      randomSlideDirection: MS_DIRECTION.north,
      stepping: 0,
      randomSeed: 123456789,
      moves: [{ when: 0, dir: MS_DIRECTION.south }],
    };

    const trace = runMsReplayTraceDebug(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [],
      }),
      replay,
      3,
    );

    const postChipFloorMovement = trace.steps[2]?.phases.find((phase) => phase.phase === "post-chip-floor-movement");

    expect(postChipFloorMovement?.activeCreatures[0]?.position.pos).toBe(exitPos);
    expect(postChipFloorMovement?.activeCreatures[0]?.floor.id).toBe(MS_TILE.Empty);
    expect(postChipFloorMovement?.chipFloor.movementMode).toBe("none");
    expect(postChipFloorMovement?.lastSlipDir).toBe("south");
  });

  it("drops a sandbag during forced slide movement and still records the Action1 input", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const eastPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Slide_East;
    cells[eastPos]!.top.id = MS_TILE.Slide_East;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.internal.floorMovement = "slide";
    session.state.internal.floorMovementDir = MS_DIRECTION.east;
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.east, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(eastPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.map.cells[chipPos]?.bottom.id).toBe(MS_TILE.Slide_East);
    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(session.recordedMoves).toContainEqual({
      when: 2,
      dir: MS_DIRECTION.east,
      modifierMask: GAME_INPUT_MODIFIER_MASKS.action1,
    });
  });

  it("primes a sandbag drop from a standalone Action1 press and settles it after Chip exits", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.chip?.position.pos).toBe(chipPos);
    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: chipPos,
      z: 1,
    });
    expect(session.recordedMoves).toContainEqual({
      when: 0,
      dir: GAME_INPUT_CODES.none,
      modifierMask: GAME_INPUT_MODIFIER_MASKS.action1,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.chip?.position.pos).toBe(eastPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.internal.portableTools.primedToolDrop).toBeNull();
  });

  it("keeps the same portable item identity when a carried sandbag is primed and settled", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const primedItem = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "primed");
    expect(primedItem?.tileId).toBe(MS_TILE.Sandbag);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    const settledItem = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "map" && item.state.pos === chipPos && item.state.z === 1,
    );
    expect(session.state.engine.chip?.position.pos).toBe(eastPos);
    expect(settledItem?.serial).toBe(primedItem?.serial);
  });

  it("keeps a carried hook while Action1 is pressed without movement", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Hook];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.portableTools.primedToolDrop).toBeNull();
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Hook]);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.engine.chip?.position.pos).toBe(eastPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Hook]);
  });

  it("tugs an adjacent block when Chip moves directly away with Action1 held", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const westPos = pos(9, 10);
    const eastPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[eastPos]!.top.id = MS_TILE.Block_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Hook];
    session.state.internal.portableTools.portableItems.push({
      serial: session.state.internal.portableTools.nextPortableItemSerial,
      family: "hook",
      tileId: MS_TILE.Hook,
      inventorySlot: "tools",
      state: { mode: "carried" },
    });
    session.state.internal.portableTools.nextPortableItemSerial += 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.west, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(westPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Hook]);
  });

  it("does not tug through a thin wall on Chip's tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const westPos = pos(9, 10);
    const eastPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[chipPos]!.bottom.id = MS_TILE.Wall_East;
    cells[eastPos]!.top.id = MS_TILE.Block_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Hook];
    session.state.internal.portableTools.portableItems.push({
      serial: session.state.internal.portableTools.nextPortableItemSerial,
      family: "hook",
      tileId: MS_TILE.Hook,
      inventorySlot: "tools",
      state: { mode: "carried" },
    });
    session.state.internal.portableTools.nextPortableItemSerial += 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.west, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(westPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Wall_East);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("does not tug through a thin wall on the block tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const westPos = pos(9, 10);
    const eastPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[eastPos]!.top.id = MS_TILE.Block_Static;
    cells[eastPos]!.bottom.id = MS_TILE.Wall_West;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Hook];
    session.state.internal.portableTools.portableItems.push({
      serial: session.state.internal.portableTools.nextPortableItemSerial,
      family: "hook",
      tileId: MS_TILE.Hook,
      inventorySlot: "tools",
      state: { mode: "carried" },
    });
    session.state.internal.portableTools.nextPortableItemSerial += 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.west, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(westPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[eastPos]?.bottom.id).toBe(MS_TILE.Wall_West);
  });

  it("does not tug a block off a clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(10, 10);
    const westPos = pos(9, 10);
    const eastPos = pos(11, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.west);
    cells[eastPos]!.top.id = MS_TILE.Block_Static;
    cells[eastPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Hook];
    session.state.internal.portableTools.portableItems.push({
      serial: session.state.internal.portableTools.nextPortableItemSerial,
      family: "hook",
      tileId: MS_TILE.Hook,
      inventorySlot: "tools",
      state: { mode: "carried" },
    });
    session.state.internal.portableTools.nextPortableItemSerial += 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.west, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(westPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.engine.map.cells[eastPos]?.bottom.id).toBe(MS_TILE.CloneMachine);
  });

  it("snatches an adjacent monster into a carried pet carrier", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const carried = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried");

    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug && !creature.hidden)).toBeUndefined();
    expect(carried).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.Bug,
          dir: MS_DIRECTION.south,
        },
        cooldown: {
          kind: "after-snatch",
          remainingTicks: PET_CARRIER_ACTION_COOLDOWN_TICKS,
        },
      },
    });
  });

  it("snatches an adjacent block off a clone machine into a carried pet carrier", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.IceBlock_Static;
    cells[eastPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const carried = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried");

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[eastPos]?.bottom.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.blocks.find((block) => block.pos === eastPos && !block.hidden)).toBeUndefined();
    expect(carried).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.none,
        },
      },
    });
  });

  it("does not snatch through a thin wall on Chip's tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Wall_East;
    cells[eastPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south));
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("does not snatch through a thin wall on the target tile", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south);
    cells[eastPos]!.bottom.id = MS_TILE.Wall_West;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(msCreatureTile(MS_TILE.Bug, MS_DIRECTION.south));
    expect(session.state.engine.map.cells[eastPos]?.bottom.id).toBe(MS_TILE.Wall_West);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("does not snatch adjacent special items", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("does not snatch while the carried pet carrier cooldown is active", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.Block_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        cooldown: createPetCarrierCooldownState("after-release"),
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Block_Static);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
        cooldown: {
          kind: "after-release",
          remainingTicks: PET_CARRIER_ACTION_COOLDOWN_TICKS - 1,
        },
      },
    });
  });

  it("keeps a carried pet carrier unchanged when Action1 has no adjacent mob target", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(session);

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("releases a carried ice block into an empty forward cell", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.north,
        },
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const releasedBlock = session.state.internal.blocks.find((block) => !block.hidden && block.pos === eastPos);

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(releasedBlock).toMatchObject({
      pos: eastPos,
      dir: MS_DIRECTION.east,
    });
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
        cooldown: {
          kind: "after-release",
          remainingTicks: PET_CARRIER_ACTION_COOLDOWN_TICKS,
        },
      },
    });
  });

  it("keeps an occupied pet carrier unchanged when release into the facing cell is blocked", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.north,
        },
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Wall);
    expect(session.state.internal.blocks.find((block) => !block.hidden && block.pos === eastPos)).toBeUndefined();
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.north,
        },
        cooldown: {
          kind: "none",
          remainingTicks: 0,
        },
      },
    });
  });

  it("releases a carried creature directly into an empty clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const clonerPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[clonerPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.Bug,
          dir: MS_DIRECTION.south,
        },
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const sourceSerial = session.state.internal.cloneSourceSerialByPosition.get(`1:${clonerPos}`);
    const heldCreature =
      typeof sourceSerial === "number"
        ? session.state.internal.creatures.find((creature) => creature.serial === sourceSerial)
        : undefined;

    expect(sourceSerial).toBeDefined();
    expect(session.state.engine.map.cells[clonerPos]?.top.id).toBe(msCreatureTile(MS_TILE.Bug, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[clonerPos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(heldCreature).toMatchObject({
      id: MS_TILE.Bug,
      pos: clonerPos,
      dir: MS_DIRECTION.east,
      hidden: true,
    });
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
        cooldown: {
          kind: "after-release",
          remainingTicks: PET_CARRIER_ACTION_COOLDOWN_TICKS,
        },
      },
    });
  });

  it("carries teeth after a pet-carrier release drops through stacked air onto a slide floor", () => {
    const lower = createEmptyCells();
    const z2 = createEmptyCellsAtZ(2);
    const z3 = createEmptyCellsAtZ(3);
    const z4 = createEmptyCellsAtZ(4);
    const z5 = createEmptyCellsAtZ(5);
    const chipPos = pos(8, 10);
    const dropPos = pos(9, 10);
    const southPos = pos(9, 11);
    z5[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    z5[dropPos]!.top.id = MS_TILE.Air;
    z4[dropPos]!.top.id = MS_TILE.Air;
    z3[dropPos]!.top.id = MS_TILE.Air;
    z2[dropPos]!.top.id = MS_TILE.Air;
    lower[dropPos]!.top.id = MS_TILE.Slide_South;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: z2, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 3, cells: z3, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 4, cells: z4, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 5, cells: z5, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.Teeth,
          dir: MS_DIRECTION.west,
        },
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );
    session = advanceMsTicksForTest(session, 8);

    const landedTeeth = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(landedTeeth).toMatchObject({
      z: 1,
      pos: dropPos,
      floorMovement: "slide",
      floorMovementDir: MS_DIRECTION.south,
    });

    session = advanceMsTicksForTest(session, 2);

    const carriedTeeth = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth);
    expect(carriedTeeth).toMatchObject({
      z: 1,
      pos: southPos,
    });
  });

  it("releases a carried ice block through the normal push chain seam", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    const pushPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.IceBlock_Static;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, eastPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.south,
        },
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const visibleBlockPositions = session.state.internal.blocks
      .filter((block) => !block.hidden)
      .map((block) => block.pos)
      .sort((left, right) => left - right);

    expect(visibleBlockPositions).toEqual([eastPos, pushPos]);
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.engine.map.cells[pushPos]?.top.id).toBe(MS_TILE.IceBlock_Static);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("does not release while the carried pet carrier cooldown is active", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.west,
        },
        cooldown: createPetCarrierCooldownState("after-snatch"),
      }),
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.blocks.find((block) => !block.hidden && block.pos === eastPos)).toBeUndefined();
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")).toMatchObject({
      family: "pet-carrier",
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.IceBlock,
          dir: MS_DIRECTION.west,
        },
        cooldown: {
          kind: "after-snatch",
          remainingTicks: PET_CARRIER_ACTION_COOLDOWN_TICKS - 1,
        },
      },
    });
  });

  it("preserves an occupied pet carrier through replacement pickup and releases the same occupant after recollection", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const pickupPos = pos(9, 10);
    const exitPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pickupPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    addCarriedMsPetCarrier(
      session,
      createPetCarrierState({
        occupant: {
          actorId: MS_TILE.Bug,
          dir: MS_DIRECTION.south,
        },
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    const primedCarrier = session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "primed",
    );
    const primedCarrierSerial = primedCarrier?.serial;
    expect(primedCarrier).toMatchObject({
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.Bug,
          dir: MS_DIRECTION.south,
        },
      },
    });

    session = advanceMsTicksForTest(session, 3);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    const mappedCarrier = session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "map" && item.state.pos === pickupPos && item.state.z === 1,
    );

    session = advanceMsTicksForTest(session, 3);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);
    const carriedCarrier = session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "carried",
    );

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(mappedCarrier?.serial).toBe(primedCarrierSerial);
    expect(mappedCarrier).toMatchObject({
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.Bug,
          dir: MS_DIRECTION.south,
        },
      },
    });
    expect(carriedCarrier?.serial).toBe(primedCarrierSerial);
    expect(session.state.internal.chipPos).toBe(pickupPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west));
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug && !creature.hidden)).toMatchObject({
      pos: chipPos,
      dir: MS_DIRECTION.west,
    });
    expect(session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "carried",
    )).toMatchObject({
      petCarrierState: {
        occupant: null,
      },
    });
  });

  it("auto-captures a pushed block into an unoccupied mapped pet carrier", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const blockPos = pos(9, 10);
    const carrierPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[blockPos]!.top.id = MS_TILE.Block_Static;
    cells[carrierPos]!.top.id = MS_TILE.PetCarrier;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, blockPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    const mappedCarrier = session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "map" && item.state.pos === carrierPos && item.state.z === 1,
    );

    expect(session.state.internal.chipPos).toBe(blockPos);
    expect(session.state.engine.map.cells[carrierPos]?.top.id).toBe(MS_TILE.PetCarrier);
    expect(session.state.internal.blocks.find((block) => !block.hidden && block.pos === carrierPos)).toBeUndefined();
    expect(mappedCarrier).toMatchObject({
      petCarrierState: {
        occupant: {
          actorId: MS_TILE.Block,
          dir: MS_DIRECTION.none,
        },
      },
    });
  });

  it("treats an occupied mapped pet carrier as a wall to a thrown bowling ball", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.PetCarrier;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    const mappedCarrier = session.state.internal.portableTools.portableItems.find(
      (item) => item.family === "pet-carrier" && item.state.mode === "map" && item.state.pos === eastPos && item.state.z === 1,
    );
    if (!mappedCarrier || mappedCarrier.family !== "pet-carrier") {
      throw new Error("expected mapped pet carrier");
    }
    mappedCarrier.petCarrierState = createPetCarrierState({
      occupant: {
        actorId: MS_TILE.Bug,
        dir: MS_DIRECTION.south,
      },
    });
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.BowlingBall_Still]);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(MS_TILE.PetCarrier);
    expect(mappedCarrier.petCarrierState).toMatchObject({
      occupant: {
        actorId: MS_TILE.Bug,
        dir: MS_DIRECTION.south,
      },
    });
  });

  it("throws a carried bowling ball into an empty forward cell through the portable action seam", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const thrownItem = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "attached");
    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const runtimeEntry = bowlingBall ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), bowlingBall.serial) : undefined;

    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(thrownItem).toMatchObject({
      family: "bowling-ball",
      tileId: MS_TILE.BowlingBall_Still,
      state: { mode: "attached", attachmentKind: "actor", attachmentId: bowlingBall?.serial },
      bowlingBallState: {
        mode: "moving",
        travelDirection: MS_DIRECTION.east,
      },
    });
    expect(bowlingBall).toMatchObject({
      id: MS_TILE.BowlingBall,
      pos: eastPos,
      dir: MS_DIRECTION.east,
    });
    expect(session.state.engine.map.cells[eastPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
    expect(runtimeEntry?.portableBacking).toEqual({
      family: "bowling-ball",
      portableItemSerial: thrownItem?.serial,
    });
    expect(runtimeEntry?.state.mode).toBe("moving");
    expect(runtimeEntry?.state.travelDirection).toBe(MS_DIRECTION.east);
  });

  it("collects an ICChip on the first landing square of a thrown bowling ball", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const chipItemPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipItemPos]!.top.id = MS_TILE.ICChip;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
        chipsNeeded: 1,
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);

    expect(session.state.engine.inventory.chipsNeeded).toBe(0);
    expect(bowlingBall).toMatchObject({
      id: MS_TILE.BowlingBall,
      pos: chipItemPos,
      dir: MS_DIRECTION.east,
    });
    expect(session.state.engine.map.cells[chipItemPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
  });

  it("keeps a carried bowling ball when the forward throw path is blocked", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const eastPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[eastPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.BowlingBall_Still]);
    expect(session.state.internal.portableTools.portableItems).toContainEqual(
      expect.objectContaining({
        family: "bowling-ball",
        tileId: MS_TILE.BowlingBall_Still,
        state: { mode: "carried" },
        bowlingBallState: expect.objectContaining({
          mode: "still",
        }),
      }),
    );
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
  });

  it("primes a carried bowling ball for a still drop when Chip picks up another portable item", () => {
    const cells = createEmptyCells();
    const chipPos = pos(9, 9);
    const pickupPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pickupPos]!.top.id = MS_TILE.Hook;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    const carried = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried");
    const primed = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "primed");

    expect(session.state.internal.chipPos).toBe(pickupPos);
    expect(carried).toMatchObject({
      family: "hook",
      tileId: MS_TILE.Hook,
    });
    expect(primed).toMatchObject({
      family: "bowling-ball",
      tileId: MS_TILE.BowlingBall_Still,
      state: { mode: "primed", pos: pickupPos, z: 1 },
      bowlingBallState: {
        mode: "still",
      },
    });
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.BowlingBall_Still,
      pos: pickupPos,
      z: 1,
    });
  });

  it("settles a replaced bowling ball on a teleport pickup tile before Chip teleports away", () => {
    const cells = createEmptyCells();
    const chipPos = pos(6, 19);
    const pickupPos = pos(7, 19);
    const preferredExitTeleportPos = pos(5, 19);
    const fallbackExitTeleportPos = pos(4, 19);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pickupPos]!.top.id = MS_TILE.BowlingBall_Still;
    cells[pickupPos]!.bottom.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[fallbackExitTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(session.state.engine.map.cells[pickupPos]?.top.id).toBe(MS_TILE.BowlingBall_Still);
    expect(session.state.internal.portableTools.primedToolDrop).toBeNull();
  });

  it("consumes a dropped sandbag into dirt when Chip leaves water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(12, 12);
    const eastPos = pos(13, 12);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[chipPos]!.bottom.id = MS_TILE.Water;

    const session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.boots[3] = 1;
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    const next = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.east, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(next.state.internal.chipPos).toBe(eastPos);
    expect(next.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Dirt);
    expect(next.state.engine.inventory.tools).toEqual([0]);
  });

  it("drops the replaced sandbag on the pickup tile after collecting another one", () => {
    const cells = createEmptyCells();
    const chipPos = pos(9, 9);
    const pickupPos = pos(10, 9);
    const exitPos = pos(11, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pickupPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipPos).toBe(pickupPos);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: pickupPos,
      z: 1,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(exitPos);
    expect(session.state.engine.map.cells[pickupPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
  });

  it("preserves portable item identities across a replacement pickup", () => {
    const cells = createEmptyCells();
    const chipPos = pos(9, 9);
    const pickupPos = pos(10, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[pickupPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const carriedSerial = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")?.serial;
    const pickupSerial = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "map" && item.state.pos === pickupPos && item.state.z === 1,
    )?.serial;

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    const carried = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried");
    const primed = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "primed");
    expect(carried?.serial).toBe(pickupSerial);
    expect(primed?.serial).toBe(carriedSerial);
  });

  it("settles an existing primed sandbag before priming the next replacement pickup", () => {
    const cells = createEmptyCells();
    const chipPos = pos(9, 9);
    const firstPickupPos = pos(10, 9);
    const secondPickupPos = pos(11, 9);
    const exitPos = pos(12, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[firstPickupPos]!.top.id = MS_TILE.Sandbag;
    cells[secondPickupPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipPos).toBe(firstPickupPos);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: firstPickupPos,
      z: 1,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipPos).toBe(secondPickupPos);
    expect(session.state.engine.map.cells[firstPickupPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: secondPickupPos,
      z: 1,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipPos).toBe(exitPos);
    expect(session.state.engine.map.cells[secondPickupPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
  });

  it("settles a primed sandbag before priming the next bowling-ball replacement pickup", () => {
    const cells = createEmptyCells();
    const chipPos = pos(9, 9);
    const firstPickupPos = pos(10, 9);
    const secondPickupPos = pos(11, 9);
    const exitPos = pos(12, 9);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[firstPickupPos]!.top.id = MS_TILE.BowlingBall_Still;
    cells[secondPickupPos]!.top.id = MS_TILE.BowlingBall_Still;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    expect(session.state.internal.chipPos).toBe(firstPickupPos);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: firstPickupPos,
      z: 1,
    });

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(secondPickupPos);
    expect(session.state.engine.map.cells[firstPickupPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.map.cells[firstPickupPos]?.bottom.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.BowlingBall_Still,
      pos: secondPickupPos,
      z: 1,
    });
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.BowlingBall_Still]);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(exitPos);
    expect(session.state.engine.map.cells[secondPickupPos]?.top.id).toBe(MS_TILE.BowlingBall_Still);
    expect(session.state.internal.portableTools.primedToolDrop).toBeNull();
  });

  it("keeps a dropped sandbag's portable item identity when it settles on a teleport origin", () => {
    const cells = createEmptyCells();
    const chipPos = pos(6, 19);
    const entryTeleportPos = pos(7, 19);
    const preferredExitTeleportPos = pos(5, 19);
    const fallbackExitTeleportPos = pos(4, 19);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[entryTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[preferredExitTeleportPos]!.top.id = MS_TILE.Teleport;
    cells[fallbackExitTeleportPos]!.top.id = MS_TILE.Teleport;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    const carriedSerial = session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")?.serial;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(MS_DIRECTION.east, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const settled = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "map" && item.state.pos === chipPos && item.state.z === 1,
    );
    expect(session.state.internal.chipPos).toBe(preferredExitTeleportPos);
    expect(session.state.engine.map.cells[chipPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(settled?.serial).toBe(carriedSerial);
  });

  it("collects a sandbag when Chip falls from unsupported air", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(8, 8);
    lower[chipPos]!.top.id = MS_TILE.Sandbag;
    upper[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    expect(session.state.internal.chipZ).toBe(1);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "carried")?.tileId).toBe(
      MS_TILE.Sandbag,
    );
  });

  it("keeps a block supported over a sandbag in air", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const blockPos = pos(9, 8);
    lower[blockPos]!.top.id = MS_TILE.Sandbag;
    upper[blockPos]!.top.id = MS_TILE.Block_Static;
    upper[blockPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [blockPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden);
    expect(block?.z).toBe(2);
    expect(block?.pos).toBe(blockPos);
    expect(session.state.engine.map.layers?.[0]?.cells[blockPos]?.top.id).toBe(MS_TILE.Sandbag);
    expect(session.state.engine.map.layers?.[1]?.cells[blockPos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("drops a non-player after Chip removes its supporting sandbag and collides on landing", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(12, 8);
    const sharedPos = pos(13, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    lower[sharedPos]!.top.id = MS_TILE.Sandbag;
    upper[sharedPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    upper[sharedPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [sharedPos], hintText: "" },
        ],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(sharedPos);
    expect(session.state.engine.inventory.tools).toEqual([MS_TILE.Sandbag]);

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bug = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug);
    expect(session.state.internal.chipStatus).toBe("collided");
    expect(bug?.z).toBe(1);
    expect(bug?.pos).toBe(sharedPos);
  });

  it("treats a primed tool drop as a wall to adjacent MS creatures", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const tankPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[tankPos]!.top.id = msCreatureTile(MS_TILE.Tank, MS_DIRECTION.west);

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, tankPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const tank = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Tank && !creature.hidden);
    expect(session.state.internal.chipStatus).toBe("okay");
    expect(tank?.pos).toBe(tankPos);
    expect(session.state.internal.portableTools.primedToolDrop).toMatchObject({
      tileId: MS_TILE.Sandbag,
      pos: chipPos,
      z: 1,
    });
  });

  it("supports an MS block above Chip while a tool drop is primed", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const chipPos = pos(11, 8);
    lower[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    upper[chipPos]!.top.id = MS_TILE.Block_Static;
    upper[chipPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [chipPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [chipPos], hintText: "" },
        ],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.Sandbag];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const block = session.state.internal.blocks.find((entry) => !entry.hidden && entry.pos === chipPos);
    expect(session.state.internal.chipStatus).toBe("okay");
    expect(block?.z).toBe(2);
    expect(session.state.engine.map.layers?.[1]?.cells[chipPos]?.top.id).toBe(MS_TILE.Block_Static);
  });

  it("lets a bowling ball collect a key and chip, then spend the key opening a door", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 1);
    const keyPos = pos(4, 1);
    const chipItemPos = pos(5, 1);
    const doorPos = pos(6, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[keyPos]!.top.id = MS_TILE.Key_Red;
    cells[chipItemPos]!.top.id = MS_TILE.ICChip;
    cells[doorPos]!.top.id = MS_TILE.Door_Red;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        chipsNeeded: 1,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );

    for (let tick = 0; tick < 20; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const runtimeEntry = bowlingBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), bowlingBall.serial)
      : undefined;

    expect(session.state.engine.inventory.chipsNeeded).toBe(0);
    expect(session.state.engine.map.cells[keyPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[chipItemPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[doorPos]?.top.id).toBe(MS_TILE.Empty);
    expect(runtimeEntry?.state.localInventory).toEqual({
      keys: [0, 0, 0, 0],
      boots: [0, 0, 0, 0],
    });
  });

  it("lets a bowling ball keep moving after collecting water boots and entering water", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 1);
    const bootsPos = pos(4, 1);
    const waterPos = pos(5, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[bootsPos]!.top.id = MS_TILE.Boots_Water;
    cells[waterPos]!.top.id = MS_TILE.Water;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );

    for (let tick = 0; tick < 10; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const runtimeEntry = bowlingBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), bowlingBall.serial)
      : undefined;

    expect(bowlingBall).toBeTruthy();
    expect(runtimeEntry?.state.localInventory).toEqual({
      keys: [0, 0, 0, 0],
      boots: [0, 0, 0, 1],
    });
  });

  it("preserves a bowling ball's keys through a burglar while clearing its boots", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 1);
    const keyPos = pos(4, 1);
    const bootsPos = pos(5, 1);
    const burglarPos = pos(6, 1);
    const doorPos = pos(7, 1);
    const waterPos = pos(8, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[keyPos]!.top.id = MS_TILE.Key_Green;
    cells[bootsPos]!.top.id = MS_TILE.Boots_Water;
    cells[burglarPos]!.top.id = MS_TILE.Burglar;
    cells[doorPos]!.top.id = MS_TILE.Door_Green;
    cells[waterPos]!.top.id = MS_TILE.Water;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );

    for (let tick = 0; tick < 24; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[doorPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[waterPos]?.top.id).toBe(MS_TILE.Water);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
  });

  it("activates a still bowling ball from map state when it starts on force floor", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(4, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = MS_TILE.BowlingBall_Still;
    cells[bowlingBallPos]!.bottom.id = MS_TILE.Slide_East;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);

    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const attachedPortable = bowlingBall
      ? session.state.internal.portableTools.portableItems.find(
          (item) => item.state.mode === "attached" && item.state.attachmentKind === "actor" && item.state.attachmentId === bowlingBall.serial,
        )
      : undefined;

    expect(bowlingBall).toBeTruthy();
    expect(attachedPortable?.family).toBe("bowling-ball");
    expect(session.state.internal.portableTools.portableItems.find((item) => item.state.mode === "map" && item.tileId === MS_TILE.BowlingBall_Still)).toBeUndefined();
  });

  it("reverts a blocked moving bowling ball to still map state while preserving local inventory", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const keyPos = pos(3, 1);
    const wallPos = pos(4, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[keyPos]!.top.id = MS_TILE.Key_Red;
    cells[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );
    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const reverted = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "map" && item.tileId === MS_TILE.BowlingBall_Still && item.state.pos === keyPos && item.state.z === 1,
    );

    expect(session.state.engine.map.cells[keyPos]?.top.id).toBe(MS_TILE.BowlingBall_Still);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(reverted).toMatchObject({
      family: "bowling-ball",
      bowlingBallState: {
        mode: "still",
        localInventory: {
          keys: [1, 0, 0, 0],
          boots: [0, 0, 0, 0],
        },
      },
    });
  });

  it("destroys both a moving bowling ball and a still portable item on contact", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const sandbagPos = pos(4, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[sandbagPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );
    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[sandbagPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.internal.portableTools.portableItems.find((item) => item.tileId === MS_TILE.Sandbag)).toBeUndefined();
  });

  it("destroys a monster when a moving bowling ball enters it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 1);
    const monsterPos = pos(4, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[monsterPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    cells[monsterPos]!.bottom.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos, monsterPos],
      }),
    );

    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.engine.map.cells[monsterPos]?.top.id).toBe(MS_TILE.Beartrap);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug && !creature.hidden)).toBeUndefined();
  });

  it("throws a carried bowling ball through a green door using the bowling ball's local key inventory", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const doorPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[doorPos]!.top.id = MS_TILE.Door_Green;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    const carried = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "carried" && item.family === "bowling-ball",
    );
    expect(carried?.bowlingBallState).toBeTruthy();
    if (!carried?.bowlingBallState?.localInventory) {
      throw new Error("expected carried bowling ball local inventory");
    }
    carried.bowlingBallState.localInventory.keys[3] = 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(session.state.engine.map.cells[doorPos]?.bottom.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toMatchObject({
      pos: doorPos,
      dir: MS_DIRECTION.east,
    });
  });

  it("throws a carried bowling ball through a same-colored non-green door using the bowling ball's local key inventory", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const doorPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[doorPos]!.top.id = MS_TILE.Door_Red;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    const carried = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "carried" && item.family === "bowling-ball",
    );
    if (!carried?.bowlingBallState?.localInventory) {
      throw new Error("expected carried bowling ball local inventory");
    }
    carried.bowlingBallState.localInventory.keys[0] = 1;

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const runtimeEntry = session.state.internal.creatures.find(
      (creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden,
    );

    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(runtimeEntry).toMatchObject({
      pos: doorPos,
      dir: MS_DIRECTION.east,
    });
  });

  it("throws a carried bowling ball into an empty clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const clonerPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[clonerPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const sourceSerial = session.state.internal.cloneSourceSerialByPosition.get(`1:${clonerPos}`);
    const portable =
      typeof sourceSerial === "number"
        ? session.state.internal.portableTools.portableItems.find(
            (item) => item.state.mode === "attached" && item.state.attachmentKind === "actor" && item.state.attachmentId === sourceSerial,
          )
        : undefined;
    const heldCreature =
      typeof sourceSerial === "number"
        ? session.state.internal.creatures.find((creature) => creature.serial === sourceSerial)
        : undefined;

    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(sourceSerial).toBeDefined();
    expect(portable?.family).toBe("bowling-ball");
    expect(heldCreature).toMatchObject({
      pos: clonerPos,
      dir: MS_DIRECTION.east,
    });
    expect(heldCreature?.hidden).toBe(true);
    expect(session.state.engine.map.cells[clonerPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
  });

  it("keeps native Teeth out of an empty tile over a clone machine", () => {
    const cells = createEmptyCells();
    for (const cell of cells) {
      cell.top.id = MS_TILE.Wall;
    }
    const teethPos = pos(5, 5);
    const clonerPos = pos(6, 5);
    const chipPos = pos(10, 5);
    cells[teethPos]!.top.id = msCreatureTile(MS_TILE.Teeth, MS_DIRECTION.east);
    cells[clonerPos]!.top.id = MS_TILE.Empty;
    cells[clonerPos]!.bottom.id = MS_TILE.CloneMachine;
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);

    const session = advanceMsTicksForTest(
      createMsInteractiveSession(
        createRequest(),
        createLevel({ cells, creaturePositions: [teethPos] }),
      ),
      9,
    );

    // Native canmakemove rejects a buried CloneMachine, even beneath Empty.
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Teeth)?.pos).toBe(teethPos);
    expect(session.state.engine.map.cells[clonerPos]!.top.id).toBe(MS_TILE.Empty);
    expect(session.state.engine.map.cells[clonerPos]!.bottom.id).toBe(MS_TILE.CloneMachine);
  });

  it("lets a moving bowling ball enter and stay on a clone machine", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(8, 10);
    const clonerPos = pos(9, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[clonerPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );

    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const sourceSerial = session.state.internal.cloneSourceSerialByPosition.get(`1:${clonerPos}`);
    const heldCreature =
      typeof sourceSerial === "number"
        ? session.state.internal.creatures.find((creature) => creature.serial === sourceSerial)
        : undefined;

    expect(sourceSerial).toBeDefined();
    expect(heldCreature).toMatchObject({
      id: MS_TILE.BowlingBall,
      pos: clonerPos,
      dir: MS_DIRECTION.east,
      hidden: true,
    });
    expect(session.state.engine.map.cells[clonerPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[clonerPos]?.bottom.id).toBe(MS_TILE.CloneMachine);
  });

  it("throws a carried bowling ball into an adjacent portable item and destroys both", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const sandbagPos = pos(2, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[sandbagPos]!.top.id = MS_TILE.Sandbag;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    expect(session.state.engine.inventory.tools).toEqual([0]);
    expect(session.state.engine.map.cells[sandbagPos]?.top.id).toBe(MS_TILE.Empty);
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.internal.portableTools.portableItems.find((item) => item.tileId === MS_TILE.Sandbag)).toBeUndefined();
  });

  it("treats ice as normal floor for a bowling ball with ice boots", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 3);
    const icePos = pos(4, 3);
    const exitPos = pos(5, 3);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[icePos]!.top.id = MS_TILE.Ice;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );
    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const runtimeEntry = bowlingBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), bowlingBall.serial) as MsStatefulActorRuntimeEntry | undefined
      : undefined;
    const localInventory = runtimeEntry?.state.localInventory;
    expect(localInventory).toBeTruthy();
    localInventory!.boots[0] = 1;

    for (let tick = 0; tick < 12; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toMatchObject({
      pos: exitPos,
      dir: MS_DIRECTION.east,
    });
  });

  it("treats force floors as normal floor for a bowling ball with force boots", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(3, 5);
    const slidePos = pos(4, 5);
    const exitPos = pos(5, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[slidePos]!.top.id = MS_TILE.Slide_North;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );
    const bowlingBall = session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden);
    const runtimeEntry = bowlingBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), bowlingBall.serial) as MsStatefulActorRuntimeEntry | undefined
      : undefined;
    const localInventory = runtimeEntry?.state.localInventory;
    expect(localInventory).toBeTruthy();
    localInventory!.boots[1] = 1;

    for (let tick = 0; tick < 12; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toMatchObject({
      pos: exitPos,
      dir: MS_DIRECTION.east,
    });
  });

  it("denies Chip entry when chasing a moving bowling ball from behind", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const bowlingBallPos = pos(2, 1);
    const wallPos = pos(3, 1);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    cells[wallPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        creaturePositions: [chipPos, bowlingBallPos],
      }),
    );

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);

    expect(session.state.internal.chipPos).toBe(chipPos);
    expect(session.state.internal.chipStatus).toBe("okay");
  });

  it("holds a moving bowling ball in a beartrap and resumes its direction on release", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const buttonPos = pos(2, 1);
    const bowlingBallPos = pos(4, 5);
    const trapPos = pos(5, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[bowlingBallPos]!.top.id = MS_TILE.BowlingBall_Still;
    cells[bowlingBallPos]!.bottom.id = MS_TILE.Slide_East;
    cells[trapPos]!.top.id = MS_TILE.Beartrap;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const trappedBall = session.state.internal.creatures.find(
      (creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden,
    );
    const trappedRuntimeEntry = trappedBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), trappedBall.serial) as MsStatefulActorRuntimeEntry | undefined
      : undefined;

    expect(trappedBall?.pos).toBe(trapPos);
    expect(trappedRuntimeEntry?.state.mode).toBe("moving");

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const releasedBall = session.state.internal.creatures.find(
      (creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden,
    );
    const releasedRuntimeEntry = releasedBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), releasedBall.serial) as MsStatefulActorRuntimeEntry | undefined
      : undefined;

    expect(releasedBall?.pos).toBeGreaterThan(trapPos);
    expect(releasedBall?.dir).toBe(MS_DIRECTION.east);
    expect(releasedRuntimeEntry?.state.mode).toBe("moving");
  });

  it("reverts a trapped moving bowling ball to still mode when a blocked release fails", () => {
    const cells = createEmptyCells();
    const chipPos = pos(1, 1);
    const buttonPos = pos(2, 1);
    const bowlingBallPos = pos(4, 5);
    const trapPos = pos(5, 5);
    const blockedExitPos = pos(6, 5);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[buttonPos]!.top.id = MS_TILE.Button_Brown;
    cells[bowlingBallPos]!.top.id = MS_TILE.BowlingBall_Still;
    cells[bowlingBallPos]!.bottom.id = MS_TILE.Slide_East;
    cells[trapPos]!.top.id = MS_TILE.Beartrap;
    cells[blockedExitPos]!.top.id = MS_TILE.Wall;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        traps: [{ from: buttonPos, to: trapPos }],
        creaturePositions: [chipPos],
      }),
    );

    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const trappedBall = session.state.internal.creatures.find(
      (creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden,
    );
    const trappedRuntimeEntry = trappedBall
      ? findStatefulActorRuntime(msStatefulActorsForTest(session.state), trappedBall.serial) as MsStatefulActorRuntimeEntry | undefined
      : undefined;
    trappedRuntimeEntry!.state.localInventory = {
      keys: [0, 1, 0, 0],
      boots: [0, 0, 1, 0],
    };

    session = advanceMsInteractiveSession(session, MS_DIRECTION.east);
    for (let tick = 0; tick < 8; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const reverted = session.state.internal.portableTools.portableItems.find(
      (item) => item.state.mode === "map" && item.tileId === MS_TILE.BowlingBall_Still && item.state.pos === trapPos && item.state.z === 1,
    );

    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.engine.map.cells[trapPos]?.top.id).toBe(MS_TILE.BowlingBall_Still);
    expect(reverted).toBeDefined();
    expect(reverted?.bowlingBallState?.localInventory).toEqual({
      keys: [0, 1, 0, 0],
      boots: [0, 0, 1, 0],
    });
  });

  it("continues in its travel direction after falling from air and destroys a target on landing path", () => {
    const lower = createEmptyCells();
    const upper = createEmptyCellsAtZ(2);
    const bowlingBallPos = pos(10, 8);
    const targetPos = pos(11, 8);
    lower[targetPos]!.top.id = msCreatureTile(MS_TILE.Bug, MS_DIRECTION.west);
    upper[bowlingBallPos]!.top.id = msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east);
    upper[bowlingBallPos]!.bottom.id = MS_TILE.Air;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells: lower,
        creaturePositions: [targetPos],
        layers: [
          { z: 1, cells: lower, traps: [], cloners: [], creaturePositions: [targetPos], hintText: "" },
          { z: 2, cells: upper, traps: [], cloners: [], creaturePositions: [bowlingBallPos], hintText: "" },
        ],
      }),
    );

    for (let tick = 0; tick < 14; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)).toBeUndefined();
    expect(session.state.internal.creatures.find((creature) => creature.id === MS_TILE.Bug && !creature.hidden)).toBeUndefined();
    expect(session.state.engine.map.cells[targetPos]?.top.id).toBe(MS_TILE.Empty);
  });

  it("deep clones bowling-ball local inventory when a clone machine releases it", () => {
    const cells = createEmptyCells();
    const chipPos = pos(8, 10);
    const buttonPos = pos(7, 10);
    const clonerPos = pos(9, 10);
    const exitPos = pos(10, 10);
    cells[chipPos]!.top.id = msCreatureTile(MS_TILE.Chip, MS_DIRECTION.east);
    cells[buttonPos]!.top.id = MS_TILE.Button_Red;
    cells[clonerPos]!.bottom.id = MS_TILE.CloneMachine;

    let session = createMsInteractiveSession(
      createRequest(),
      createLevel({
        cells,
        cloners: [{ from: buttonPos, to: clonerPos }],
        creaturePositions: [chipPos],
      }),
    );
    session.state.engine.inventory.tools = [MS_TILE.BowlingBall_Still];

    session = advanceMsInteractiveSession(
      session,
      encodeRuntimeInputCode(GAME_INPUT_CODES.none, GAME_INPUT_MODIFIER_MASKS.action1),
    );

    const sourceSerial = session.state.internal.cloneSourceSerialByPosition.get(`1:${clonerPos}`);
    const sourceRuntimeEntry =
      typeof sourceSerial === "number"
        ? (findStatefulActorRuntime(msStatefulActorsForTest(session.state), sourceSerial) as MsStatefulActorRuntimeEntry | undefined)
        : undefined;
    const sourcePortable =
      typeof sourceSerial === "number"
        ? session.state.internal.portableTools.portableItems.find(
            (item) => item.state.mode === "attached" && item.state.attachmentKind === "actor" && item.state.attachmentId === sourceSerial,
          )
        : undefined;

    sourceRuntimeEntry!.state.localInventory = {
      keys: [0, 1, 0, 0],
      boots: [0, 0, 1, 0],
    };
    expect(sourcePortable?.bowlingBallState?.mode).toBe("moving");
    expect(sourceSerial).toBeDefined();

    session = advanceMsInteractiveSession(session, MS_DIRECTION.west);
    for (let tick = 0; tick < 5; tick += 1) {
      session = advanceMsInteractiveSession(session, MS_DIRECTION.none);
    }

    const liveBowlingBalls = session.state.internal.creatures
      .filter((creature) => creature.id === MS_TILE.BowlingBall && !creature.hidden)
      .sort((left, right) => left.pos - right.pos);
    const bowlingBallPortables = session.state.internal.portableTools.portableItems.filter((item) => item.family === "bowling-ball");
    const heldSourcePortable = typeof sourceSerial === "number"
      ? bowlingBallPortables.find(
          (item) => item.state.mode === "attached" && item.state.attachmentKind === "actor" && item.state.attachmentId === sourceSerial,
        )
      : undefined;
    const clonePortable = liveBowlingBalls[0]
      ? bowlingBallPortables.find(
          (item) =>
            item.state.mode === "attached" &&
            item.state.attachmentKind === "actor" &&
            item.state.attachmentId === liveBowlingBalls[0]!.serial,
        )
      : undefined;
    const runtimeEntries = liveBowlingBalls.map((creature) =>
      findStatefulActorRuntime(msStatefulActorsForTest(session.state), creature.serial) as MsStatefulActorRuntimeEntry | undefined,
    );

    expect(bowlingBallPortables).toHaveLength(2);
    expect(heldSourcePortable?.bowlingBallState?.localInventory).toEqual({
      keys: [0, 1, 0, 0],
      boots: [0, 0, 1, 0],
    });
    expect(clonePortable?.bowlingBallState?.mode).toBe("moving");
    expect(clonePortable?.bowlingBallState?.localInventory).toEqual({
      keys: [0, 1, 0, 0],
      boots: [0, 0, 1, 0],
    });
    expect(session.state.internal.cloneSourceSerialByPosition.get(`1:${clonerPos}`)).toBe(sourceSerial);
    expect(liveBowlingBalls).toHaveLength(1);
    expect(liveBowlingBalls[0]?.pos).toBe(exitPos);
    expect(session.state.engine.map.cells[clonerPos]?.bottom.id).toBe(MS_TILE.CloneMachine);
    expect(session.state.engine.map.cells[clonerPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
    expect(session.state.engine.map.cells[exitPos]?.top.id).toBe(msCreatureTile(MS_TILE.BowlingBall, MS_DIRECTION.east));
    for (const runtimeEntry of runtimeEntries) {
      expect(runtimeEntry?.state.localInventory).toEqual({
        keys: [0, 1, 0, 0],
        boots: [0, 0, 1, 0],
      });
    }
  });
});
