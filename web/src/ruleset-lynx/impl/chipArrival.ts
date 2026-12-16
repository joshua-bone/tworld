import type { EngineState } from "@game-core/api/model";
import { recordHintTrail } from "@game-core/impl/hintTrail";
import {
  completedArrival,
  noArrival,
  resolvedArrival,
  type ArrivalResult,
} from "@game-core/api/movementOutcomes";
import {
  lynxButtonAction,
  lynxTileForcedFloorKind,
} from "@ruleset-lynx/impl/catalog";
import { MS_DIRECTION, MS_GRID_WIDTH, MS_TILE } from "@ruleset-ms/api/tiles";
import { type LynxChipEnterTileBehaviorContext } from "@ruleset-lynx/impl/chipEnterBehavior";
import { type LynxChipFinishEnterTileBehaviorContext } from "@ruleset-lynx/impl/elements/tiles/concrete/registration";
import { lookupLynxTileLifecyclePhase } from "@ruleset-lynx/impl/tileLifecycleRegistration";
import type {
  LynxEndGameResult,
  LynxEndGameState,
} from "@ruleset-lynx/impl/turnState";
import type { LynxMoveKind } from "@ruleset-lynx/impl/verticalMovement";
import type { LynxNativeCausalEventSeed } from "@ruleset-lynx/impl/causalEvents";

export interface LynxCompletedChipMoveContext {
  state: EngineState;
  soundBits: {
    doorOpened: number;
    socketOpened: number;
    tileEmptied: number;
    wallCreated: number;
    bootsStolen: number;
    itemCollected: number;
    icCollected: number;
    trapEntered: number;
    chipWins: number;
  };
  resolveButtonEffects(pos: number, tileId: number): number;
  applyThiefHook(): boolean;
  queueCollectedTool(pos: number, tileId: number): void;
  springTrap(pos: number): void;
  hasBoot(tileId: number): boolean;
  applyIceWallTurn(dir: number, floorId: number): number;
  activeLayerZ(): number;
  hintText?(): string;
  recordCausalEvent?(event: LynxNativeCausalEventSeed): void;
  failChip(
    chipPos: number,
    chipDir: number,
    endGameTicksElapsed: number | null,
    endGameResult: LynxEndGameResult | null,
    endGameAnimationTileId: number | null,
    endGameAnimationFrame: number | null,
    reason: "drowned" | "burned" | "bombed",
    hazardTileId: number,
  ): LynxEndGameState & { chipPos: number };
  startCompletedEndGame(
    endGameTicksElapsed: number | null,
    endGameResult: LynxEndGameResult | null,
    endGameAnimationTileId: number | null,
    endGameAnimationFrame: number | null,
  ): LynxEndGameState;
}

function isLynxIce(tileId: number): boolean {
  return lynxTileForcedFloorKind(tileId) === "ice";
}

function isLynxSlide(tileId: number): boolean {
  return lynxTileForcedFloorKind(tileId) === "slide";
}

function planarOrigin(pos: number, dir: number): number | null {
  switch (dir) {
    case MS_DIRECTION.north: return pos + MS_GRID_WIDTH;
    case MS_DIRECTION.east: return pos - 1;
    case MS_DIRECTION.south: return pos - MS_GRID_WIDTH;
    case MS_DIRECTION.west: return pos + 1;
    default: return null;
  }
}

export function applyLynxChipArrivalEffects(
  context: Pick<
    LynxCompletedChipMoveContext,
    | "state"
    | "soundBits"
    | "resolveButtonEffects"
    | "applyThiefHook"
    | "queueCollectedTool"
    | "activeLayerZ"
    | "recordCausalEvent"
  >,
  pos: number,
): ArrivalResult {
  let soundEffects = 0;
  let resolved = false;
  let completed = false;

  for (let depth = 0; depth < 8; depth += 1) {
    const cell = context.state.map.cells[pos];
    if (!cell) {
      break;
    }

    const enteredTileId = cell.top.id;
    const topStateBeforeResolution = cell.top.state;
    let continueIntoRevealedLowerTile = false;
    const beginEnter = lookupLynxTileLifecyclePhase(enteredTileId, "begin-enter");
    if (beginEnter === null) {
      break;
    }
    const behaviorContext: LynxChipEnterTileBehaviorContext = {
      phase: "begin-enter",
      tileId: enteredTileId,
      actorId: MS_TILE.Chip,
      runtime: context,
      pos,
      soundEffects,
      resolved,
      completed,
      continueIntoRevealedLowerTile,
    };
    beginEnter(behaviorContext);
    soundEffects = behaviorContext.soundEffects;
    resolved = behaviorContext.resolved;
    completed = behaviorContext.completed;
    continueIntoRevealedLowerTile = behaviorContext.continueIntoRevealedLowerTile;
    if (
      completed ||
      !continueIntoRevealedLowerTile ||
      (cell.top.id === enteredTileId && cell.top.state === topStateBeforeResolution)
    ) {
      break;
    }
  }

  if (completed) {
    return completedArrival(soundEffects);
  }
  if (resolved) {
    return resolvedArrival(soundEffects);
  }
  return noArrival(soundEffects);
}

export function applyCompletedLynxChipMove(
  context: LynxCompletedChipMoveContext,
  chipPos: number,
  chipDir: number,
  chipMoveKind: LynxMoveKind,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
): LynxEndGameState & { chipPos: number; chipDir: number } {
  const activeZ = context.activeLayerZ();
  const moveOrigin = chipMoveKind === "planar" ? planarOrigin(chipPos, chipDir) : null;
  const originFloor = moveOrigin === null
    ? null
    : context.state.map.cells[moveOrigin]?.top.id ?? MS_TILE.Empty;
  const movementRole = chipMoveKind !== "planar"
    || (originFloor !== null && isLynxSlide(originFloor) && !context.hasBoot(MS_TILE.Boots_Slide))
    || (originFloor !== null && isLynxIce(originFloor) && !context.hasBoot(MS_TILE.Boots_Ice))
    ? "forced" as const
    : "self" as const;
  const resolvedFloorAtCommit = context.state.map.cells[chipPos]?.top.id ?? MS_TILE.Empty;
  context.recordCausalEvent?.({
    kind: "move-completed",
    actorId: MS_TILE.Chip,
    actorSerial: null,
    tileId: resolvedFloorAtCommit,
    direction: chipDir,
    movementRole,
    before: moveOrigin === null ? null : { pos: moveOrigin, z: activeZ },
    after: { pos: chipPos, z: activeZ },
    phase: "movement-commit",
  });
  const arrival = applyLynxChipArrivalEffects(context, chipPos);
  context.state.soundEffects |= arrival.soundEffects;
  if (arrival.status === "completed" && endGameTicksElapsed === null) {
    context.recordCausalEvent?.({
      kind: "complete-level",
      actorId: MS_TILE.Chip,
      actorSerial: null,
      tileId: resolvedFloorAtCommit,
      direction: chipDir,
      before: { pos: chipPos, z: activeZ },
      after: { pos: chipPos, z: activeZ },
      phase: "terminal-latch",
    });
    const endGame = context.startCompletedEndGame(
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
    );
    endGameTicksElapsed = endGame.endGameTicksElapsed;
    endGameResult = endGame.endGameResult;
    endGameAnimationTileId = endGame.endGameAnimationTileId;
    endGameAnimationFrame = endGame.endGameAnimationFrame;
  }

  const resolvedFloorAfterMove = context.state.map.cells[chipPos]?.top.id ?? MS_TILE.Empty;
  const finishEnter = lookupLynxTileLifecyclePhase(resolvedFloorAfterMove, "complete-enter");
  if (finishEnter !== null) {
    const behaviorContext: LynxChipFinishEnterTileBehaviorContext = {
      phase: "complete-enter",
      tileId: resolvedFloorAfterMove,
      actorId: MS_TILE.Chip,
      runtime: context,
      chipPos,
      chipDir,
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
      finished: false,
    };
    finishEnter(behaviorContext);
    chipPos = behaviorContext.chipPos;
    endGameTicksElapsed = behaviorContext.endGameTicksElapsed;
    endGameResult = behaviorContext.endGameResult;
    endGameAnimationTileId = behaviorContext.endGameAnimationTileId;
    endGameAnimationFrame = behaviorContext.endGameAnimationFrame;
    if (behaviorContext.finished) {
      return {
        chipPos,
        chipDir,
        endGameTicksElapsed,
        endGameResult,
        endGameAnimationTileId,
        endGameAnimationFrame,
      };
    }
  }

  recordHintTrail(context.state, context.hintText?.() ?? "", chipPos, activeZ);

  if (lynxButtonAction(resolvedFloorAfterMove) === "spring-trap") {
    context.springTrap(chipPos);
  }
  if (chipMoveKind !== "air" && isLynxIce(resolvedFloorAfterMove) && !context.hasBoot(MS_TILE.Boots_Ice)) {
    chipDir = context.applyIceWallTurn(chipDir, resolvedFloorAfterMove);
  }

  return {
    chipPos,
    chipDir,
    endGameTicksElapsed,
    endGameResult,
    endGameAnimationTileId,
    endGameAnimationFrame,
  };
}
