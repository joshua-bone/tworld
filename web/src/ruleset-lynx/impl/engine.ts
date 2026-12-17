import type { EngineMapCell, EngineState } from "@game-core/api/model";
import type { InteractiveGameTileOverlayKind } from "@game-core/api/interactive";
import type { GameDebugPhaseSnapshot, GameDebugTrace } from "@game-core/api/debug";
import { cloneBowlingBallState } from "@game-core/impl/bowlingBall";
import { recordHintTrail } from "@game-core/impl/hintTrail";
import { lynxActorPlanningPolicy, lynxTankPolicy } from "@ruleset-lynx/impl/catalogActors";
import { coordinateSmartTeethRoutes, type SmartTeethAgent, type SmartTeethNode } from "@game-core/impl/smartTeethPathfinding";
import { lynxSmartTeethNeighbors, resolveLynxSmartTeethPendingTeleport, type LynxSmartTeethProbeContext } from "@ruleset-lynx/impl/smartTeeth";
import { findHiddenActorAtPosition, findVisibleActorAtPosition, storeActorInReusableHiddenSlot } from "@game-core/impl/actors";
import {
  addTopTileFlags,
  cloneBoardCells,
  hasTopTileFlags,
  promoteBottomTile,
  removeTopTileFlags,
  replaceTopTile,
  topTileIdOr,
} from "@game-core/impl/board";
import {
  OCCUPANCY_TARGET_KIND,
  occupancyAllowsChipTeleportExitCollision,
  type OccupancyTarget,
} from "@game-core/impl/occupancy";
import {
  advanceToCell,
  advancePositionIfPossible,
  canAdvancePosition as canAdvanceLynxPosition,
  directionCode,
  directionName,
  isDiagonalInput,
  isDirectionalInput,
  isPositionInBounds as inBounds,
  normalizeCardinalDirection as normalizeDirection,
  nextPosition,
  reverseDirection as backDirection,
  roundedBoardPosition,
} from "@game-core/impl/grid";
import {
  createArrayTurnDebugPhaseRecorder,
  TURN_DEBUG_PHASE,
  TURN_PHASE,
  recordTurnDebugPhase,
  runTurnPhaseHandlers,
  type TurnDebugPhaseName,
  type TurnDebugPhaseRecorder,
} from "@game-core/api/turnPhases";
import {
  arrivalCompleted,
  blockedMovement,
  collided,
  collisionOccurred,
  completedArrival,
  movedMovement,
  movementDidSucceed,
  noArrival,
  noCollision,
  removedOnArrival,
  resolvedArrival,
  type ArrivalResult,
  type CollisionResult,
  type MovementAttemptResult,
} from "@game-core/api/movementOutcomes";
import { hasVerticalSupport } from "@game-core/api/verticalMovement";
import { advanceTimer, createInitialEngineTimer, stopAtClockLimit, syncTimerSecondsPlayed } from "@game-core/impl/timer";
import { mapHash } from "@game-core/impl/hash";
import {
  actorInventoryClearBoots,
  actorInventoryClearTools,
  actorInventoryHasBoot,
  actorInventoryUseKey,
  type ActorLocalInventoryOwner,
} from "@game-core/impl/actorLocalInventory";
import { createReplayPlan, createRuntimeCommand, plannedReplayInput, recordManualMove, runtimeCommandName } from "@game-core/api/playback";
import { decodeRuntimeInputCode, GAME_INPUT_MODIFIER_MASKS, getGameInputNameFromCode } from "@game-core/api/command";
import { engineStateToSnapshot } from "@game-core/impl/snapshot";
import { createGameDebugTrace, createGameTrace } from "@game-core/impl/trace";
import {
  createStatefulActorRuntimeStore,
  type StatefulActorRuntimeEntry,
  type StatefulActorRuntimeStore,
} from "@game-core/impl/statefulActorRuntime";
import { projectLynxDebugPhaseSnapshot } from "@ruleset-lynx/impl/debugProjection";
import {
  resolveLynxChipInputDirection,
  selectLynxChipMoveForTick,
  shouldSuppressLynxChipMoveSelectionForHeldTrapArrival,
  suppressLynxChipMoveSelectionForHeldTrapArrival,
  type LynxChipMoveSelection,
} from "@ruleset-lynx/impl/chipInput";
import {
  applyCompletedLynxChipMove as applyCompletedLynxChipMoveWithContext,
} from "@ruleset-lynx/impl/chipArrival";
import {
  attachLynxNativeCausalWriter,
  recordLynxNativeCausalEvent,
  type LynxCausalEventOptions,
  type LynxNativeCausalEvent,
  type LynxNativeCausalEventSeed,
} from "@ruleset-lynx/impl/causalEvents";
import {
  advanceLynxChipTrapRelease as advanceLynxChipTrapReleaseWithContext,
  finalizeLynxTickBookkeeping as finalizeLynxTickBookkeepingWithContext,
  resolveLynxPostChipMovement as resolveLynxPostChipMovementWithContext,
} from "@ruleset-lynx/impl/chipResolution";
import {
  chooseLynxCreatureMoveForTick as chooseLynxCreatureMoveForTickWithContext,
  type LynxCreatureControllerContext,
} from "@ruleset-lynx/impl/controllers";
import {
  lynxChipPushTarget,
  lynxChipTargetCellAllowsEntry,
  lynxChipTargetCellAllowsPush,
  lynxChipTargetCellStopsOnPush,
  probeLynxChipMoveDirectionWithContext,
  probeLynxChipTargetCell,
} from "@ruleset-lynx/impl/chipMoveProbe";
import {
  canLynxChipUseElevator,
  chipShouldStartLynxAirMove,
  isValidLynxElevatorDestinationFloor,
  resolveLynxChipSupportBelow,
  resolveLynxRuntimeActorSupportBelow,
  startLynxActorAirMovement,
  startLynxActorElevatorMovement,
  startLynxChipAirMovement,
  startLynxChipElevatorMovement,
  type LynxMoveKind,
} from "@ruleset-lynx/impl/verticalMovement";
import {
  canLynxActorStartMovement as canLynxActorStartMovementWithContext,
  finishLynxActorMovement as finishLynxActorMovementWithContext,
  startLynxActorMovement as startLynxActorMovementWithContext,
  type LynxActorMovementContext,
} from "@ruleset-lynx/impl/actorMovement";
import {
  applyLynxChipStartMoveStateByStrategy,
  blockedLynxChipMoveDirectionByStrategy,
  forcedLynxActorDirectionByStrategy,
} from "@ruleset-lynx/impl/movementStrategies";
import {
  attachLynxPortableToolToActor,
  carriedLynxPortableToolItem,
  cloneLynxPortableTool,
  clearLynxToolInventory,
  collectLynxPortableItemsFromLayers,
  destroyLynxPortableTool,
  detachLynxPortableToolToMap,
  findLynxPortableToolAttachedToActor,
  primedLynxPortableToolItem,
  projectLynxPortableToolState,
  queueLynxToolInventoryReplacement,
  reconcileLynxPortableToolProjection,
  sanitizeLynxPortableUnderlyingTile,
  settleLynxPrimedToolDrop,
  tickLynxPetCarrierCooldowns,
  isLynxPetCarrierPortableItem,
  lynxPortableItemMobOccupancyPolicy,
  type LynxToolInventoryProjection,
  type LynxPortableToolStateStore,
} from "@ruleset-lynx/impl/portableItems";
import { projectLynxActorInventoryOwner } from "@ruleset-lynx/impl/actorCollections";
import {
  applyLynxActorArrivalEffects,
  canLynxActorEnterTile,
  lynxRuntimeActorArrivalOutcome,
} from "@ruleset-lynx/impl/actorArrival";
import {
  attachLynxStatefulActorPortableBacking,
  cloneLynxStatefulActorRuntimeForCloner,
  detachLynxStatefulActorPortableBacking,
  destroyLynxStatefulActorRuntime,
  findLynxStatefulActorRuntime,
  seedLynxStatefulActorRuntime,
  type LynxStatefulActorRuntimeEntry,
} from "@ruleset-lynx/impl/statefulActors";
import {
  activateMappedLynxBowlingBallsOnForceFloors,
  seedLynxPortableBackedBowlingBallActors,
  tryActivateLynxPortableBowlingBallThrow,
} from "@ruleset-lynx/impl/elements/actors/families/bowlingBallRuntime";
import {
  createLynxPetCarrierMobSnapshot,
  restoreLynxPetCarrierMobSnapshotRuntime,
} from "@ruleset-lynx/impl/petCarrierSnapshots";
import { queryLynxOccupancyTarget } from "@ruleset-lynx/impl/occupancy";
import {
  applyLynxPortableToolAction,
  applyLynxPortableToolPostMoveAction,
  lynxPortableToolMoveModifierEnabled,
} from "@ruleset-lynx/impl/portableToolActions";
import {
  resolveLynxTeleports as resolveLynxTeleportsWithContext,
  type LynxTeleportAnimation,
  type LynxTeleportContext,
} from "@ruleset-lynx/impl/teleports";
import {
  activateLynxCloner as activateLynxClonerWithContext,
  findLynxClonerTarget,
  findLynxTrapTarget as findLynxTrapTargetInLevel,
  isLynxTrapHeldOpen,
  springLynxTrap as springLynxTrapWithContext,
  type LynxTrapClonerContext,
} from "@ruleset-lynx/impl/trapCloner";
import {
  applyLynxHeldButtonReplayConsumption,
  type LynxChipTurnState,
  type LynxEndGameResult,
  type LynxEndGameState,
  type LynxHeldButtonResolution,
  type LynxPostMoveResolution,
} from "@ruleset-lynx/impl/turnState";
import {
  lynxActorEntryMask,
  lynxCreatureMovementMask,
  lynxActorMovementStrategyId,
  lynxBlockMovementMask,
  lynxButtonAction,
  lynxChipMoveSoundAction,
  lynxChipMovementMask,
  lynxExitMovementMask,
  lynxFixedSlideDirection,
  lynxIceWallTurn,
  lynxInventoryIndex,
  lynxInventorySlot,
  lynxRequiresReleaseToExit,
  lynxTileForcedFloorKind,
  lynxTileHasTag,
  lynxToggledWallTileId,
} from "@ruleset-lynx/impl/catalog";
import {
  isLynxClonerSpecialFloor,
  isLynxTrapSpecialFloor,
} from "@ruleset-lynx/impl/elements/tiles/specialFloorRegistration";
import {
  lynxActorCollisionOutcome,
  lynxActorHazardOutcome,
  lynxActorInteractionOutcome,
  lynxInteractionTargetFromOccupancy,
  lynxActorThiefOutcome,
} from "@ruleset-lynx/impl/actorInteractions";
import {
  applyLynxMobExitFloorEffect,
  applyLynxBlockedChipEnterEffect,
  applyLynxTileActivationEffect,
  lynxChipProbeTileId,
  probeLynxTileExitEffect,
} from "@ruleset-lynx/impl/tileEffects";
import { lynxBlockedMoveFloorImpactAction } from "@ruleset-lynx/impl/floorImpactPolicy";
import {
  canMsBlockPushBlock,
  canMsFireballMeltIceBlock,
  MS_DIRECTION,
  MS_GRID_HEIGHT,
  MS_GRID_WIDTH,
  MS_STATUS_FLAG,
  MS_TICKS_PER_SECOND,
  MS_TILE,
  isMsBlockActorId,
  isMsCreature,
  isMsStaticBlockTile,
  msCreatureDir,
  msCreatureId,
  msStaticBlockActorId,
} from "@ruleset-ms/api/tiles";
import { isThinWallTileId } from "@ruleset-ms/api/renderMetadata";
import type { GameCommand, GameRequest, GameTrace } from "@game-core/api/types";
import type { ReplayRecordedMove, ReplaySolutionPayload } from "@game-core/api/codec";
import type { LynxLevel } from "@ruleset-lynx/api/level";
import { LYNX_CELL_FLAG } from "@ruleset-lynx/api/cellFlags";
import { collectLevelConnections, levelHintTextAtZ, levelLayers, type MsLevelLayer } from "@ruleset-ms/api/level";
import type { GameRuntimeCommand } from "@game-core/api/types";
const LYNX_DEBUG_SCHEMA_VERSION = 2;
const LYNX_REPLAY_MOVE_TICK_MASK = 0x7fffff;
const HIDDEN_WALL_REVEAL_TTL = MS_TICKS_PER_SECOND / 2;
const BLUE_WALL_VISUAL_REVEAL_TTL = 0x7fff_ffff;

export interface LynxInteractiveSessionState {
  replayDeadlineFailed?: boolean;
  level: LynxLevel;
  state: EngineState;
  lastInput: GameRuntimeCommand;
  recordedMoves: ReplayRecordedMove[];
  replayPlan: ReturnType<typeof createReplayPlan> | null;
  chipPos: number;
  chipZ?: number;
  chipDir: number;
  chipMoving: number;
  chipMoveKind?: LynxMoveKind;
  currentInputCode: number;
  queuedReplayInputCode: number;
  queuedChipInputCode: number;
  chipPushing: boolean;
  actors: LynxRuntimeActor[];
  endGameTicksElapsed: number | null;
  endGameResult: LynxEndGameResult | null;
  endGameAnimationTileId: number | null;
  endGameAnimationFrame: number | null;
}

interface LynxAdvanceTickRuntime {
  session: LynxInteractiveSessionState;
  debugRecorder: TurnDebugPhaseRecorder<GameDebugPhaseSnapshot> | null;
  replayMode: boolean;
  carryCurrentInputAcrossTicks: boolean;
  state: EngineState;
  level: LynxLevel;
  replayPlan: ReturnType<typeof createReplayPlan> | null;
  runtimeInput: GameRuntimeCommand;
  scheduledInputCode: number | null;
  chipPos: number;
  chipZ: number;
  chipDir: number;
  chipMoving: number;
  chipMoveKind: LynxMoveKind;
  currentInputCode: number;
  queuedReplayInputCode: number;
  queuedChipInputCode: number;
  chipPushing: boolean;
  actors: LynxRuntimeActor[];
  endGameTicksElapsed: number | null;
  endGameResult: LynxEndGameResult | null;
  endGameAnimationTileId: number | null;
  endGameAnimationFrame: number | null;
  chipArrivedOnHeldTrapThisTick: boolean;
  justSpawnedActorSerials: Set<number>;
  pendingFallingCollisionActorSerials: number[];
  pendingChipTargetPos: number | null;
  pendingChipTargetCollisionActorSerial: number | null;
  latchedChipMoveSelection: LynxChipMoveSelection | null;
  recordedReplayInputCode: number;
  nextTick: number;
}

function applyLynxActorThiefHook(
  state: EngineState,
  actorId: number,
  inventoryOwner: ActorLocalInventoryOwner,
): boolean {
  if (lynxActorThiefOutcome(actorId) !== "steal-boots-tools") {
    return false;
  }
  actorInventoryClearBoots(inventoryOwner);
  actorInventoryClearTools(inventoryOwner);
  if (actorId === MS_TILE.Chip) {
    clearLynxToolInventory(lynxPortableToolRuntime(state), state.inventory);
  }
  return true;
}

function lynxRuntimeActorEntry(
  state: EngineState,
  actorSerial: number,
): LynxStatefulActorRuntimeEntry | null {
  return findLynxStatefulActorRuntime(
    lynxStatefulActorRuntime(state) as unknown as StatefulActorRuntimeStore<LynxStatefulActorRuntimeEntry>,
    actorSerial,
  ) ?? null;
}

function projectLynxRuntimeActorInventoryOwner(
  state: EngineState,
  actor: Pick<LynxRuntimeActor, "id" | "serial">,
): ActorLocalInventoryOwner {
  const runtimeEntry = lynxRuntimeActorEntry(state, actor.serial);
  return projectLynxActorInventoryOwner(actor.id, state.inventory, {
    actorSerial: actor.serial,
    runtimeEntry,
  });
}

function lynxDetachedToolInventoryProjection(): LynxToolInventoryProjection {
  return {
    tools: [0],
  };
}

function lynxPortableBackedActorItemSerial(
  state: EngineState,
  actorSerial: number,
): number | null {
  const runtimeEntry = lynxRuntimeActorEntry(state, actorSerial);
  if (runtimeEntry?.portableBacking?.portableItemSerial !== undefined) {
    return runtimeEntry.portableBacking.portableItemSerial;
  }
  return findLynxPortableToolAttachedToActor(lynxPortableToolRuntime(state), actorSerial)?.serial ?? null;
}

function syncLynxPortableBackedActorStateToPortableItem(
  state: EngineState,
  actorSerial: number,
): void {
  const runtimeEntry = lynxRuntimeActorEntry(state, actorSerial);
  const attachedItem = findLynxPortableToolAttachedToActor(lynxPortableToolRuntime(state), actorSerial);
  if (
    runtimeEntry?.kind !== "bowling-ball" ||
    attachedItem?.family !== "bowling-ball" ||
    !attachedItem.bowlingBallState
  ) {
    return;
  }

  attachedItem.bowlingBallState = cloneBowlingBallState(runtimeEntry.state);
}

function destroyLynxPortableBackedActorRuntime(
  state: EngineState,
  actorSerial: number,
): void {
  syncLynxPortableBackedActorStateToPortableItem(state, actorSerial);
  const portableItemSerial = lynxPortableBackedActorItemSerial(state, actorSerial);
  if (portableItemSerial !== null) {
    destroyLynxPortableTool(lynxPortableToolRuntime(state), state.inventory, portableItemSerial);
  }
  destroyLynxStatefulActorRuntime(lynxStatefulActorRuntime(state), actorSerial);
}

function removeLynxCollisionTarget(
  state: EngineState,
  actors: LynxRuntimeActor[],
  target: ReturnType<typeof queryLynxOccupancyOnLayer>,
): void {
  switch (target.kind) {
    case OCCUPANCY_TARGET_KIND.portableItem:
      if (target.portableItem && "serial" in target.portableItem && typeof target.portableItem.serial === "number") {
        destroyLynxPortableTool(lynxPortableToolRuntime(state), state.inventory, target.portableItem.serial);
      }
      promoteBottomTile(state.map.cells, target.pos, MS_TILE.Empty);
      return;
    case OCCUPANCY_TARGET_KIND.runtimeActor:
      if (target.runtimeActor) {
        removeTopTileFlags(state.map.cells, target.pos, LYNX_CELL_FLAG.Claimed);
        removeLynxActor(state, actors, target.runtimeActor as LynxRuntimeActor, LYNX_ANIMATION_TILE.Entity_Explosion);
      }
      return;
    default:
      return;
  }
}

function quietlyRemoveLynxActor(
  state: EngineState,
  actor: LynxRuntimeActor,
): void {
  if (actor.pushed) {
    actor.pushed = false;
    state.soundEffects &= ~(1 << LYNX_SOUND.BlockMoving);
  }

  actor.hidden = true;
  delete actor.plannedPath;
  delete actor.plannedDirect;
  actor.moving = 0;
  actor.frame = 0;
  actor.intentDir = 0;
  actor.forcedDir = 0;
  actor.teleported = false;
  actor.moveKind = "planar";
  actor.ignoreIceFromAir = false;
  actor.deferPush = false;
  actor.deferPushArmed = false;
  actor.reversePending = false;
  actor.dormant = false;
  actor.animationReserved = false;
  removeTopTileFlags(state.map.cells, actor.pos, LYNX_CELL_FLAG.Claimed);
  destroyLynxPortableBackedActorRuntime(state, actor.serial);
}

function trySnatchLynxPetCarrierFacingTarget(
  state: EngineState,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipZ: number,
  chipDir: number,
): ReturnType<typeof createLynxPetCarrierMobSnapshot> {
  if (
    chipDir === MS_DIRECTION.none ||
    !canLynxExitTile(state, topTileIdOr(state.map.cells, chipPos, MS_TILE.Empty), MS_TILE.Chip, chipDir, false)
  ) {
    return null;
  }

  const targetStep = advanceToCell(state.map.cells, chipPos, chipDir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (!targetStep) {
    return null;
  }

  const targetFloorId = topTileIdOr(state.map.cells, targetStep.pos, MS_TILE.Empty);
  if (
    isThinWallTileId(targetFloorId) &&
    !lynxChipTargetCellAllowsEntry(probeLynxChipTargetCellForState(state, targetStep.pos, chipDir))
  ) {
    return null;
  }

  const target = queryLynxOccupancyOnLayer(state, actors, targetStep.pos, chipZ);
  if (target.kind !== OCCUPANCY_TARGET_KIND.runtimeActor || !target.runtimeActor) {
    return null;
  }

  const snapshot = createLynxPetCarrierMobSnapshot(lynxStatefulActorRuntime(state), {
    actorId: target.runtimeActor.id,
    actorSerial: target.runtimeActor.serial,
    dir: target.runtimeActor.dir,
  });
  if (!snapshot) {
    return null;
  }

  quietlyRemoveLynxActor(state, target.runtimeActor);
  return snapshot;
}

function tryCaptureLynxActorIntoPortableItem(
  state: EngineState,
  actor: LynxRuntimeActor,
  target: ReturnType<typeof queryLynxOccupancyOnLayer>,
): boolean {
  if (
    target.kind !== OCCUPANCY_TARGET_KIND.portableItem ||
    lynxPortableItemMobOccupancyPolicy(target.portableItem, actor.id) !== "auto-capture" ||
    !isLynxPetCarrierPortableItem(target.portableItem)
  ) {
    return false;
  }

  const snapshot = createLynxPetCarrierMobSnapshot(lynxStatefulActorRuntime(state), {
    actorId: actor.id,
    actorSerial: actor.serial,
    dir: actor.dir,
  });
  if (!snapshot) {
    return false;
  }

  target.portableItem.petCarrierState.occupant = snapshot;
  quietlyRemoveLynxActor(state, actor);
  return true;
}

function createLynxReleasedPetCarrierActor(
  serial: number,
  actorId: number,
  pos: number,
  z: number,
  dir: number,
): LynxRuntimeActor {
  return {
    serial,
    id: actorId,
    pos,
    z,
    dir,
    intentDir: 0,
    forcedDir: 0,
    teleported: false,
    moving: 0,
    frame: 0,
    moveKind: "planar",
    ignoreIceFromAir: false,
    hidden: false,
    pushed: false,
    deferPush: false,
    deferPushArmed: false,
    reversePending: false,
    dormant: false,
    animationReserved: false,
  };
}

function seedLynxReleasedPetCarrierRuntime(
  state: EngineState,
  actorSerial: number,
  snapshot: { actorId: number; dir: number; runtimeKind?: string; runtimeState?: unknown },
): void {
  if (!restoreLynxPetCarrierMobSnapshotRuntime(lynxStatefulActorRuntime(state), actorSerial, snapshot)) {
    seedLynxStatefulActorRuntime(lynxStatefulActorRuntime(state), actorSerial, snapshot.actorId);
  }
}

function tryReleaseLynxPetCarrierFacingMob(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipZ: number,
  chipDir: number,
  snapshot: { actorId: number; dir: number; runtimeKind?: string; runtimeState?: unknown },
): number | null {
  if (chipDir === MS_DIRECTION.none) {
    return null;
  }

  const actorSerial = lynxRuntimeState(state).nextActorSerial;
  seedLynxReleasedPetCarrierRuntime(state, actorSerial, snapshot);

  const probeActor = createLynxReleasedPetCarrierActor(actorSerial, snapshot.actorId, chipPos, chipZ, chipDir);
  if (!canLynxRuntimeActorStartMovement(state, level, actors, probeActor, chipDir, false, false, null, "probe")) {
    destroyLynxStatefulActorRuntime(lynxStatefulActorRuntime(state), actorSerial);
    return null;
  }

  const actor = allocateLynxActorSlot(
    actors,
    createLynxReleasedPetCarrierActor(actorSerial, snapshot.actorId, chipPos, chipZ, chipDir),
  );
  if (!movementDidSucceed(startLynxRuntimeActorMovement(state, level, actors, actor, chipDir))) {
    actor.hidden = true;
    actor.moving = 0;
    actor.frame = 0;
    actor.animationReserved = false;
    destroyLynxStatefulActorRuntime(lynxStatefulActorRuntime(state), actorSerial);
    return null;
  }

  lynxRuntimeState(state).nextActorSerial = actorSerial + 1;
  return actorSerial;
}

type LynxFireballIceBlockProbeMode = "deny" | "attempt" | "probe";

function canLynxFireballMeltCollisionTarget(
  state: EngineState,
  movingActorId: number,
  target: ReturnType<typeof queryLynxOccupancyOnLayer>,
  dir: number,
  inventoryOwnerOverride: ActorLocalInventoryOwner | null = null,
): boolean {
  if (target.kind !== OCCUPANCY_TARGET_KIND.runtimeActor || !target.runtimeActor) {
    return false;
  }

  const targetFloorId = effectiveLynxTargetTileId(state, target.tileId);
  const targetEntryAllowed = inventoryOwnerOverride
    ? canLynxCreatureEnterWithInventoryOwner(state, movingActorId, targetFloorId, dir, inventoryOwnerOverride)
    : canLynxCreatureEnter(state, { id: movingActorId, serial: -1 } as Pick<LynxRuntimeActor, "id" | "serial">, targetFloorId, dir);
  return canMsFireballMeltIceBlock(movingActorId, target.runtimeActor.id, targetFloorId, targetEntryAllowed);
}

function queryLynxFireballMeltableSupportBelow(
  state: EngineState,
  actors: LynxRuntimeActor[],
  cells: EngineMapCell[] | null,
  movingActorId: number,
  pos: number,
  z: number,
): ReturnType<typeof queryLynxOccupancyOnLayer> | null {
  if (!cells) {
    return null;
  }

  const runtime = lynxRuntimeState(state);
  const target = queryLynxOccupancyTarget(
    {
      cells,
      chipPos: runtime.chipPos,
      chipZ: runtime.chipZ,
      actors,
      portableItems: runtime.portableTools.portableItems,
    },
    pos,
    z,
  );
  if (target.kind !== OCCUPANCY_TARGET_KIND.runtimeActor || !target.runtimeActor) {
    return null;
  }

  const targetFloorId = effectiveLynxTargetTileId(state, target.tileId);
  return canMsFireballMeltIceBlock(movingActorId, target.runtimeActor.id, targetFloorId, true) ? target : null;
}

function applyLynxFireballIceBlockMelt(
  state: EngineState,
  actors: LynxRuntimeActor[],
  target: ReturnType<typeof queryLynxOccupancyOnLayer>,
  cells: EngineMapCell[] = state.map.cells,
): number {
  if (target.kind !== OCCUPANCY_TARGET_KIND.runtimeActor || !target.runtimeActor) {
    return 0;
  }

  removeTopTileFlags(cells, target.pos, LYNX_CELL_FLAG.Claimed);
  replaceTopTile(cells, target.pos, {
    ...cells[target.pos]!.top,
    id: MS_TILE.Water,
  });
  removeLynxActor(state, actors, target.runtimeActor, LYNX_ANIMATION_TILE.Water_Splash);
  const soundEffects = 1 << LYNX_SOUND.WaterSplash;
  state.soundEffects |= soundEffects;
  if (cells === state.map.cells) {
    state.map.hash = mapHash(state.map.cells);
  }
  return soundEffects;
}

function revealBlockedLynxBallisticEnter(
  state: EngineState,
  actor: LynxRuntimeActor,
  dir: number,
): void {
  if (lynxActorMovementStrategyId(actor.id) !== "ballistic-like" || dir === MS_DIRECTION.none) {
    return;
  }

  const targetStep = advanceToCell(state.map.cells, actor.pos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (!targetStep) {
    return;
  }

  applyLynxBlockedChipEnterEffect(state, targetStep.pos);
}

function shouldRevertLynxPortableBackedActorOnBlockedMove(
  state: EngineState,
  actor: LynxRuntimeActor,
  floorId: number,
  releasing: boolean,
): boolean {
  if (lynxBlockedMoveFloorImpactAction(actor.id) !== "revert-portable" || actor.hidden) {
    return false;
  }

  if (isLynxClonerSpecialFloor(floorId)) {
    return false;
  }

  if ((isLynxSlide(floorId) || isLynxIce(floorId)) && !lynxActorTreatsForcedFloorAsNormal(state, actor, floorId)) {
    return false;
  }
  if (!releasing && isLynxTrapSpecialFloor(floorId)) {
    return false;
  }
  return true;
}

function lynxForcedFloorBootIndex(floorId: number): number | null {
  if (isLynxSlide(floorId)) {
    return 0;
  }
  if (isLynxIce(floorId)) {
    return 1;
  }
  return null;
}

function lynxActorTreatsForcedFloorAsNormal(
  state: EngineState,
  actor: Pick<LynxRuntimeActor, "id" | "serial">,
  floorId: number,
): boolean {
  const bootIndex = lynxForcedFloorBootIndex(floorId);
  if (bootIndex === null) {
    return false;
  }

  return actorInventoryHasBoot(projectLynxRuntimeActorInventoryOwner(state, actor), bootIndex);
}

function revertLynxPortableBackedActorToMap(
  state: EngineState,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
): boolean {
  const attachedItem = findLynxPortableToolAttachedToActor(lynxPortableToolRuntime(state), actor.serial);
  if (!attachedItem) {
    return false;
  }

  syncLynxPortableBackedActorStateToPortableItem(state, actor.serial);
  const actorZ = actor.z ?? activeLynxLayerZ(state);
  const tileId = attachedItem.tileId;
  detachLynxStatefulActorPortableBacking(lynxStatefulActorRuntime(state), actor.serial);
  if (!detachLynxPortableToolToMap(lynxPortableToolRuntime(state), state.inventory, attachedItem.serial, actor.pos, actorZ)) {
    return false;
  }

  const cell = state.map.cells[actor.pos];
  if (!cell) {
    return false;
  }
  cell.bottom = sanitizeLynxPortableUnderlyingTile(cell.top);
  cell.top = { id: tileId, state: 0 };
  actor.hidden = true;
  actor.moving = 0;
  actor.frame = 0;
  actor.intentDir = 0;
  actor.forcedDir = 0;
  actor.teleported = false;
  actor.moveKind = "planar";
  actor.ignoreIceFromAir = false;
  actor.pushed = false;
  actor.deferPush = false;
  actor.deferPushArmed = false;
  actor.reversePending = false;
  actor.dormant = false;
  actor.animationReserved = false;
  removeTopTileFlags(state.map.cells, actor.pos, LYNX_CELL_FLAG.Claimed);
  destroyLynxStatefulActorRuntime(lynxStatefulActorRuntime(state), actor.serial);
  return true;
}

function maybeRevertLynxPortableBackedActorOnBlockedMove(
  state: EngineState,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  floorId: number,
  releasing: boolean,
): boolean {
  return (
    shouldRevertLynxPortableBackedActorOnBlockedMove(state, actor, floorId, releasing) &&
    revertLynxPortableBackedActorToMap(state, actors, actor)
  );
}

function resolveLynxRuntimeActorPreMoveCollision(
  state: EngineState,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  dir: number,
): MovementAttemptResult | null {
  const targetStep = advanceToCell(state.map.cells, actor.pos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (!targetStep) {
    return null;
  }

  const target = queryLynxOccupancyOnLayer(state, actors, targetStep.pos, actor.z ?? activeLynxLayerZ(state));
  if (target.kind === OCCUPANCY_TARGET_KIND.empty || target.kind === OCCUPANCY_TARGET_KIND.chip) {
    return null;
  }

  if (target.kind === OCCUPANCY_TARGET_KIND.portableItem) {
    const portablePolicy = lynxPortableItemMobOccupancyPolicy(target.portableItem, actor.id);
    if (portablePolicy === "acting-wall") {
      return blockedMovement();
    }
    if (tryCaptureLynxActorIntoPortableItem(state, actor, target)) {
      return movedMovement();
    }
  }

  if (canLynxFireballMeltCollisionTarget(state, actor.id, target, dir)) {
    return blockedMovement(applyLynxFireballIceBlockMelt(state, actors, target));
  }

  const interaction = lynxActorInteractionOutcome(actor.id, lynxInteractionTargetFromOccupancy(target, dir));
  if (
    interaction.denyMove ||
    (!interaction.removeMovingActor && !interaction.removeTargetActor && !interaction.consumeTarget)
  ) {
    return null;
  }

  if (interaction.removeTargetActor || interaction.consumeTarget) {
    removeLynxCollisionTarget(state, actors, target);
  }
  if (interaction.removeMovingActor) {
    removeTopTileFlags(state.map.cells, actor.pos, LYNX_CELL_FLAG.Claimed);
    removeLynxActor(state, actors, actor, LYNX_ANIMATION_TILE.Entity_Explosion);
  }

  return movedMovement();
}

function cloneLynxPortableBackedActorForCloner(
  state: EngineState,
  sourceActorSerial: number,
  cloneActorSerial: number,
): void {
  const detachedProjection = lynxDetachedToolInventoryProjection();
  syncLynxPortableBackedActorStateToPortableItem(state, sourceActorSerial);
  cloneLynxStatefulActorRuntimeForCloner(lynxStatefulActorRuntime(state), sourceActorSerial, cloneActorSerial);
  const sourcePortableSerial = lynxPortableBackedActorItemSerial(state, sourceActorSerial);
  if (sourcePortableSerial === null) {
    return;
  }

  const clonedPortable = cloneLynxPortableTool(
    lynxPortableToolRuntime(state),
    detachedProjection,
    sourcePortableSerial,
  );
  if (!clonedPortable) {
    return;
  }

  attachLynxPortableToolToActor(
    lynxPortableToolRuntime(state),
    detachedProjection,
    clonedPortable.serial,
    cloneActorSerial,
  );
  attachLynxStatefulActorPortableBacking(lynxStatefulActorRuntime(state), cloneActorSerial, {
    family: clonedPortable.family,
    portableItemSerial: clonedPortable.serial,
  });
}

function queryLynxOccupancyOnLayer(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pos: number,
  z = activeLynxLayerZ(state),
  options: { includeHiddenActors?: boolean } = {},
) {
  const runtime = lynxRuntimeState(state);
  return queryLynxOccupancyTarget(
    {
      cells: lynxCellsForZ(state.map, z),
      chipPos: runtime.chipPos,
      chipZ: runtime.chipZ,
      actors,
      portableItems: runtime.portableTools.portableItems,
      includeHiddenActors: options.includeHiddenActors,
    },
    pos,
    z,
  );
}

export interface LynxRuntimeActor {
  serial: number;
  id: number;
  pos: number;
  z?: number;
  dir: number;
  intentDir: number;
  forcedDir: number;
  teleported: boolean;
  moving: number;
  frame: number;
  moveKind?: LynxMoveKind;
  ignoreIceFromAir?: boolean;
  hidden: boolean;
  pushed: boolean;
  deferPush: boolean;
  deferPushArmed: boolean;
  reversePending: boolean;
  quarterTurnsPending?: number;
  dormant: boolean;
  animationReserved: boolean;
  plannedPath?: readonly SmartTeethNode[];
  plannedDirect?: boolean;
}

interface LynxAnimationState {
  pos: number;
  z: number;
  frame: number;
  tileId: number;
}

const LYNX_ANIMATION_TILE = {
  Water_Splash: 0x74,
  Bomb_Explosion: 0x75,
  Entity_Explosion: 0x76,
} as const;

function lynxAnimationTileId(kind: "water-splash" | "bomb-explosion" | "none"): number | null {
  switch (kind) {
    case "water-splash":
      return LYNX_ANIMATION_TILE.Water_Splash;
    case "bomb-explosion":
      return LYNX_ANIMATION_TILE.Bomb_Explosion;
    default:
      return null;
  }
}

interface LynxRuntimeState {
  toggleWallsPending: boolean;
  smartTeethRoutesDirty?: boolean;
  visuals: {
    animations: LynxAnimationState[];
    tileOverlays: Array<{
      z: number;
      pos: number;
      kind: InteractiveGameTileOverlayKind;
      ttl: number;
    }>;
  };
  chipRuntime: LynxChipRuntimeState;
  portableTools: LynxPortableToolStateStore;
  statefulActors: LynxStatefulActorRuntimeState;
  nextActorSerial: number;
  chipPos: number;
  chipZ: number;
}

interface LynxVisualRuntimeState {
  animations: LynxAnimationState[];
  tileOverlays: Array<{
    z: number;
    pos: number;
    kind: InteractiveGameTileOverlayKind;
    ttl: number;
  }>;
}

interface LynxChipRuntimeState {
  chipTeleported: boolean;
  chipStuck?: boolean;
  chipSlideToken: boolean;
  chipIgnoreIceFromAir?: boolean;
  couldntMove: boolean;
  trapReleaseCantMoveThisTick: boolean;
  lastRandomSlideDir: number;
}

interface LynxPortableToolRuntimeState extends LynxPortableToolStateStore {}
interface LynxStatefulActorRuntimeState extends StatefulActorRuntimeStore<LynxStatefulActorRuntimeEntry> {}

interface LynxTickContext {
  level: LynxLevel;
  state: EngineState;
  actors: LynxRuntimeActor[];
  chipPos: number;
  chipZ: number;
  lowerCells(z?: number): EngineMapCell[] | null;
  upperCells(z?: number): EngineMapCell[] | null;
  addTileOverlay(z: number, pos: number, kind: InteractiveGameTileOverlayKind, ttl?: number): void;
  chipActsWallForMobs(pos: number, z: number): boolean;
  findVisibleActorAt(pos: number, z: number): LynxRuntimeActor | null;
}

interface LynxRuntimeLayer {
  z: number;
  cells: EngineMapCell[];
}

function stripCreaturesForInitialHash(cells: EngineMapCell[]): EngineMapCell[] {
  for (const cell of cells) {
    const topIsCreature = isMsCreature(cell.top.id) || isMsStaticBlockTile(cell.top.id);
    const bottomIsCreature = isMsCreature(cell.bottom.id) || isMsStaticBlockTile(cell.bottom.id);

    if (!topIsCreature && !bottomIsCreature) {
      continue;
    }

    const topCreatureId = topIsCreature
      ? msStaticBlockActorId(cell.top.id) ?? msCreatureId(cell.top.id)
      : null;
    const bottomCreatureId = bottomIsCreature
      ? msStaticBlockActorId(cell.bottom.id) ?? msCreatureId(cell.bottom.id)
      : null;
    const shouldClaim = topCreatureId !== MS_TILE.Chip && bottomCreatureId !== MS_TILE.Chip;

    if (topIsCreature && bottomIsCreature) {
      cell.top = { id: MS_TILE.Empty, state: shouldClaim ? LYNX_CELL_FLAG.Claimed : 0 };
      cell.bottom = { id: MS_TILE.Empty, state: 0 };
      continue;
    }

    if (topIsCreature) {
      cell.top = {
        id: cell.bottom.id,
        state: cell.bottom.state | (topCreatureId === MS_TILE.Chip ? 0 : LYNX_CELL_FLAG.Claimed),
      };
      cell.bottom = { id: MS_TILE.Empty, state: 0 };
      continue;
    }

    if (bottomIsCreature) {
      cell.top = {
        id: cell.top.id,
        state: cell.top.state | (bottomCreatureId === MS_TILE.Chip ? 0 : LYNX_CELL_FLAG.Claimed),
      };
      cell.bottom = { id: MS_TILE.Empty, state: 0 };
    }
  }

  for (const cell of cells) {
    if (isLynxTrapSpecialFloor(cell.top.id)) {
      cell.top.state |= LYNX_CELL_FLAG.Beartrap;
    }
    if (lynxTileForcedFloorKind(cell.top.id) === "teleport") {
      cell.top.state |= LYNX_CELL_FLAG.Teleport;
    }
  }

  return cells;
}

interface LynxStartupActorSeed {
  dir: number;
  dormant: boolean;
  id: number;
  pos: number;
  serial: number;
  z: number;
}

interface LynxStartupAnalysis {
  actorSeeds: LynxStartupActorSeed[];
  chipSeed: {
    dir: number;
    pos: number;
    z: number;
  };
  nextActorSerial: number;
  petCarrierOccupantsByPosition: Map<string, NonNullable<MsLevelLayer["petCarrierOccupants"]>[number]["occupant"]>;
}

function lynxLayerPositionKey(pos: number, z: number): string {
  return `${z}:${pos}`;
}

function analyzeLynxStartupLevel(level: LynxLevel): LynxStartupAnalysis {
  const layers = levelLayers(level);
  const orderedCreaturePositions = new Set<string>();
  const petCarrierOccupantsByPosition = new Map<
    string,
    NonNullable<MsLevelLayer["petCarrierOccupants"]>[number]["occupant"]
  >();

  for (const layer of layers) {
    for (const pos of layer.creaturePositions) {
      orderedCreaturePositions.add(lynxLayerPositionKey(pos, layer.z));
    }
    for (const occupant of layer.petCarrierOccupants ?? []) {
      petCarrierOccupantsByPosition.set(lynxLayerPositionKey(occupant.pos, layer.z), occupant.occupant);
    }
  }

  let chipSeed = { pos: 0, z: 1, dir: 0 };
  let chipSeedFound = false;
  let nextActorSerial = 1;
  const scannedActorSeeds: LynxStartupActorSeed[] = [];

  for (const layer of layers) {
    for (const cell of layer.cells) {
      const pos = cell.position.pos;
      if (!chipSeedFound) {
        if (isMsCreature(cell.top.id) && msCreatureId(cell.top.id) === MS_TILE.Chip) {
          chipSeed = { pos, z: layer.z, dir: msCreatureDir(cell.top.id) };
          chipSeedFound = true;
        } else if (isMsCreature(cell.bottom.id) && msCreatureId(cell.bottom.id) === MS_TILE.Chip) {
          chipSeed = { pos, z: layer.z, dir: msCreatureDir(cell.bottom.id) };
          chipSeedFound = true;
        }
      }

      const topId = cell.top.id;
      if (isMsStaticBlockTile(topId)) {
        scannedActorSeeds.push({
          serial: nextActorSerial,
          id: msStaticBlockActorId(topId) ?? MS_TILE.Block,
          pos,
          z: layer.z,
          dir: 1,
          dormant: !orderedCreaturePositions.has(lynxLayerPositionKey(pos, layer.z)),
        });
        nextActorSerial += 1;
        continue;
      }

      if (!isMsCreature(topId)) {
        continue;
      }

      const actorId = msCreatureId(topId);
      const serial = nextActorSerial;
      nextActorSerial += 1;
      scannedActorSeeds.push({
        serial,
        id: actorId,
        pos,
        z: layer.z,
        dir: msCreatureDir(topId),
        dormant: false,
      });
    }
  }

  // Native Lynx seeds Chip into the scanned actor list, swaps Chip to the
  // front, then removes Chip from the runtime actor array.
  const chipIndex = scannedActorSeeds.findIndex((seed) => seed.id === MS_TILE.Chip);
  if (chipIndex > 0) {
    const chipSeedEntry = scannedActorSeeds[chipIndex]!;
    scannedActorSeeds[chipIndex] = scannedActorSeeds[0]!;
    scannedActorSeeds[0] = chipSeedEntry;
  }

  const actorSeeds = scannedActorSeeds.filter((seed) => seed.id !== MS_TILE.Chip);

  return {
    actorSeeds,
    chipSeed,
    nextActorSerial,
    petCarrierOccupantsByPosition,
  };
}

function lynxRuntimeLayers(map: EngineState["map"]): LynxRuntimeLayer[] {
  return map.layers?.map((layer) => ({ z: layer.z, cells: layer.cells })) ?? [{ z: 1, cells: map.cells }];
}

function lynxCellsForZ(map: EngineState["map"], z = 1): EngineMapCell[] {
  return lynxRuntimeLayers(map).find((layer) => layer.z === z)?.cells ?? lynxRuntimeLayers(map)[0]!.cells;
}

function applyLynxExitedMobSourceFloorEffect(state: EngineState, pos: number, z: number): void {
  applyLynxMobExitFloorEffect(lynxCellsForZ(state.map, z), pos);
}

function setLynxActiveLayer(state: EngineState, z = 1): EngineMapCell[] {
  const cells = lynxCellsForZ(state.map, z);
  state.map.cells = cells;
  return cells;
}

function withLynxLayer<T>(state: EngineState, z: number, run: () => T): T {
  const previousCells = state.map.cells;
  setLynxActiveLayer(state, z);
  try {
    return run();
  } finally {
    state.map.cells = previousCells;
  }
}

function activeLynxLayerZ(state: EngineState): number {
  return state.map.cells[0]?.position.z ?? state.map.layers?.[0]?.z ?? 1;
}

function isLynxAir(id: number): boolean {
  return lynxTileForcedFloorKind(id) === "air";
}

function isLynxElevator(id: number): boolean {
  return lynxTileForcedFloorKind(id) === "elevator";
}

function lynxLowerRuntimeCells(state: EngineState, z: number | undefined): EngineMapCell[] | null {
  const currentZ = z ?? 1;
  if (currentZ <= 1) {
    return null;
  }
  return lynxCellsForZ(state.map, currentZ - 1);
}

function lynxUpperRuntimeCells(state: EngineState, z: number | undefined): EngineMapCell[] | null {
  const currentZ = z ?? 1;
  const targetZ = currentZ + 1;
  const layers = lynxRuntimeLayers(state.map);
  return layers.some((layer) => layer.z === targetZ) ? lynxCellsForZ(state.map, targetZ) : null;
}

function isLynxVerticalMoveKind(moveKind: LynxMoveKind | undefined): boolean {
  return moveKind === "air" || moveKind === "elevator";
}

function createLynxActorFromSeed(seed: LynxStartupActorSeed): LynxRuntimeActor {
  return {
    serial: seed.serial,
    id: seed.id,
    pos: seed.pos,
    z: seed.z,
    dir: seed.dir,
    intentDir: 0,
    forcedDir: 0,
    teleported: false,
    moving: 0,
    frame: 0,
    moveKind: "planar",
    ignoreIceFromAir: false,
    hidden: false,
    pushed: false,
    deferPush: false,
    deferPushArmed: false,
    reversePending: false,
    dormant: seed.dormant,
    animationReserved: false,
  };
}

function normalizeRandomSeed(seed: number | undefined): number {
  return (seed ?? 362436069) & 0x7fffffff;
}

function scheduledInputForTick(commands: GameCommand[], tick: number): GameCommand | null {
  return commands.find((command) => command.tick === tick) ?? null;
}

function lynxRuntimeState(state: EngineState): LynxRuntimeState {
  const runtimeState = state as EngineState & { lynxRuntimeState?: LynxRuntimeState };
  if (!runtimeState.lynxRuntimeState) {
    runtimeState.lynxRuntimeState = {
      toggleWallsPending: false,
      visuals: {
        animations: [],
        tileOverlays: [],
      },
      chipRuntime: {
        chipTeleported: false,
        chipSlideToken: false,
        chipIgnoreIceFromAir: false,
        couldntMove: false,
        trapReleaseCantMoveThisTick: false,
        lastRandomSlideDir: directionCode(state.replay.initialRandomSlideDirection),
      },
      portableTools: {
        portableItems: [],
        nextPortableItemSerial: 1,
        primedToolDrop: null,
      },
      statefulActors: createStatefulActorRuntimeStore(),
      nextActorSerial: 1,
      chipPos: -1,
      chipZ: 1,
    };
  }
  return runtimeState.lynxRuntimeState;
}

function lynxVisualRuntime(state: EngineState): LynxVisualRuntimeState {
  return lynxRuntimeState(state).visuals;
}

function lynxChipRuntime(state: EngineState): LynxChipRuntimeState {
  return lynxRuntimeState(state).chipRuntime;
}

function lynxPortableToolRuntime(state: EngineState): LynxPortableToolRuntimeState {
  return lynxRuntimeState(state).portableTools;
}

function lynxStatefulActorRuntime(state: EngineState): LynxStatefulActorRuntimeState {
  return lynxRuntimeState(state).statefulActors;
}

function allocateLynxActorSerial(state: EngineState): number {
  const runtime = lynxRuntimeState(state);
  const serial = runtime.nextActorSerial;
  runtime.nextActorSerial += 1;
  return serial;
}

function setLynxRuntimeChipState(state: EngineState, chipPos: number, chipZ: number): void {
  const runtime = lynxRuntimeState(state);
  runtime.chipPos = chipPos;
  runtime.chipZ = chipZ;
}

function lynxChipActsWallForMobs(state: EngineState, pos: number, z: number): boolean {
  const runtime = lynxRuntimeState(state);
  return primedLynxPortableToolItem(runtime.portableTools) !== undefined && runtime.chipPos === pos && runtime.chipZ === z;
}

function clearLynxAnimationAt(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pos: number,
  z = activeLynxLayerZ(state),
): boolean {
  const visuals = lynxVisualRuntime(state);
  const index = visuals.animations.findIndex((animation) => animation.pos === pos && animation.z === z);
  if (index < 0) {
    return false;
  }

  visuals.animations.splice(index, 1);
  removeTopTileFlags(lynxCellsForZ(state.map, z), pos, LYNX_CELL_FLAG.Animated);
  releaseReservedAnimationActorAt(actors, pos, z);
  return true;
}

function clearLynxTileOverlays(state: EngineState): void {
  const visuals = lynxVisualRuntime(state);
  visuals.tileOverlays = visuals.tileOverlays
    .map((overlay) => ({ ...overlay, ttl: overlay.ttl - 1 }))
    .filter((overlay) => overlay.ttl > 0);
}

function addLynxTileOverlay(
  state: EngineState,
  z: number,
  pos: number,
  kind: InteractiveGameTileOverlayKind,
  ttl = 2,
): void {
  const visuals = lynxVisualRuntime(state);
  const existing = visuals.tileOverlays.find((overlay) => overlay.z === z && overlay.pos === pos && overlay.kind === kind);
  if (existing) {
    existing.ttl = ttl;
    return;
  }
  visuals.tileOverlays.push({ z, pos, kind, ttl });
}

function createLynxTickContext(
  level: LynxLevel,
  state: EngineState,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipZ: number,
): LynxTickContext {
  return {
    level,
    state,
    actors,
    chipPos,
    chipZ,
    lowerCells: (z) => lynxLowerRuntimeCells(state, z),
    upperCells: (z) => lynxUpperRuntimeCells(state, z),
    addTileOverlay: (z, pos, kind, ttl = 2) => addLynxTileOverlay(state, z, pos, kind, ttl),
    chipActsWallForMobs: (pos, z) => lynxChipActsWallForMobs(state, pos, z),
    findVisibleActorAt: (pos, z) => findLynxVisibleActorAt(actors, pos, z),
  };
}

function findPressedLynxPermanentHiddenWallPos(state: EngineState, chipPos: number, dir: number): number | null {
  const targetStep = advanceToCell(state.map.cells, chipPos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (!targetStep) {
    return null;
  }

  if (hasTopTileFlags(state.map.cells, targetStep.pos, LYNX_CELL_FLAG.Claimed)) {
    return null;
  }

  return effectiveLynxTargetTileId(state, targetStep.cell.top.id) === MS_TILE.HiddenWall_Perm ? targetStep.pos : null;
}

function findSlappedLynxBlueWallRevealPos(state: EngineState, chipPos: number, dir: number): number | null {
  const targetStep = advanceToCell(state.map.cells, chipPos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (!targetStep) {
    return null;
  }

  if (hasTopTileFlags(state.map.cells, targetStep.pos, LYNX_CELL_FLAG.Claimed)) {
    return null;
  }

  return effectiveLynxTargetTileId(state, targetStep.cell.top.id) === MS_TILE.BlueWall_Real ? targetStep.pos : null;
}

function releaseReservedAnimationActorAt(actors: LynxRuntimeActor[], pos: number, z: number): void {
  const actor = findHiddenActorAtPosition(actors, pos, (entry) => entry.animationReserved && (entry.z ?? 1) === z);
  if (!actor) {
    return;
  }
  actor.animationReserved = false;
}

function initialLynxAnimationFrame(state: EngineState): number {
  return (((state.timer.currentTime + 1) + state.replay.stepping) & 1) !== 0 ? 11 : 10;
}

function startLynxAnimation(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pos: number,
  tileId: number,
  z = activeLynxLayerZ(state),
): void {
  clearLynxAnimationAt(state, actors, pos, z);

  const cells = lynxCellsForZ(state.map, z);
  const cell = cells[pos];
  if (!cell) {
    return;
  }

  lynxVisualRuntime(state).animations.push({
    pos,
    z,
    frame: initialLynxAnimationFrame(state),
    tileId,
  });
  addTopTileFlags(cells, pos, LYNX_CELL_FLAG.Animated);
}

function advanceLynxAnimations(state: EngineState, actors: LynxRuntimeActor[]): void {
  const visuals = lynxVisualRuntime(state);

  for (let index = visuals.animations.length - 1; index >= 0; index -= 1) {
    const animation = visuals.animations[index]!;
    animation.frame -= 1;
    if (animation.frame >= 0) {
      continue;
    }

    removeTopTileFlags(lynxCellsForZ(state.map, animation.z), animation.pos, LYNX_CELL_FLAG.Animated);
    releaseReservedAnimationActorAt(actors, animation.pos, animation.z);
    visuals.animations.splice(index, 1);
  }
}

function removeLynxActor(
  state: EngineState,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  animationTileId: number = LYNX_ANIMATION_TILE.Entity_Explosion,
  destruction?: { readonly floorId: number; readonly cause: string },
  alreadyOnDestination = false,
): void {
  if (!actor.hidden) {
    const z = actor.z ?? activeLynxLayerZ(state);
    recordLynxNativeCausalEvent(state, {
      kind: "actor-destroyed",
      actorId: actor.id,
      actorSerial: actor.serial,
      tileId: destruction?.floorId ?? state.map.cells[actor.pos]?.top.id ?? null,
      sourceTileId: destruction?.floorId ?? null,
      sourcePosition: destruction === undefined ? null : { pos: actor.pos, z },
      sourceStratum: "terrain",
      cause: destruction?.cause ?? "cc1:native-destruction",
      before: { pos: actor.pos, z },
      after: { pos: actor.pos, z },
      phase: "actor-lifecycle",
    });
  }
  // A creature already on Chip’s destination keeps its partial offset
  // throughout the animation. Only a newly started move rolls back.
  if (actor.moving > 0 && !alreadyOnDestination) {
    if ((actor.moveKind ?? "planar") === "planar") {
      actor.pos = nextPosition(actor.pos, backDirection(actor.dir), MS_GRID_WIDTH);
    }
    actor.moving = 0;
  }

  if (actor.pushed) {
    actor.pushed = false;
    state.soundEffects &= ~(1 << LYNX_SOUND.BlockMoving);
  }

  actor.hidden = true;
  delete actor.plannedPath;
  delete actor.plannedDirect;
  actor.frame = 0;
  actor.moveKind = "planar";
  actor.ignoreIceFromAir = false;
  actor.animationReserved = true;
  destroyLynxPortableBackedActorRuntime(state, actor.serial);
  startLynxAnimation(state, actors, actor.pos, animationTileId);
}

function startLynxEndGame(
  state: EngineState,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
  result: LynxEndGameResult,
  animationTileId: number | null,
): LynxEndGameState {
  if (endGameTicksElapsed !== null) {
    return {
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
    };
  }

  resetLynxFloorSounds(state);
  return {
    endGameTicksElapsed: 0,
    endGameResult: result,
    endGameAnimationTileId: animationTileId,
    endGameAnimationFrame: result === "failed" && animationTileId !== null ? initialLynxAnimationFrame(state) : null,
  };
}

function failLynxChip(
  state: EngineState,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
  reason: "drowned" | "burned" | "bombed" | "outoftime" | "collided",
  collidedActor: LynxRuntimeActor | null = null,
  preserveCollidedActor = false,
  hazardTileIdOverride?: number,
): LynxEndGameState & { chipPos: number } {
  if (endGameTicksElapsed === null) {
    const z = activeLynxLayerZ(state);
    const hazardTileId = hazardTileIdOverride
      ?? (reason === "outoftime" ? null : state.map.cells[chipPos]?.top.id ?? null);
    recordLynxNativeCausalEvent(state, {
      kind: "player-died",
      actorId: MS_TILE.Chip,
      actorSerial: null,
      tileId: hazardTileId,
      sourceTileId: hazardTileId,
      sourcePosition: hazardTileId === null ? null : { pos: chipPos, z },
      sourceStratum: "terrain",
      sourceActorId: reason === "collided" ? collidedActor?.id ?? null : null,
      sourceActorSerial: reason === "collided" ? collidedActor?.serial ?? null : null,
      cause: `cc1:${reason}`,
      before: { pos: chipPos, z },
      after: { pos: chipPos, z },
      phase: "terminal-latch",
    });
  }
  const chipStartedStep = reason === "collided" && chipMoving === 8 && !preserveCollidedActor;
  const alreadyOnDestination = chipStartedStep && collidedActor?.pos === chipPos;
  if (chipStartedStep) {
    chipPos = nextPosition(chipPos, backDirection(chipDir), MS_GRID_WIDTH);
  }
  if (collidedActor && !collidedActor.hidden && !preserveCollidedActor) {
    removeTopTileFlags(state.map.cells, collidedActor.pos, LYNX_CELL_FLAG.Claimed);
    removeLynxActor(state, actors, collidedActor, LYNX_ANIMATION_TILE.Entity_Explosion, undefined, alreadyOnDestination);
  }

  // Chip's animation is rendered separately from the creature animations.
  addTopTileFlags(state.map.cells, chipPos, LYNX_CELL_FLAG.Animated);
  let animationTileId: number = LYNX_ANIMATION_TILE.Entity_Explosion;
  switch (reason) {
    case "drowned":
      state.soundEffects |= 1 << LYNX_SOUND.WaterSplash;
      animationTileId = LYNX_ANIMATION_TILE.Water_Splash;
      break;
    case "bombed":
      state.soundEffects |= 1 << LYNX_SOUND.BombExplodes;
      animationTileId = LYNX_ANIMATION_TILE.Bomb_Explosion;
      break;
    case "burned":
    case "collided":
      state.soundEffects |= 1 << LYNX_SOUND.ChipLoses;
      break;
    case "outoftime":
      break;
  }

  return {
    chipPos,
    ...startLynxEndGame(
      state,
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
      "failed",
      animationTileId,
    ),
  };
}

function finalizeLynxEndGame(
  state: EngineState,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
): Pick<LynxEndGameState, "endGameTicksElapsed" | "endGameResult"> {
  if (endGameTicksElapsed === null || endGameResult === null) {
    return { endGameTicksElapsed, endGameResult };
  }

  // Death starts the countdown immediately. An exit starts it on the next tick.
  const countdownTicks = endGameTicksElapsed + (endGameResult === "failed" ? 1 : 0);
  state.timer.timeOffset = Math.min(0, 1 - countdownTicks);
  endGameTicksElapsed += 1;
  if (countdownTicks >= 13) {
    state.status = endGameResult;
  }

  return {
    endGameTicksElapsed,
    endGameResult,
  };
}

function advanceLynxEndGameAnimationFrame(
  endGameResult: LynxEndGameResult | null,
  endGameAnimationFrame: number | null,
): number | null {
  if (endGameResult !== "failed" || endGameAnimationFrame === null) {
    return endGameAnimationFrame;
  }

  return endGameAnimationFrame > 0 ? endGameAnimationFrame - 1 : null;
}

function clearLynxCouldntMove(state: EngineState): void {
  lynxChipRuntime(state).couldntMove = false;
}

function addLynxCantMove(state: EngineState): void {
  const chipRuntime = lynxChipRuntime(state);
  if (chipRuntime.couldntMove) {
    return;
  }

  chipRuntime.couldntMove = true;
  state.soundEffects |= 1 << LYNX_SOUND.CantMove;
}

function canLynxCreatureEnterWithInventoryOwner(
  state: EngineState,
  actorId: number,
  tileId: number,
  dir: number,
  inventoryOwner: ActorLocalInventoryOwner,
): boolean {
  const mask = lynxActorEntryMask(tileId, actorId);
  if ((mask & dir) === 0) {
    return false;
  }
  if (!canLynxActorEnterTile(tileId, state.inventory, inventoryOwner)) {
    return false;
  }
  if (lynxActorHazardOutcome(tileId, actorId) === "deny-entry") {
    return false;
  }
  return true;
}

function canLynxCreatureEnter(state: EngineState, actor: Pick<LynxRuntimeActor, "id" | "serial">, tileId: number, dir: number): boolean {
  return canLynxCreatureEnterWithInventoryOwner(
    state,
    actor.id,
    tileId,
    dir,
    projectLynxRuntimeActorInventoryOwner(state, actor),
  );
}

function effectiveLynxTargetTileId(state: EngineState, tileId: number): number {
  if (!lynxRuntimeState(state).toggleWallsPending) {
    return tileId;
  }
  return lynxToggledWallTileId(tileId);
}

function probeLynxChipTargetCellForState(
  state: EngineState,
  pos: number,
  dir: number,
  claimedCell = false,
) {
  return probeLynxChipTargetCell(state, pos, dir, {
    claimedCell,
    toggleWallsPending: lynxRuntimeState(state).toggleWallsPending,
  });
}

function canLynxExitTile(state: EngineState, tileId: number, actorId: number, dir: number, releasing: boolean): boolean {
  if ((lynxExitMovementMask(tileId) & dir) === 0) {
    return false;
  }
  const behaviorResult = probeLynxTileExitEffect(tileId, dir, releasing);
  if (behaviorResult !== null) {
    return behaviorResult;
  }
  if (lynxRequiresReleaseToExit(tileId)) {
    return releasing;
  }
  if (isLynxSlide(tileId) && (actorId !== MS_TILE.Chip || !hasLynxBoots(state, MS_TILE.Boots_Slide))) {
    return getLynxSlideDirection(state, tileId, false) !== backDirection(dir);
  }
  return true;
}

function createLynxActorMovementContext(
  state: EngineState,
  actors: LynxRuntimeActor[],
  resolveButtonEffects: (pos: number, tileId: number) => number = () => 0,
  fallingCollision:
    | {
        chipPos: number;
        chipZ: number;
        recordCollision(actor: LynxRuntimeActor): void;
      }
    | undefined = undefined,
): LynxActorMovementContext {
  return {
    state,
    actors,
    soundBits: {
      trapEntered: 1 << LYNX_SOUND.TrapEntered,
      waterSplash: 1 << LYNX_SOUND.WaterSplash,
      bombExplodes: 1 << LYNX_SOUND.BombExplodes,
      blockMoving: 1 << LYNX_SOUND.BlockMoving,
    },
    activeLayerZ: () => activeLynxLayerZ(state),
    canExitTile: (tileId, actorId, dir, releasing) => canLynxExitTile(state, tileId, actorId, dir, releasing),
    chipActsWallForMobs: (pos, z) => lynxChipActsWallForMobs(state, pos, z),
    queryTargetOccupancy: (pos, z) => queryLynxOccupancyOnLayer(state, actors, pos, z),
    interactionOutcome: (actor, target) => lynxActorInteractionOutcome(actor.id, lynxInteractionTargetFromOccupancy(target)),
    clearAnimationAt: (pos, z) => {
      clearLynxAnimationAt(state, actors, pos, z);
    },
    applyMobExitFloorEffect: (pos, z) => applyLynxExitedMobSourceFloorEffect(state, pos, z),
    canActorEnter: (actor, tileId, dir) => canLynxCreatureEnter(state, actor as LynxRuntimeActor, tileId, dir),
    arrivalOutcome: (actor, floorId) =>
      lynxRuntimeActorArrivalOutcome(floorId, actor.id, projectLynxRuntimeActorInventoryOwner(state, actor as LynxRuntimeActor)),
    effectiveTargetTileId: (tileId) => effectiveLynxTargetTileId(state, tileId),
    turnBlockedIceDirection: (dir, floorId) => applyLynxIceWallTurn(backDirection(dir), floorId),
    shouldTurnBlockedIce: (actor, floorId) =>
      lynxBlockedMoveFloorImpactAction(actor.id) === null || !lynxActorTreatsForcedFloorAsNormal(state, actor as LynxRuntimeActor, floorId),
    applyIceWallTurn: applyLynxIceWallTurn,
    treatsForcedFloorAsNormal: (actor, floorId) => (
      lynxActorTreatsForcedFloorAsNormal(state, actor as LynxRuntimeActor, floorId)
    ),
    resolveButtonEffects,
    removeActor: (actor, animationTileId, destruction) => {
      removeLynxActor(state, actors, actor as LynxRuntimeActor, animationTileId, destruction);
    },
    animationTileId: lynxAnimationTileId,
    waterSplashTileId: LYNX_ANIMATION_TILE.Water_Splash,
    bombExplosionTileId: LYNX_ANIMATION_TILE.Bomb_Explosion,
    isChipAt: (pos, z) => fallingCollision !== undefined && pos === fallingCollision.chipPos && z === fallingCollision.chipZ,
    recordFallingChipCollision: (actor) => {
      if (fallingCollision !== undefined) {
        fallingCollision.recordCollision(actor as LynxRuntimeActor);
      }
    },
    recordMoveCompleted: (
      actor: LynxRuntimeActor,
      floorId: number,
      beforePos: number,
      beforeZ: number,
      movementDirection: number,
      movementRole: "self" | "push" | "forced",
    ) => {
      const z = actor.z ?? activeLynxLayerZ(state);
      recordLynxNativeCausalEvent(state, {
        kind: "move-completed",
        actorId: actor.id,
        actorSerial: actor.serial,
        tileId: floorId,
        direction: movementDirection,
        movementRole,
        before: { pos: beforePos, z: beforeZ },
        after: { pos: actor.pos, z },
        phase: "movement-commit",
      });
    },
    applyArrivalEffects: (actor) =>
      applyLynxActorArrivalEffects(
        {
          state,
          inventoryOwner: projectLynxRuntimeActorInventoryOwner(state, actor as LynxRuntimeActor),
          runtimeEntry: lynxRuntimeActorEntry(state, (actor as LynxRuntimeActor).serial),
          soundBits: {
            doorOpened: 1 << LYNX_SOUND.DoorOpened,
            socketOpened: 1 << LYNX_SOUND.SocketOpened,
            tileEmptied: 1 << LYNX_SOUND.TileEmptied,
            wallCreated: 1 << LYNX_SOUND.WallCreated,
            bootsStolen: 1 << LYNX_SOUND.BootsStolen,
            itemCollected: 1 << LYNX_SOUND.ItemCollected,
            icCollected: 1 << LYNX_SOUND.IcCollected,
          },
          resolveButtonEffects,
        },
        actor.id,
        actor.pos,
      ),
  };
}

function createLynxCompletedChipMoveContext(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
) {
  return {
    state,
    soundBits: {
      doorOpened: 1 << LYNX_SOUND.DoorOpened,
      socketOpened: 1 << LYNX_SOUND.SocketOpened,
      tileEmptied: 1 << LYNX_SOUND.TileEmptied,
      wallCreated: 1 << LYNX_SOUND.WallCreated,
      bootsStolen: 1 << LYNX_SOUND.BootsStolen,
      itemCollected: 1 << LYNX_SOUND.ItemCollected,
      icCollected: 1 << LYNX_SOUND.IcCollected,
      trapEntered: 1 << LYNX_SOUND.TrapEntered,
      chipWins: 1 << LYNX_SOUND.ChipWins,
    },
    resolveButtonEffects: (pos: number, tileId: number) => resolveLynxButtonEffects(
      state,
      level,
      actors,
      pos,
      tileId,
      { actorId: MS_TILE.Chip, actorSerial: null },
    ),
    applyThiefHook: () =>
      applyLynxActorThiefHook(state, MS_TILE.Chip, projectLynxActorInventoryOwner(MS_TILE.Chip, state.inventory)),
    queueCollectedTool: (pos: number, tileId: number) => {
      queueLynxToolInventoryReplacement(
        lynxPortableToolRuntime(state),
        state.inventory,
        tileId,
        pos,
        activeLynxLayerZ(state),
      );
    },
    springTrap: (pos: number) => {
      springLynxTrap(state, level, actors, pos);
    },
    hasBoot: (tileId: number) => hasLynxBoots(state, tileId),
    applyIceWallTurn: applyLynxIceWallTurn,
    activeLayerZ: () => activeLynxLayerZ(state),
    recordCausalEvent: (event: LynxNativeCausalEventSeed) => recordLynxNativeCausalEvent(state, event),
    hintText: () => levelHintTextAtZ(level, activeLynxLayerZ(state)),
    failChip: (
      chipPos: number,
      chipDir: number,
      endGameTicksElapsed: number | null,
      endGameResult: LynxEndGameResult | null,
      endGameAnimationTileId: number | null,
      endGameAnimationFrame: number | null,
      reason: "drowned" | "burned" | "bombed",
      hazardTileId: number,
    ) =>
      failLynxChip(
        state,
        actors,
        chipPos,
        chipDir,
        0,
        endGameTicksElapsed,
        endGameResult,
        endGameAnimationTileId,
        endGameAnimationFrame,
        reason,
        null,
        false,
        hazardTileId,
      ),
    startCompletedEndGame: (
      endGameTicksElapsed: number | null,
      endGameResult: LynxEndGameResult | null,
      endGameAnimationTileId: number | null,
      endGameAnimationFrame: number | null,
    ) =>
      startLynxEndGame(
        state,
        endGameTicksElapsed,
        endGameResult,
        endGameAnimationTileId,
        endGameAnimationFrame,
        "completed",
        null,
      ),
  };
}

function createLynxPostMoveContext(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
) {
  return {
    state,
    applyCompletedMove: (
      chipPos: number,
      chipDir: number,
      chipMoveKind: LynxMoveKind,
      endGameTicksElapsed: number | null,
      endGameResult: LynxEndGameResult | null,
      endGameAnimationTileId: number | null,
      endGameAnimationFrame: number | null,
    ) =>
      applyCompletedLynxChipMove(
        state,
        level,
        actors,
        chipPos,
        chipDir,
        chipMoveKind,
        endGameTicksElapsed,
        endGameResult,
        endGameAnimationTileId,
        endGameAnimationFrame,
      ),
    chipMovementSpeed: (floorId: number, moveKind: LynxMoveKind = "planar") =>
      // Legacy continuemovement leaves even a later forced exit at moving=8.
      lynxChipRuntime(state).chipStuck ? 0 : lynxChipMovementSpeed(state, floorId, moveKind),
    springTrap: (pos: number) => {
      springLynxTrap(state, level, actors, pos);
    },
    resolveTeleports: (chipPos: number, chipDir: number, chipMoving: number, animation: LynxTeleportAnimation | null) =>
      resolveLynxTeleports(state, level, actors, chipPos, chipDir, chipMoving, animation),
    clearDeferredBlockPushes: () => {
      clearDeferredLynxBlockPushes(actors);
    },
  };
}

function createLynxTrapReleaseContext(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
) {
  return {
    state,
    markTrapReleaseCantMove: () => {
      lynxChipRuntime(state).trapReleaseCantMoveThisTick = true;
    },
    addCantMove: () => {
      addLynxCantMove(state);
    },
    resolveEntryCollision: (targetPos: number, dir: number) => {
      const collision = resolveLynxChipCollision(
        state, actors, [], null, null, targetPos, dir, 8, "planar", null, null, null, null,
      );
      return collision.endGameResult === "failed" ? collision : null;
    },
    findTargetBlock: (targetPos: number) => {
      const target = queryLynxOccupancyOnLayer(state, actors, targetPos);
      return (
        target.claimed &&
        target.kind === OCCUPANCY_TARGET_KIND.runtimeActor &&
        !!target.runtimeActor &&
        isMsBlockActorId(target.runtimeActor.id)
      );
    },
    probeTargetCell: (targetPos: number, dir: number, claimedCell: boolean) =>
      probeLynxChipTargetCellForState(state, targetPos, dir, claimedCell),
    targetCellAllowsPush: (probe: ReturnType<typeof probeLynxChipTargetCellForState>) => lynxChipTargetCellAllowsPush(probe),
    targetCellAllowsEntry: (probe: ReturnType<typeof probeLynxChipTargetCellForState>) => lynxChipTargetCellAllowsEntry(probe),
    tryPushBlock: (targetPos: number, dir: number) => tryPushLynxBlock(state, level, actors, targetPos, dir),
    canEnterAfterPushingBlock: (
      targetPos: number,
      dir: number,
      probe: ReturnType<typeof probeLynxChipTargetCellForState>,
    ) =>
      canLynxChipEnterAfterPushingBlock(state, targetPos, dir, probe),
    revealHiddenWall: (targetPos: number) => revealBlockedLynxChipEnterTile(state, targetPos),
    settlePrimedToolDrop: (originPos: number, originZ: number) => {
      settleLynxPrimedToolDrop(
        state,
        lynxPortableToolRuntime(state),
        state.inventory,
        originPos,
        originZ,
        (layerZ, run) => withLynxLayer(state, layerZ, run),
      );
    },
    activeLayerZ: () => activeLynxLayerZ(state),
    chipMovementSpeed: (floorId: number, moveKind: LynxMoveKind = "planar") =>
      lynxChipMovementSpeed(state, floorId, moveKind),
    applyCompletedMove: (
      chipPos: number,
      chipDir: number,
      chipMoveKind: LynxMoveKind,
      endGameTicksElapsed: number | null,
      endGameResult: LynxEndGameResult | null,
      endGameAnimationTileId: number | null,
      endGameAnimationFrame: number | null,
    ) =>
      applyCompletedLynxChipMove(
        state,
        level,
        actors,
        chipPos,
        chipDir,
        chipMoveKind,
        endGameTicksElapsed,
        endGameResult,
        endGameAnimationTileId,
        endGameAnimationFrame,
      ),
  };
}

function createLynxTickBookkeepingContext(state: EngineState) {
  return {
    state,
    soundBits: {
      fireWalking: 1 << LYNX_SOUND.FireWalking,
      waterWalking: 1 << LYNX_SOUND.WaterWalking,
      iceWalking: 1 << LYNX_SOUND.IceWalking,
      skatingForward: 1 << LYNX_SOUND.SkatingForward,
      skatingTurn: 1 << LYNX_SOUND.SkatingTurn,
      slideWalking: 1 << LYNX_SOUND.SlideWalking,
      sliding: 1 << LYNX_SOUND.Sliding,
    },
    hasBoot: (tileId: number) => hasLynxBoots(state, tileId),
    resetFloorSounds: () => {
      resetLynxFloorSounds(state);
    },
    updateViewFromMovement: (
      chipPos: number,
      chipDir: number,
      chipMoving: number,
      chipMoveKind: LynxMoveKind,
    ) => {
      updateLynxViewFromMovement(state, chipPos, chipDir, chipMoving, chipMoveKind);
    },
    finalizeEndGame: (endGameTicksElapsed: number | null, endGameResult: LynxEndGameResult | null) =>
      finalizeLynxEndGame(state, endGameTicksElapsed, endGameResult),
  };
}

function advanceLynxMainRandom4(state: EngineState): number {
  const current = BigInt(state.replay.randomState.main.value);
  const next = ((current * 1103515245n) + 12345n) & 0x7fffffffn;
  state.replay.randomState.main.value = String(next);
  return Number(next >> 29n);
}

function advanceLynxPrng(state: EngineState): number {
  let prng1 = state.replay.randomState.lynx.prng1 & 0xff;
  let prng2 = state.replay.randomState.lynx.prng2 & 0xff;
  let n = ((prng1 >> 2) - prng1) & 0xff;
  if ((prng1 & 0x02) === 0) {
    n = (n - 1) & 0xff;
  }
  prng1 = ((prng1 >> 1) | (prng2 & 0x80)) & 0xff;
  prng2 = ((prng2 << 1) | (n & 0x01)) & 0xff;
  state.replay.randomState.lynx.prng1 = prng1;
  state.replay.randomState.lynx.prng2 = prng2;
  return (prng1 ^ prng2) & 0xff;
}

function left(dir: number): number {
  switch (dir) {
    case 1:
      return 2;
    case 2:
      return 4;
    case 4:
      return 8;
    case 8:
      return 1;
    default:
      return dir;
  }
}

function right(dir: number): number {
  switch (dir) {
    case 1:
      return 8;
    case 8:
      return 4;
    case 4:
      return 2;
    case 2:
      return 1;
    default:
      return dir;
  }
}

function back(dir: number): number {
  switch (dir) {
    case 1:
      return 4;
    case 4:
      return 1;
    case 2:
      return 8;
    case 8:
      return 2;
    default:
      return dir;
  }
}

function updateLynxViewChip(state: EngineState): void {
  state.chip = {
    id: -1,
    layer: -1,
    dir: "none",
    position: roundedBoardPosition(state.view.x, state.view.y, MS_GRID_WIDTH, MS_GRID_HEIGHT, 8),
    state: 0,
    source: "view",
  };
}

function hasLynxBoots(state: EngineState, tileId: number): boolean {
  const chipInventory = projectLynxActorInventoryOwner(MS_TILE.Chip, state.inventory);
  const inventorySlot = lynxInventorySlot(tileId);
  const inventoryIndex = lynxInventoryIndex(tileId);
  return inventorySlot === "boots" && inventoryIndex !== null ? actorInventoryHasBoot(chipInventory, inventoryIndex) : false;
}

export function lynxChipMovementSpeed(state: EngineState, floorId: number, moveKind: LynxMoveKind = "planar"): number {
  let speed = 2;

  if (moveKind === "air" || moveKind === "elevator") {
    speed *= 2;
  } else if (isLynxSlide(floorId) && !hasLynxBoots(state, MS_TILE.Boots_Slide)) {
    speed *= 2;
  } else if (isLynxIce(floorId) && !hasLynxBoots(state, MS_TILE.Boots_Ice)) {
    speed *= 2;
  }

  return speed;
}

function canLynxChipEnterCell(state: EngineState, pos: number, dir: number): boolean {
  return lynxChipTargetCellAllowsEntry(probeLynxChipTargetCellForState(state, pos, dir));
}

function lynxTeleportExitCollisionAllowsEntry(
  state: EngineState,
  target: ReturnType<typeof queryLynxOccupancyOnLayer>,
  interaction: ReturnType<typeof lynxActorInteractionOutcome>,
): boolean {
  const cell = state.map.cells[target.pos];
  return cell !== undefined &&
    isLynxTrapSpecialFloor(lynxChipProbeTileId(cell)) &&
    occupancyAllowsChipTeleportExitCollision(target, interaction);
}

function canLynxChipEnterTeleportExitCell(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pos: number,
  dir: number,
): boolean {
  const target = queryLynxOccupancyOnLayer(state, actors, pos, activeLynxLayerZ(state), {
    includeHiddenActors: true,
  });
  const targetProbe = probeLynxChipTargetCellForState(state, pos, dir, target.claimed);
  const interaction = lynxActorInteractionOutcome(MS_TILE.Chip, lynxInteractionTargetFromOccupancy(target, dir));
  return (lynxChipTargetCellAllowsEntry(targetProbe) || lynxTeleportExitCollisionAllowsEntry(state, target, interaction)) &&
    !interaction.denyMove;
}

function canLynxChipPushIntoClaimedCell(state: EngineState, pos: number, dir: number): boolean {
  return lynxChipTargetCellAllowsPush(probeLynxChipTargetCellForState(state, pos, dir, true));
}

function isLynxHeldOpenTrapBlock(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
): boolean {
  return (
    isMsBlockActorId(actor.id) &&
    isLynxTrapHeldOpen(
      state,
      level,
      actors,
      lynxPortableToolRuntime(state).portableItems,
      actor.pos,
      actor.z ?? activeLynxLayerZ(state),
    )
  );
}

function probeLynxChipMoveDirection(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  dir: number,
  mode: "probe" | "attempt" | "direct" = "probe",
) {
  const chipTeleported = lynxChipRuntime(state).chipTeleported;
  return probeLynxChipMoveDirectionWithContext(
    {
      state,
      chipPos,
      canExit: (probeDir) =>
        canLynxExitTile(state, topTileIdOr(state.map.cells, chipPos, MS_TILE.Empty), MS_TILE.Chip, probeDir, false),
      queryTargetOccupancy: (targetPos) =>
        queryLynxOccupancyOnLayer(state, actors, targetPos, activeLynxLayerZ(state), {
          includeHiddenActors: chipTeleported,
        }),
      probeTargetCell: (targetPos, probeDir, claimedCell) =>
        probeLynxChipTargetCellForState(state, targetPos, probeDir, claimedCell),
      interactionOutcome: (target) => lynxActorInteractionOutcome(MS_TILE.Chip, target),
      allowCollisionEntry: (target, interaction) =>
        chipTeleported && lynxTeleportExitCollisionAllowsEntry(state, target, interaction),
      canPushBlock: (block, probeDir) => {
        if (block.hidden || block.moving > 0 || (block.deferPush && !chipTeleported)) return false;
        // Only the button holder can release a standard trapped block.
        const allowRelease = block.id !== MS_TILE.Block;
        const canPush = canLynxRuntimeActorStartMovement(
          state,
          level,
          actors,
          block,
          probeDir,
          allowRelease && isLynxHeldOpenTrapBlock(state, level, actors, block),
        );
        // canpushblock sets the facing even when the path is currently blocked.
        // The button holder can attempt that direction later in this tick.
        if (mode !== "probe" && !canPush && block.id === MS_TILE.Block) block.dir = probeDir;
        return canPush;
      },
    },
    dir,
  );
}

function markPendingLynxChipPush(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  endGameTicksElapsed: number | null,
  inputCode: number,
) : boolean {
  if (chipMoving !== 0 || endGameTicksElapsed !== null || !isDirectionalInput(inputCode)) {
    return false;
  }

  const floorBeforeMove = topTileIdOr(state.map.cells, chipPos, MS_TILE.Empty);
  const forcedSlip =
    (isLynxSlide(floorBeforeMove) && !hasLynxBoots(state, MS_TILE.Boots_Slide)) ||
    (isLynxIce(floorBeforeMove) && !hasLynxBoots(state, MS_TILE.Boots_Ice));

  if (forcedSlip || !isDiagonalInput(inputCode)) {
    return false;
  }

  let queuedPush = false;
  if (isDiagonalInput(inputCode)) {
    if ((chipDir & inputCode) === 0) {
      const horizontalDir = inputCode & (2 | 8);
      if (horizontalDir !== 0) {
        const horizontalProbe = probeLynxChipMoveDirection(state, level, actors, chipPos, horizontalDir);
        const verticalDir = inputCode & (1 | 4);
        const verticalProbe =
          verticalDir !== 0
            ? probeLynxChipMoveDirection(state, level, actors, chipPos, verticalDir)
            : { canMove: false, pushBlockPos: null };
        const horizontalBlock =
          horizontalProbe.pushBlockPos !== null
            ? findLynxBlockActor(actors, horizontalProbe.pushBlockPos, activeLynxLayerZ(state))
            : null;
        if ((!horizontalProbe.canMove || horizontalBlock?.dormant) && horizontalProbe.pushBlockPos !== null) {
          queuedPush ||= queuePendingLynxBlockPush(state, level, actors, horizontalProbe.pushBlockPos, horizontalDir);
        }
        const slappedBlueWallPos =
          !horizontalProbe.canMove && verticalProbe.canMove
            ? findSlappedLynxBlueWallRevealPos(state, chipPos, horizontalDir)
            : null;
        if (slappedBlueWallPos !== null) {
          addLynxTileOverlay(
            state,
            activeLynxLayerZ(state),
            slappedBlueWallPos,
            "blue-wall-reveal",
            BLUE_WALL_VISUAL_REVEAL_TTL,
          );
        }
      }
      return queuedPush;
    }

    if (!forcedSlip && !canLynxExitTile(state, floorBeforeMove, MS_TILE.Chip, inputCode, false)) {
      return false;
    }

    const sameDir = chipDir;
    const otherDir = inputCode ^ chipDir;
    const sameProbe = probeLynxChipMoveDirection(state, level, actors, chipPos, sameDir);
    const otherProbe = probeLynxChipMoveDirection(state, level, actors, chipPos, otherDir);
    if (sameProbe.canMove && otherProbe.pushBlockPos !== null) {
      queuedPush ||= queuePendingLynxBlockPush(state, level, actors, otherProbe.pushBlockPos, otherDir);
    }
    const slappedBlueWallPos = sameProbe.canMove ? findSlappedLynxBlueWallRevealPos(state, chipPos, otherDir) : null;
    if (slappedBlueWallPos !== null) {
      addLynxTileOverlay(
        state,
        activeLynxLayerZ(state),
        slappedBlueWallPos,
        "blue-wall-reveal",
        BLUE_WALL_VISUAL_REVEAL_TTL,
      );
    }
    return queuedPush;
  }

  return queuedPush;
}

function queuePendingLynxBlockPush(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  targetPos: number,
  dir: number,
): boolean {
  const normalizedDir = normalizeDirection(dir);
  if (normalizedDir === 0) {
    return false;
  }

  const block = findLynxBlockActor(actors, targetPos, activeLynxLayerZ(state));
  if (!block || block.hidden || block.moving > 0 || (block.deferPush && !lynxChipRuntime(state).chipTeleported)) {
    return false;
  }

  block.dormant = false;
  block.intentDir = normalizedDir;
  block.dir = normalizedDir;
  block.pushed = !isLynxHeldOpenTrapBlock(state, level, actors, block);
  return true;
}

function pendingLynxChipPushInputCode(
  state: EngineState,
  chipDir: number,
  chipMoving: number,
  endGameTicksElapsed: number | null,
  queuedChipInputCode: number,
  queuedReplayInputCode: number,
  currentInputCode: number,
): number {
  if (chipMoving !== 0 || endGameTicksElapsed !== null) {
    return 0;
  }

  if (lynxChipRuntime(state).chipTeleported) {
    return chipDir;
  }
  if (lynxChipRuntime(state).chipStuck) return 0;

  return queuedChipInputCode || queuedReplayInputCode || currentInputCode;
}

function previewLynxChipPushRequest(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  inputCode: number,
): boolean {
  if (!isDirectionalInput(inputCode) || isDiagonalInput(inputCode)) {
    return false;
  }

  const probe = probeLynxChipMoveDirection(state, level, actors, chipPos, inputCode, "direct");
  if (probe.pushBlockPos !== null) {
    return queuePendingLynxBlockPush(state, level, actors, probe.pushBlockPos, inputCode);
  }

  return false;
}

function resolveLynxButtonEffects(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  pos: number,
  tileId: number,
  activator: { readonly actorId: number; readonly actorSerial: number | null } | null = null,
): number {
  const buttonZ = activeLynxLayerZ(state);
  const recordButtonActivation = (
    targetPos: number,
    targetTileId: number,
    targetStratum: "terrain" | "overlay",
    action: string,
  ): void => {
    recordLynxNativeCausalEvent(state, {
      kind: "device-activated",
      actorId: activator?.actorId ?? MS_TILE.Empty,
      actorSerial: activator?.actorSerial ?? null,
      tileId: targetTileId,
      targetStratum,
      sourceTileId: tileId,
      sourcePosition: { pos, z: buttonZ },
      sourceStratum: "overlay",
      action,
      before: { pos: targetPos, z: buttonZ },
      after: { pos: targetPos, z: buttonZ },
      phase: "device-action",
    });
  };
  switch (lynxButtonAction(tileId)) {
    case "turn-tanks":
      recordButtonActivation(pos, MS_TILE.Button_Blue, "overlay", "cc1:turn-tanks");
      break;
    case "turn-red-tanks-cw":
    case "turn-red-tanks-ccw":
      recordButtonActivation(pos, tileId, "overlay", `meme:${lynxButtonAction(tileId)}`);
      break;
    case "activate-cloner": {
      const clonerPos = findLynxClonerTarget(level, pos, buttonZ);
      if (clonerPos !== null) {
        recordButtonActivation(clonerPos, MS_TILE.CloneMachine, "terrain", "cc1:activate-cloner");
      }
      break;
    }
    case "spring-trap": {
      const trapPos = findLynxTrapTargetInLevel(level, pos, buttonZ);
      if (trapPos !== null) {
        recordButtonActivation(trapPos, MS_TILE.Beartrap, "terrain", "cc1:spring-trap");
      }
      break;
    }
  }
  return applyLynxTileActivationEffect(
    {
      queueTankReversals: () => {
        queueLynxTankReversals(state, actors);
      },
      queueRedTankTurns: (quarterTurns: number) => {
        for (const actor of actors) {
          if (actor.hidden || lynxTankPolicy(actor.id)?.buttonFamily !== "red") continue;
          actor.quarterTurnsPending = ((actor.quarterTurnsPending ?? 0) + quarterTurns + 4) % 4;
        }
      },
      toggleWalls: () => {
        for (const layer of state.map.layers ?? [{ z: buttonZ, cells: state.map.cells }]) {
          for (const [targetPos, cell] of layer.cells.entries()) {
            for (const target of [cell.top, cell.bottom]) {
              if (!lynxTileHasTag(target.id, "toggleable")) continue;
              const resultingTileId = lynxToggledWallTileId(target.id);
              recordLynxNativeCausalEvent(state, {
                kind: "device-activated",
                actorId: activator?.actorId ?? MS_TILE.Empty,
                actorSerial: activator?.actorSerial ?? null,
                tileId: target.id,
                resultingTileId,
                sourceTileId: tileId,
                sourcePosition: { pos, z: buttonZ },
                sourceStratum: "overlay",
                action: "cc1:toggle-walls-queued",
                beforeState: `cc1:device-state-${target.id}`,
                afterState: `cc1:device-state-${resultingTileId}`,
                before: { pos: targetPos, z: layer.z },
                after: { pos: targetPos, z: layer.z },
                phase: "device-action",
              });
            }
          }
        }
        lynxRuntimeState(state).toggleWallsPending = !lynxRuntimeState(state).toggleWallsPending;
        if (actors.some((actor) => actor.plannedPath !== undefined)) {
          lynxRuntimeState(state).smartTeethRoutesDirty = true;
        }
      },
      activateCloner: (buttonPos) => activateLynxCloner(state, level, actors, buttonPos),
      buttonPushedSound: 1 << LYNX_SOUND.ButtonPushed,
    },
    pos,
    tileId,
  );
}

function resolveLynxChipInputForCurrentState(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  inputCode: number,
  onQueuedPush: (() => void) | undefined = undefined,
): number {
  return resolveLynxChipInputDirection(chipDir, inputCode, {
    probeMove: (dir) => {
      const probe = probeLynxChipMoveDirection(state, level, actors, chipPos, dir, "attempt");
      if (probe.pushBlockPos !== null && queuePendingLynxBlockPush(state, level, actors, probe.pushBlockPos, dir)) {
        onQueuedPush?.();
      }
      return probe;
    },
    isDormantBlockAt: (pos) => {
      const block = findLynxBlockActor(actors, pos, activeLynxLayerZ(state));
      return !!block && !block.hidden && block.dormant;
    },
  });
}

function canLynxChipEnterAfterPushingBlock(
  state: EngineState,
  targetPos: number,
  dir: number,
  targetEntryProbe: ReturnType<typeof probeLynxChipTargetCellForState>,
): boolean {
  if (lynxChipTargetCellStopsOnPush(targetEntryProbe)) {
    revealBlockedLynxChipEnterTile(state, targetPos);
    return false;
  }

  if (revealBlockedLynxChipEnterTile(state, targetPos)) {
    return false;
  }

  return lynxChipTargetCellAllowsEntry(probeLynxChipTargetCellForState(state, targetPos, dir));
}

function revealBlockedLynxChipEnterTile(state: EngineState, targetPos: number): boolean {
  if (!applyLynxBlockedChipEnterEffect(state, targetPos)) {
    return false;
  }
  state.map.hash = mapHash(state.map.cells);
  return true;
}

function applyCompletedLynxChipMove(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoveKind: LynxMoveKind,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
): LynxEndGameState & { chipPos: number; chipDir: number } {
  clearLynxCouldntMove(state);
  const completed = applyCompletedLynxChipMoveWithContext(
    createLynxCompletedChipMoveContext(state, level, actors),
    chipPos,
    chipDir,
    chipMoveKind,
    endGameTicksElapsed,
    endGameResult,
    endGameAnimationTileId,
    endGameAnimationFrame,
  );
  if (chipMoveKind === "air" && isLynxIce(topTileIdOr(state.map.cells, completed.chipPos, MS_TILE.Empty))) {
    lynxChipRuntime(state).chipIgnoreIceFromAir = true;
  }
  return completed;
}

export const LYNX_SOUND = {
  ChipLoses: 0,
  ChipWins: 1,
  TimeOut: 2,
  TimeLow: 3,
  Derezz: 4,
  CantMove: 5,
  IcCollected: 6,
  ItemCollected: 7,
  BootsStolen: 8,
  Teleporting: 9,
  DoorOpened: 10,
  SocketOpened: 11,
  ButtonPushed: 12,
  TileEmptied: 13,
  WallCreated: 14,
  TrapEntered: 15,
  BombExplodes: 16,
  WaterSplash: 17,
  BlockMoving: 18,
  SkatingForward: 19,
  SkatingTurn: 20,
  Sliding: 21,
  SlideWalking: 22,
  IceWalking: 23,
  WaterWalking: 24,
  FireWalking: 25,
} as const;

const LYNX_ONE_SHOT_MASK = (1 << 18) - 1;
export const LYNX_FLOOR_SOUND_MASK =
  (1 << LYNX_SOUND.SkatingForward) |
  (1 << LYNX_SOUND.SkatingTurn) |
  (1 << LYNX_SOUND.Sliding) |
  (1 << LYNX_SOUND.SlideWalking) |
  (1 << LYNX_SOUND.IceWalking) |
  (1 << LYNX_SOUND.WaterWalking) |
  (1 << LYNX_SOUND.FireWalking);

function resetLynxFloorSounds(state: EngineState): void {
  state.soundEffects &= ~LYNX_FLOOR_SOUND_MASK;
}

function toggleLynxWalls(state: EngineState): void {
  for (const layer of state.map.layers ?? [{ z: state.map.cells[0]?.position.z ?? 1, cells: state.map.cells }]) {
    for (const [pos, cell] of layer.cells.entries()) {
      if (lynxTileHasTag(cell.top.id, "toggleable")) {
        const beforeTileId = cell.top.id;
        cell.top.id = lynxToggledWallTileId(cell.top.id);
        recordLynxNativeCausalEvent(state, {
          kind: "device-state-changed",
          actorId: MS_TILE.Empty,
          actorSerial: null,
          tileId: beforeTileId,
          resultingTileId: cell.top.id,
          action: "cc1:toggle-walls",
          beforeState: `cc1:device-state-${beforeTileId}`,
          afterState: `cc1:device-state-${cell.top.id}`,
          before: { pos, z: layer.z },
          after: { pos, z: layer.z },
          phase: "device-action",
        });
      }
      if (lynxTileHasTag(cell.bottom.id, "toggleable")) {
        const beforeTileId = cell.bottom.id;
        cell.bottom.id = lynxToggledWallTileId(cell.bottom.id);
        recordLynxNativeCausalEvent(state, {
          kind: "device-state-changed",
          actorId: MS_TILE.Empty,
          actorSerial: null,
          tileId: beforeTileId,
          resultingTileId: cell.bottom.id,
          action: "cc1:toggle-walls",
          beforeState: `cc1:device-state-${beforeTileId}`,
          afterState: `cc1:device-state-${cell.bottom.id}`,
          before: { pos, z: layer.z },
          after: { pos, z: layer.z },
          phase: "device-action",
        });
      }
    }
  }
}

function isLynxIce(tileId: number): boolean {
  return lynxTileForcedFloorKind(tileId) === "ice";
}

function isLynxSlide(tileId: number): boolean {
  return lynxTileForcedFloorKind(tileId) === "slide";
}

function getLynxSlideDirection(state: EngineState, floorId: number, advance: boolean): number {
  const fixedDir = lynxFixedSlideDirection(floorId);
  if (fixedDir !== 0) {
    return fixedDir;
  }
  if (floorId !== MS_TILE.Slide_Random) {
    return 0;
  }
  const chipRuntime = lynxChipRuntime(state);
  if (advance) {
    chipRuntime.lastRandomSlideDir = right(chipRuntime.lastRandomSlideDir || 1);
  }
  return chipRuntime.lastRandomSlideDir || 1;
}

function applyLynxIceWallTurn(dir: number, floorId: number): number {
  return lynxIceWallTurn(floorId, dir);
}

function getLynxChipForcedMove(
  context: LynxTickContext,
  floorId: number,
  chipDir: number,
): {
  dir: number;
  discardInput: boolean;
  moveKind?: "air" | "elevator";
} {
  const chipRuntime = lynxChipRuntime(context.state);
  if (chipShouldStartLynxAirMove(context, floorId)) {
    return { dir: 0, discardInput: true, moveKind: "air" };
  }
  if (
    isLynxElevator(floorId) &&
    canLynxChipUseElevator(
      context,
      chipDir,
      (pushDir, targetZ) => {
        const blockingActor = context.findVisibleActorAt(context.chipPos, targetZ);
        if (!blockingActor) {
          return false;
        }
        return withLynxLayer(context.state, targetZ, () =>
          canLynxRuntimeActorStartMovement(
            context.state,
            context.level,
            context.actors,
            blockingActor as LynxRuntimeActor,
            pushDir,
          ),
        );
      },
    )
  ) {
    return { dir: 0, discardInput: true, moveKind: "elevator" };
  }
  // Native Lynx does not apply forced-floor carry on the opening tick.
  if (context.state.timer.currentTime < 0) {
    return { dir: 0, discardInput: false };
  }
  if (chipRuntime.chipTeleported) {
    chipRuntime.chipTeleported = false;
    return { dir: chipDir, discardInput: true };
  }
  if (chipRuntime.chipStuck) {
    return { dir: 0, discardInput: true };
  }
  if (isLynxSlide(floorId)) {
    return hasLynxBoots(context.state, MS_TILE.Boots_Slide)
      ? { dir: 0, discardInput: false }
      : { dir: getLynxSlideDirection(context.state, floorId, true), discardInput: !chipRuntime.chipSlideToken };
  }
  if (isLynxIce(floorId)) {
    if (chipRuntime.chipIgnoreIceFromAir) {
      return { dir: 0, discardInput: false };
    }
    return hasLynxBoots(context.state, MS_TILE.Boots_Ice)
      ? { dir: 0, discardInput: false }
      : { dir: chipDir, discardInput: true };
  }
  return { dir: 0, discardInput: false };
}

function forcedLynxActorDirection(state: EngineState, actor: LynxRuntimeActor, floorId: number, currentTime: number): number {
  if (lynxActorTreatsForcedFloorAsNormal(state, actor, floorId)) {
    return 0;
  }

  return forcedLynxActorDirectionByStrategy(
    lynxActorMovementStrategyId(actor.id),
    (forcedFloorId) => getLynxSlideDirection(state, forcedFloorId, true),
    actor,
    floorId,
    currentTime,
  );
}

function updateLynxChipStartMovementState(state: EngineState, floorId: number, chosenInputCode: number): void {
  const chipRuntime = lynxChipRuntime(state);
  const updated = applyLynxChipStartMoveStateByStrategy(
    lynxActorMovementStrategyId(MS_TILE.Chip),
    {
      hasSlideBoot: () => hasLynxBoots(state, MS_TILE.Boots_Slide),
      hasIceBoot: () => hasLynxBoots(state, MS_TILE.Boots_Ice),
      applyIceWallTurn: applyLynxIceWallTurn,
    },
    floorId,
    chosenInputCode,
    chipRuntime.chipIgnoreIceFromAir ?? false,
    chipRuntime.chipSlideToken ?? false,
  );
  chipRuntime.chipIgnoreIceFromAir = updated.chipIgnoreIceFromAir;
  chipRuntime.chipSlideToken = updated.chipSlideToken;
}

function turnLynxChipAroundOnBlockedIce(state: EngineState, floorId: number, attemptedDir: number): number {
  return blockedLynxChipMoveDirectionByStrategy(
    lynxActorMovementStrategyId(MS_TILE.Chip),
    {
      hasSlideBoot: () => hasLynxBoots(state, MS_TILE.Boots_Slide),
      hasIceBoot: () => hasLynxBoots(state, MS_TILE.Boots_Ice),
      applyIceWallTurn: applyLynxIceWallTurn,
    },
    floorId,
    attemptedDir,
  );
}

function updateLynxViewFromMovement(
  state: EngineState,
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  chipMoveKind: LynxMoveKind = "planar",
): void {
  let viewX = (chipPos % MS_GRID_WIDTH) * 8;
  let viewY = Math.floor(chipPos / MS_GRID_WIDTH) * 8;

  if (chipMoving > 0 && chipMoveKind === "planar") {
    switch (chipDir) {
      case 1:
        viewY += chipMoving;
        break;
      case 2:
        viewX += chipMoving;
        break;
      case 4:
        viewY -= chipMoving;
        break;
      case 8:
        viewX -= chipMoving;
        break;
      default:
        break;
    }
  }

  state.view = { x: viewX, y: viewY };
  updateLynxViewChip(state);
}

function chipCanOccupyLynxTeleport(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pos: number,
): boolean {
  const landing = queryLynxOccupancyOnLayer(state, actors, pos);
  // A creature's unsuccessful teleport probe can clear another creature's
  // claim while it is still moving. Lynx uses the claim for landing.
  return !landing.claimed && (
    landing.kind === OCCUPANCY_TARGET_KIND.empty || landing.kind === OCCUPANCY_TARGET_KIND.runtimeActor
  );
}

function claimedLynxChipTeleportExitIsValid(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  exitPos: number,
  dir: number,
): boolean {
  const target = queryLynxOccupancyOnLayer(state, actors, exitPos, activeLynxLayerZ(state), {
    includeHiddenActors: true,
  });
  const runtimeActor = target.kind === OCCUPANCY_TARGET_KIND.runtimeActor ? target.runtimeActor ?? null : null;
  const block =
    target.claimed && runtimeActor !== null && isMsBlockActorId(runtimeActor.id)
      ? runtimeActor
      : null;
  if (!block) {
    if (runtimeActor !== null) {
      const interaction = lynxActorInteractionOutcome(MS_TILE.Chip, lynxInteractionTargetFromOccupancy(target, dir));
      if (lynxTeleportExitCollisionAllowsEntry(state, target, interaction)) {
        return true;
      }
    }
    // Legacy probes Chip entering the exit square. An occupying creature
    // can move in another direction before Chip takes the forced step.
    return runtimeActor === null || canLynxChipEnterCell(state, exitPos, dir);
  }
  if (block.hidden || block.moving > 0 || (block.deferPush && !lynxChipRuntime(state).chipTeleported)) {
    return false;
  }
  return canLynxRuntimeActorStartMovement(state, level, actors, block, dir) && canLynxChipEnterCell(state, exitPos, dir);
}

function createLynxTeleportContext(state: EngineState, level: LynxLevel, actors: LynxRuntimeActor[]): LynxTeleportContext {
  return {
    state,
    actors,
    activeLayerZ: () => activeLynxLayerZ(state),
    withLayer: (z, run) => withLynxLayer(state, z, run),
    chipActsWallForMobs: (pos, z) => lynxChipActsWallForMobs(state, pos, z),
    chipTeleportLandingIsClear: (teleportPos) => chipCanOccupyLynxTeleport(state, actors, teleportPos),
    canChipEnter: (pos, dir) => canLynxChipEnterTeleportExitCell(state, actors, pos, dir),
    claimedChipTeleportExitIsValid: (exitPos, dir) => claimedLynxChipTeleportExitIsValid(state, level, actors, exitPos, dir),
    moveAnimation: (actor, destination) => {
      const z = actor.z ?? activeLynxLayerZ(state);
      const animation = lynxVisualRuntime(state).animations.find((a) => a.pos === actor.pos && a.z === z);
      if (animation) animation.pos = destination;
      actor.pos = destination;
    },
    canActorExitTeleport: (actor) => {
      if (actor.isAnimation) {
        // Sprite IDs overlap extended actors. Legacy canmakemove uses
        // ordinary creature terrain rules and checks the exit claim.
        const exit = advanceToCell(state.map.cells, actor.pos, actor.dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
        if (!exit || hasTopTileFlags(state.map.cells, exit.pos, LYNX_CELL_FLAG.Claimed)) return false;
        const floor = effectiveLynxTargetTileId(state, exit.cell.top.id);
        return floor !== MS_TILE.Fire && (lynxCreatureMovementMask(floor) & actor.dir) !== 0;
      }
      return canLynxRuntimeActorStartMovement(
        state,
        level,
        actors,
        actor as LynxRuntimeActor,
        actor.dir,
        false,
        false,
        null,
        "probe",
      );
    },
    markChipTeleported: () => {
      lynxChipRuntime(state).chipTeleported = true;
      state.soundEffects |= 1 << LYNX_SOUND.Teleporting;
    },
    markChipStuck: () => {
      // In classic Lynx a failed search latches until restart. Teleport
      // resolution still retries every stationary tick in the same facing.
      if (level.lynxProfile !== "extended" && (level.layers?.length ?? 1) === 1) {
        lynxChipRuntime(state).chipStuck = true;
      }
    },
    settleChipTeleportDrop: (originPos, originZ) =>
      settleLynxPrimedToolDrop(
        state,
        lynxPortableToolRuntime(state),
        state.inventory,
        originPos,
        originZ,
        (layerZ, run) => withLynxLayer(state, layerZ, run),
      ),
    recordActorTeleport: (actor, originPos, destinationPos) => {
      const runtimeActor = actor as LynxRuntimeActor;
      const z = runtimeActor.z ?? activeLynxLayerZ(state);
      recordLynxNativeCausalEvent(state, {
        kind: "teleport",
        actorId: runtimeActor.id,
        actorSerial: runtimeActor.serial,
        tileId: MS_TILE.Teleport,
        direction: runtimeActor.dir,
        before: { pos: originPos, z },
        after: { pos: destinationPos, z },
        phase: "teleport-resolution",
      });
    },
  };
}

function resolveLynxTeleports(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  animation: LynxTeleportAnimation | null,
): number {
  const originPos = chipPos;
  const z = activeLynxLayerZ(state);
  const destinationPos = resolveLynxTeleportsWithContext(
    createLynxTeleportContext(state, level, actors),
    chipPos,
    chipDir,
    chipMoving,
    animation,
  );
  if (!animation && destinationPos !== originPos) {
    recordHintTrail(state, levelHintTextAtZ(level, z), destinationPos, z);
    recordLynxNativeCausalEvent(state, {
      kind: "teleport",
      actorId: MS_TILE.Chip,
      actorSerial: null,
      tileId: MS_TILE.Teleport,
      direction: chipDir,
      before: { pos: originPos, z },
      after: { pos: destinationPos, z },
      phase: "teleport-resolution",
    });
  }
  return destinationPos;
}

function resolveLynxPostChipMovement(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  chipMoveKind: LynxMoveKind,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
): LynxPostMoveResolution {
  return resolveLynxPostChipMovementWithContext(
    createLynxPostMoveContext(state, level, actors),
    chipPos,
    chipDir,
    chipMoving,
    chipMoveKind,
    endGameTicksElapsed,
    endGameResult,
    endGameAnimationTileId,
    endGameAnimationFrame,
  );
}

function finalizeLynxTickBookkeeping(
  state: EngineState,
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  chipMoveKind: LynxMoveKind,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
): Pick<LynxEndGameState, "endGameTicksElapsed" | "endGameResult"> {
  return finalizeLynxTickBookkeepingWithContext(
    createLynxTickBookkeepingContext(state),
    chipPos,
    chipDir,
    chipMoving,
    chipMoveKind,
    endGameTicksElapsed,
    endGameResult,
  );
}

function canLynxActorEnterAfterPushingBlock(
  state: EngineState,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  dir: number,
  releasing: boolean,
  clearAnimations: boolean,
  targetPos: number,
  targetBlock: LynxRuntimeActor,
  inventoryOwnerOverride: ActorLocalInventoryOwner | null,
): boolean {
  const baseContext = inventoryOwnerOverride
    ? {
        ...createLynxActorMovementContext(state, actors),
        canActorEnter: (_actor: LynxRuntimeActor, tileId: number, probeDir: number) =>
          canLynxCreatureEnterWithInventoryOwner(state, actor.id, tileId, probeDir, inventoryOwnerOverride),
      }
    : createLynxActorMovementContext(state, actors);

  return canLynxActorStartMovementWithContext(
    {
      ...baseContext,
      queryTargetOccupancy: (pos, z) => {
        const target = queryLynxOccupancyOnLayer(state, actors, pos, z);
        if (
          pos === targetPos &&
          target.claimed &&
          target.kind === OCCUPANCY_TARGET_KIND.runtimeActor &&
          target.runtimeActor?.serial === targetBlock.serial
        ) {
          return {
            kind: OCCUPANCY_TARGET_KIND.empty,
            pos,
            z,
            tileId: target.tileId,
            claimed: false,
          };
        }
        return target;
      },
    },
    actor,
    dir,
    releasing,
    clearAnimations,
  );
}

function canLynxRuntimeActorStartMovement(
  state: EngineState,
  level: LynxLevel | null,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  dir: number,
  releasing = false,
  clearAnimations = false,
  inventoryOwnerOverride: ActorLocalInventoryOwner | null = null,
  fireballIceBlockProbeMode: LynxFireballIceBlockProbeMode = "deny",
): boolean {
  const targetStep = advanceToCell(state.map.cells, actor.pos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (targetStep) {
    const target = queryLynxOccupancyOnLayer(state, actors, targetStep.pos, actor.z ?? activeLynxLayerZ(state));
    if (target.kind === OCCUPANCY_TARGET_KIND.portableItem) {
      const portablePolicy = lynxPortableItemMobOccupancyPolicy(target.portableItem, actor.id);
      if (portablePolicy === "acting-wall") {
        return false;
      }
      if (portablePolicy === "auto-capture") {
        return true;
      }
    }
    if (
      level !== null &&
      isMsBlockActorId(actor.id) &&
      target.claimed &&
      target.kind === OCCUPANCY_TARGET_KIND.runtimeActor &&
      !!target.runtimeActor &&
      isMsBlockActorId(target.runtimeActor.id)
    ) {
      const blockingBlock = target.runtimeActor;
      if (
        blockingBlock.hidden ||
        blockingBlock.moving > 0 ||
        (blockingBlock.deferPush && !lynxChipRuntime(state).chipTeleported) ||
        !canMsBlockPushBlock(actor.id, blockingBlock.id) ||
        !canLynxRuntimeActorStartMovement(
          state,
          level,
          actors,
          blockingBlock,
          dir,
          isLynxHeldOpenTrapBlock(state, level, actors, blockingBlock),
          clearAnimations,
        )
      ) {
        return false;
      }

      return canLynxActorEnterAfterPushingBlock(
        state,
        actors,
        actor,
        dir,
        releasing,
        clearAnimations,
        targetStep.pos,
        blockingBlock,
        inventoryOwnerOverride,
      );
    }

    const interaction = lynxActorInteractionOutcome(actor.id, lynxInteractionTargetFromOccupancy(target, dir));
    const fireballIceBlockMeltAllowed = canLynxFireballMeltCollisionTarget(
      state,
      actor.id,
      target,
      dir,
      inventoryOwnerOverride,
    );
    if (fireballIceBlockMeltAllowed) {
      if (fireballIceBlockProbeMode === "probe") {
        applyLynxFireballIceBlockMelt(state, actors, target);
        return false;
      }
      if (fireballIceBlockProbeMode === "attempt") {
        applyLynxFireballIceBlockMelt(state, actors, target);
        return false;
      }
    }
    if (interaction.denyMove) {
      return false;
    }
    if (
      target.kind !== OCCUPANCY_TARGET_KIND.empty &&
      target.kind !== OCCUPANCY_TARGET_KIND.chip &&
      (interaction.removeMovingActor || interaction.removeTargetActor || interaction.consumeTarget)
    ) {
      return true;
    }
  }

  if (inventoryOwnerOverride) {
    return canLynxActorStartMovementWithContext(
      {
        ...createLynxActorMovementContext(state, actors),
        canActorEnter: (_actor, tileId, probeDir) =>
          canLynxCreatureEnterWithInventoryOwner(state, actor.id, tileId, probeDir, inventoryOwnerOverride),
      },
      actor,
      dir,
      releasing,
      clearAnimations,
    );
  }

  return canLynxActorStartMovementWithContext(
    createLynxActorMovementContext(state, actors),
    actor,
    dir,
    releasing,
    clearAnimations,
  );
}

function createLynxCreatureControllerContext(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  currentTime: number,
  stepping: number,
): LynxCreatureControllerContext {
  return {
    chipPos,
    currentTime,
    stepping,
    withLayer: (z, run) => withLynxLayer(state, z, run),
    floorAt: (pos) => topTileIdOr(state.map.cells, pos, MS_TILE.Empty),
    canStart: (actor, dir) =>
      canLynxRuntimeActorStartMovement(state, level, actors, actor as LynxRuntimeActor, dir, false, true, null, "attempt"),
    chooseBlobDirection: () => {
      const clockwise = [1, 8, 4, 2];
      return clockwise[advanceLynxMainRandom4(state)] ?? 0;
    },
    chooseWalkerRandomDirection: (dir) => [dir, right(dir), back(dir), left(dir)][advanceLynxPrng(state) & 3] ?? dir,
    slideDirection: (floorId) => getLynxSlideDirection(state, floorId, true),
    treatsForcedFloorAsNormal: (actor, floorId) => lynxActorTreatsForcedFloorAsNormal(state, actor as LynxRuntimeActor, floorId),
    plannedDirection: (actor) => {
      const nextStep = (actor as LynxRuntimeActor).plannedPath?.[1];
      return nextStep?.wait ? 0 : nextStep?.dir ?? 0;
    },
  };
}

function chooseLynxCreatureMoveForTick(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  chipPos: number,
  currentTime: number,
  stepping: number,
): void {
  chooseLynxCreatureMoveForTickWithContext(
    createLynxCreatureControllerContext(state, level, actors, chipPos, currentTime, stepping),
    actor,
  );
}

function startLynxRuntimeActorMovement(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  dir: number,
  releasing = false,
): MovementAttemptResult {
  const preMoveCollision = resolveLynxRuntimeActorPreMoveCollision(state, actors, actor, dir);
  if (preMoveCollision) {
    return preMoveCollision;
  }

  const floorBeforeMove = topTileIdOr(state.map.cells, actor.pos, MS_TILE.Empty);
  const targetStep = advanceToCell(state.map.cells, actor.pos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
  if (
    targetStep &&
    isMsBlockActorId(actor.id) &&
    canLynxRuntimeActorStartMovement(state, level, actors, actor, dir, releasing)
  ) {
    const target = queryLynxOccupancyOnLayer(state, actors, targetStep.pos, actor.z ?? activeLynxLayerZ(state));
    if (
      target.claimed &&
      target.kind === OCCUPANCY_TARGET_KIND.runtimeActor &&
      !!target.runtimeActor &&
      isMsBlockActorId(target.runtimeActor.id)
    ) {
      startLynxRuntimeActorMovement(
        state,
        level,
        actors,
        target.runtimeActor,
        dir,
        isLynxHeldOpenTrapBlock(state, level, actors, target.runtimeActor),
      );
    }
  }
  const result = startLynxActorMovementWithContext(createLynxActorMovementContext(state, actors), actor, dir, releasing);
  if (!movementDidSucceed(result)) {
    revealBlockedLynxBallisticEnter(state, actor, dir);
    maybeRevertLynxPortableBackedActorOnBlockedMove(state, actors, actor, floorBeforeMove, releasing);
  }
  return result;
}

function finishLynxRuntimeActorMovement(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  fallingCollision:
    | {
        chipPos: number;
        chipZ: number;
        recordCollision(actor: LynxRuntimeActor): void;
      }
    | undefined = undefined,
): ArrivalResult {
  return finishLynxActorMovementWithContext(
    createLynxActorMovementContext(
      state,
      actors,
      (pos, tileId) => resolveLynxButtonEffects(
        state,
        level,
        actors,
        pos,
        tileId,
        { actorId: actor.id, actorSerial: actor.serial },
      ),
      fallingCollision,
    ),
    actor,
  );
}

function advanceLynxCreature(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  actor: LynxRuntimeActor,
  currentTime: number,
  chipPos = -1,
  chipZ = activeLynxLayerZ(state),
  pendingFallingCollisionActorSerials: number[] | undefined = undefined,
  advancedBlockPushChainActorSerials: Set<number> | undefined = undefined,
): void {
  const tickContext = createLynxTickContext(level, state, actors, chipPos, chipZ);
  withLynxLayer(state, actor.z ?? 1, () => {
    if (actor.hidden) {
      return;
    }

    if (actor.moving <= 0) {
      const floorBeforeMove = topTileIdOr(state.map.cells, actor.pos, MS_TILE.Empty);
      if (isLynxAir(floorBeforeMove)) {
        const targetZ = Math.max(1, (actor.z ?? 1) - 1);
        const lowerCells = tickContext.lowerCells(actor.z);
        const meltedSupport = queryLynxFireballMeltableSupportBelow(state, actors, lowerCells, actor.id, actor.pos, targetZ);
        if (meltedSupport) {
          applyLynxFireballIceBlockMelt(state, actors, meltedSupport, lowerCells ?? undefined);
          actor.moveKind = "planar";
          actor.ignoreIceFromAir = false;
        } else if (
          !hasVerticalSupport(
            resolveLynxRuntimeActorSupportBelow(tickContext, lowerCells, actor.id, null, actor.pos, targetZ, actor.z ?? 1),
          )
        ) {
          if (
            !startLynxActorAirMovement(
              state,
              actor,
              { cellsForZ: (z) => lynxCellsForZ(state.map, z) },
              (pos, z) => applyLynxExitedMobSourceFloorEffect(state, pos, z),
            )
          ) {
            return;
          }
        } else {
          actor.moveKind = "planar";
          actor.ignoreIceFromAir = false;
        }
      }

      if (actor.moving <= 0 && isLynxElevator(floorBeforeMove)) {
        if (
          startLynxActorElevatorMovement(
            tickContext,
            actor,
            { cellsForZ: (z) => lynxCellsForZ(state.map, z) },
            (pos, z) => applyLynxExitedMobSourceFloorEffect(state, pos, z),
          )
        ) {
          // Vertical move started; skip planar movement selection.
        } else {
          actor.moveKind = "planar";
        }
      }

      if (actor.moving <= 0) {
        const moveDir = actor.intentDir || actor.forcedDir || forcedLynxActorDirection(state, actor, floorBeforeMove, currentTime);
        actor.intentDir = 0;
        actor.forcedDir = 0;
        if (moveDir === 0) {
          return;
        }
        if (!movementDidSucceed(startLynxRuntimeActorMovement(state, level, actors, actor, moveDir, false))) {
          return;
        }
        if (actor.hidden || actor.moving <= 0) {
          return;
        }
      }
    }

    const floor = topTileIdOr(state.map.cells, actor.pos, MS_TILE.Empty);
    let speed = actor.id === MS_TILE.Blob ? 1 : 2;
    if (
      (actor.moveKind ?? "planar") === "air" ||
      (actor.moveKind ?? "planar") === "elevator" ||
      ((isLynxSlide(floor) || isLynxIce(floor)) && !lynxActorTreatsForcedFloorAsNormal(state, actor, floor))
    ) {
      speed *= 2;
    }
    const shouldSyncStartedBlockPushChain =
      isMsBlockActorId(actor.id) &&
      (actor.moveKind ?? "planar") === "planar" &&
      actor.moving === 8;
    actor.moving = Math.max(0, actor.moving - speed);
    actor.frame = Math.trunc(actor.moving / 2);
    if (shouldSyncStartedBlockPushChain && actor.moving > 0) {
      synchronizeLynxBlockPushChainMotion(state, actors, actor, actor.dir, advancedBlockPushChainActorSerials);
    }
    if (actor.moving === 0) {
      finishLynxRuntimeActorMovement(
        state,
        level,
        actors,
        actor,
        pendingFallingCollisionActorSerials === undefined
          ? undefined
          : {
              chipPos,
              chipZ,
              recordCollision: (collidedActor) => {
                pendingFallingCollisionActorSerials.push(collidedActor.serial);
              },
            },
      );
      if (isMsBlockActorId(actor.id) && isLynxHeldOpenTrapBlock(state, level, actors, actor)) {
        actor.deferPush = true;
        actor.deferPushArmed = false;
      }
    }
  });
}

function clearFinishedPushedBlocks(state: EngineState, actors: LynxRuntimeActor[]): void {
  for (const actor of actors) {
    if (!actor.pushed) {
      continue;
    }
    if (actor.hidden || actor.moving <= 0) {
      actor.pushed = false;
      state.soundEffects &= ~(1 << LYNX_SOUND.BlockMoving);
    }
  }
}

function clearDeferredLynxBlockPushes(actors: LynxRuntimeActor[]): void {
  for (const actor of actors) {
    if (!actor.deferPush) {
      continue;
    }
    if (actor.hidden) {
      actor.deferPush = false;
      actor.deferPushArmed = false;
      continue;
    }
    if (actor.moving > 0) {
      continue;
    }
    if (actor.deferPushArmed) {
      actor.deferPushArmed = false;
    } else {
      actor.deferPush = false;
      actor.deferPushArmed = false;
    }
  }
}

function findLynxBlockActor(actors: LynxRuntimeActor[], pos: number, z = 1): LynxRuntimeActor | null {
  return findVisibleActorAtPosition(actors, pos, (actor) => isMsBlockActorId(actor.id) && (actor.z ?? 1) === z) ?? null;
}

function findLynxVisibleActorAt(actors: LynxRuntimeActor[], pos: number, z = 1): LynxRuntimeActor | null {
  return findVisibleActorAtPosition(actors, pos, (actor) => (actor.z ?? 1) === z) ?? null;
}

function findVisibleLynxActorBySerial(actors: LynxRuntimeActor[], actorSerial: number): LynxRuntimeActor | null {
  return actors.find((actor) => actor.serial === actorSerial && !actor.hidden) ?? null;
}

function detectLynxChipCollision(
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipZ: number,
  teleportOccupants?: readonly LynxRuntimeActor[],
): {
  result: CollisionResult;
  actor: LynxRuntimeActor | null;
} {
  const actor = findVisibleActorAtPosition(
    actors,
    chipPos,
    (entry) => (entry.z ?? 1) === chipZ && !teleportOccupants?.includes(entry),
  );
  if (!actor) {
    return {
      result: noCollision(),
      actor: null,
    };
  }

  return {
    result: collided(),
    actor,
  };
}

function findPendingLynxFallingCollisionActor(
  actors: LynxRuntimeActor[],
  actorSerials: number[],
  chipPos: number,
  chipZ: number,
): LynxRuntimeActor | null {
  for (const actorSerial of actorSerials) {
    const actor = actors.find((entry) => entry.serial === actorSerial && !entry.hidden) ?? null;
    if (!actor) {
      continue;
    }
    if (actor.pos === chipPos && (actor.z ?? 1) === chipZ) {
      return actor;
    }
  }

  return null;
}

function shouldPreserveLynxCollidedActor(
  collisionOutcome: ReturnType<typeof lynxActorInteractionOutcome>,
  chipMoveKind: LynxMoveKind,
  collidedActor: LynxRuntimeActor | null,
): boolean {
  return (
    collisionOutcome.preserveTarget ||
    !collisionOutcome.removeTargetActor ||
    isLynxVerticalMoveKind(chipMoveKind) ||
    isLynxVerticalMoveKind(collidedActor?.moveKind)
  );
}

function findClaimedLynxBlockOnActiveLayer(state: EngineState, actors: LynxRuntimeActor[], pos: number): LynxRuntimeActor | null {
  const target = queryLynxOccupancyOnLayer(state, actors, pos);
  return target.claimed && target.kind === OCCUPANCY_TARGET_KIND.runtimeActor && target.runtimeActor && isMsBlockActorId(target.runtimeActor.id)
    ? target.runtimeActor
    : null;
}

function resolveLynxChipCollision(
  state: EngineState,
  actors: LynxRuntimeActor[],
  pendingFallingCollisionActorSerials: number[],
  pendingChipTargetCollisionActorSerial: number | null,
  pendingChipTargetPos: number | null,
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  chipMoveKind: LynxMoveKind,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
  teleportOccupants?: readonly LynxRuntimeActor[],
): {
  chipPos: number;
  endGameTicksElapsed: number | null;
  endGameResult: LynxEndGameResult | null;
  endGameAnimationTileId: number | null;
  endGameAnimationFrame: number | null;
} {
  if (endGameTicksElapsed !== null) {
    return {
      chipPos,
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
    };
  }

  const pendingFallingActor = findPendingLynxFallingCollisionActor(
    actors,
    pendingFallingCollisionActorSerials,
    chipPos,
    activeLynxLayerZ(state),
  );
  let collision = pendingFallingActor
    ? { result: collided(), actor: pendingFallingActor }
    : detectLynxChipCollision(actors, chipPos, activeLynxLayerZ(state), teleportOccupants);
  if (
    !collisionOccurred(collision.result) &&
    pendingChipTargetCollisionActorSerial !== null &&
    pendingChipTargetPos === chipPos
  ) {
    const pendingChipTargetActor = findVisibleLynxActorBySerial(actors, pendingChipTargetCollisionActorSerial);
    if (pendingChipTargetActor) {
      collision = { result: collided(), actor: pendingChipTargetActor };
    }
  }
  if (!collisionOccurred(collision.result)) {
    return {
      chipPos,
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
    };
  }

  const collisionOutcome = lynxActorInteractionOutcome(MS_TILE.Chip, {
    ...lynxInteractionTargetFromOccupancy(
      {
        kind: OCCUPANCY_TARGET_KIND.runtimeActor,
        pos: chipPos,
        z: activeLynxLayerZ(state),
        tileId: collision.actor?.id ?? MS_TILE.Empty,
        claimed: false,
        runtimeActor: collision.actor ?? undefined,
      },
      chipDir,
    ),
  });
  if (!collisionOutcome.chipFails) {
    return {
      chipPos,
      endGameTicksElapsed,
      endGameResult,
      endGameAnimationTileId,
      endGameAnimationFrame,
    };
  }

  return failLynxChip(
    state,
    actors,
    chipPos,
    chipDir,
    chipMoving,
    endGameTicksElapsed,
    endGameResult,
    endGameAnimationTileId,
    endGameAnimationFrame,
    "collided",
    collision.actor,
    shouldPreserveLynxCollidedActor(collisionOutcome, chipMoveKind, collision.actor),
  );
}

function allocateLynxActorSlot(actors: LynxRuntimeActor[], actor: LynxRuntimeActor): LynxRuntimeActor {
  return storeActorInReusableHiddenSlot(actors, actor, (entry) => !entry.animationReserved);
}

function createLynxClonerSnapshot(sourceActor: LynxRuntimeActor, z: number): LynxRuntimeActor {
  return {
    ...sourceActor,
    z,
    intentDir: 0,
    forcedDir: 0,
    teleported: false,
    moving: 0,
    frame: 0,
    moveKind: "planar",
    ignoreIceFromAir: false,
    hidden: true,
    pushed: false,
    deferPush: false,
    deferPushArmed: false,
    animationReserved: false,
  };
}

function createLynxTrapClonerContext(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
): LynxTrapClonerContext<LynxRuntimeActor> {
  return {
    state,
    level,
    actors,
    activeLayerZ: () => activeLynxLayerZ(state),
    withLayer: (z, run) => withLynxLayer(state, z, run),
    findVisibleActorAt: (pos, z) => findLynxVisibleActorAt(actors, pos, z),
    buildCloneSnapshot: (sourceActor, z) =>
      createLynxClonerSnapshot(
        {
          ...sourceActor,
          serial: allocateLynxActorSerial(state),
        },
        z,
      ),
    allocateCloneSlot: (snapshot) => allocateLynxActorSlot(actors, snapshot),
    cloneFamilyRuntimeForCloner: (sourceActorSerial, cloneActorSerial) => {
      cloneLynxPortableBackedActorForCloner(state, sourceActorSerial, cloneActorSerial);
    },
    recordActorSpawned: (actor, parentActor, clonerPos, _buttonPos, z) => {
      recordLynxNativeCausalEvent(state, {
        kind: "actor-spawned",
        actorId: actor.id,
        actorSerial: actor.serial,
        tileId: MS_TILE.CloneMachine,
        sourceTileId: MS_TILE.CloneMachine,
        sourcePosition: { pos: clonerPos, z },
        sourceStratum: "terrain",
        parentActorSerial: parentActor.serial,
        spawnOrdinal: null,
        cause: "cc1:cloner",
        before: null,
        after: { pos: actor.pos, z: actor.z ?? z },
        phase: "actor-lifecycle",
      });
    },
    startCreatureMovement: (actor, dir, releasing) => startLynxRuntimeActorMovement(state, level, actors, actor, dir, releasing),
    advanceCreature: (actor, currentTime) => advanceLynxCreature(state, level, actors, actor, currentTime),
    currentTime: state.timer.currentTime,
  };
}

function findLynxTrapTarget(level: LynxLevel, buttonPos: number, z = 1): number | null {
  return findLynxTrapTargetInLevel(level, buttonPos, z);
}

function queueLynxTankReversals(state: EngineState, actors: LynxRuntimeActor[]): void {
  for (const actor of actors) {
    if (actor.hidden || lynxTankPolicy(actor.id)?.buttonFamily !== "blue") {
      continue;
    }
    withLynxLayer(state, actor.z ?? 1, () => {
      const floor = topTileIdOr(state.map.cells, actor.pos, MS_TILE.Empty);
      if (isLynxClonerSpecialFloor(floor) || isLynxIce(floor)) {
        return;
      }
      actor.reversePending = !actor.reversePending;
    });
  }
}

function applyPendingLynxTankReversals(actors: LynxRuntimeActor[]): void {
  for (const actor of actors) {
    if (actor.hidden || !actor.reversePending) {
      continue;
    }
    actor.reversePending = false;
    if (actor.moving <= 0) {
      actor.dir = backDirection(actor.dir);
    }
  }
}

function applyPendingLynxTankQuarterTurns(actors: LynxRuntimeActor[]): void {
  const clockwise: number[] = [MS_DIRECTION.north, MS_DIRECTION.east, MS_DIRECTION.south, MS_DIRECTION.west];
  for (const actor of actors) {
    // Facing also defines the in-flight render origin and arrival direction.
    if (actor.hidden || actor.moving > 0 || !actor.quarterTurnsPending) continue;
    const facingIndex = clockwise.indexOf(actor.dir);
    if (facingIndex >= 0) {
      actor.dir = clockwise[(facingIndex + actor.quarterTurnsPending) % 4]!;
    }
    delete actor.quarterTurnsPending;
  }
}

function runLynxInitialHousekeeping(state: EngineState, actors: LynxRuntimeActor[]): void {
  clearFinishedPushedBlocks(state, actors);
  applyPendingLynxTankReversals(actors);
  applyPendingLynxTankQuarterTurns(actors);
  clearLynxTileOverlays(state);

  const runtime = lynxRuntimeState(state);
  runtime.chipRuntime.trapReleaseCantMoveThisTick = false;
  if (runtime.toggleWallsPending) {
    toggleLynxWalls(state);
    runtime.toggleWallsPending = false;
  }
}

function tryPushLynxBlock(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  pos: number,
  dir: number,
): boolean {
  const normalizedDir = normalizeDirection(dir);
  if (normalizedDir === 0) {
    return false;
  }

  const block = findLynxBlockActor(actors, pos, activeLynxLayerZ(state));
  if (!block || block.moving > 0 || (block.deferPush && !lynxChipRuntime(state).chipTeleported)) {
    return false;
  }

  const wasHidden = block.hidden;
  const wasDormant = block.dormant;
  // In legacy Lynx the button holder already attempted the release on its turn.
  // Chip can turn a trapped block, but can't retry that release after a later actor moves.
  const heldOpenTrapRelease = block.id !== MS_TILE.Block && isLynxHeldOpenTrapBlock(state, level, actors, block);
  block.hidden = false;
  block.dormant = false;
  if (
    !movementDidSucceed(
      startLynxRuntimeActorMovement(state, level, actors, block, normalizedDir, heldOpenTrapRelease),
    )
  ) {
    block.dir = normalizedDir;
    block.hidden = wasHidden;
    block.dormant = wasDormant;
    return false;
  }

  block.pushed = !heldOpenTrapRelease;
  advanceLynxCreature(state, level, actors, block, state.timer.currentTime + 1);
  if (block.pushed) {
    state.soundEffects |= 1 << LYNX_SOUND.BlockMoving;
  }
  return true;
}

function synchronizeLynxBlockPushChainMotion(
  state: EngineState,
  actors: LynxRuntimeActor[],
  block: LynxRuntimeActor,
  dir: number,
  advancedBlockPushChainActorSerials: Set<number> | undefined = undefined,
): void {
  const normalizedDir = normalizeDirection(dir);
  if (normalizedDir === 0 || block.hidden || block.moving <= 0) {
    return;
  }

  const z = block.z ?? activeLynxLayerZ(state);
  let currentPos = block.pos;
  while (true) {
    const nextStep = advanceToCell(state.map.cells, currentPos, normalizedDir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
    if (!nextStep) {
      return;
    }

    const nextBlock = findLynxBlockActor(actors, nextStep.pos, z);
    if (!nextBlock || nextBlock.hidden || nextBlock.dir !== normalizedDir || nextBlock.moving !== 8) {
      return;
    }

    nextBlock.moving = block.moving;
    nextBlock.frame = block.frame;
    advancedBlockPushChainActorSerials?.add(nextBlock.serial);
    currentPos = nextBlock.pos;
  }
}

function skipsDormantLynxActorAdvance(state: EngineState, actor: LynxRuntimeActor, currentTime: number): boolean {
  if (!actor.dormant || actor.moving > 0 || actor.intentDir !== 0 || actor.forcedDir !== 0 || actor.teleported) {
    return false;
  }

  return withLynxLayer(state, actor.z ?? 1, () => {
    const floor = topTileIdOr(state.map.cells, actor.pos, MS_TILE.Empty);
    return (
      (currentTime === 0 && !isLynxAir(floor) && !isLynxElevator(floor)) ||
      (!isLynxSlide(floor) && !isLynxIce(floor) && !isLynxAir(floor) && !isLynxElevator(floor))
    );
  });
}

function activateLynxCloner(state: EngineState, level: LynxLevel, actors: LynxRuntimeActor[], buttonPos: number): boolean {
  return activateLynxClonerWithContext(createLynxTrapClonerContext(state, level, actors), buttonPos);
}

function springLynxTrap(state: EngineState, level: LynxLevel, actors: LynxRuntimeActor[], buttonPos: number): boolean {
  return springLynxTrapWithContext(createLynxTrapClonerContext(state, level, actors), buttonPos);
}

function advanceLynxChipTrapRelease(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipPos: number,
  chipDir: number,
  chipMoving: number,
  endGameTicksElapsed: number | null,
  endGameResult: LynxEndGameResult | null,
  endGameAnimationTileId: number | null,
  endGameAnimationFrame: number | null,
): {
  chipPos: number;
  chipDir: number;
  chipMoving: number;
  endGameTicksElapsed: number | null;
  endGameResult: LynxEndGameResult | null;
  endGameAnimationTileId: number | null;
  endGameAnimationFrame: number | null;
} {
  // Native Lynx starts a held trap release in Chip's current direction.
  // Clear the previous slide override on that attempt, even if the exit is blocked.
  if (chipMoving <= 0 && chipDir !== MS_DIRECTION.none) {
    updateLynxChipStartMovementState(state, topTileIdOr(state.map.cells, chipPos, MS_TILE.Empty), chipDir);
  }
  return advanceLynxChipTrapReleaseWithContext(
    createLynxTrapReleaseContext(state, level, actors),
    chipPos,
    chipDir,
    chipMoving,
    endGameTicksElapsed,
    endGameResult,
    endGameAnimationTileId,
    endGameAnimationFrame,
  );
}

function springLynxHeldBrownButton(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  buttonPos: number,
  chipState: LynxChipTurnState,
  replayInputCode = 0,
): LynxHeldButtonResolution {
  let nextChipPos = chipState.chipPos;
  let nextChipDir = chipState.chipDir;
  let nextChipMoving = chipState.chipMoving;
  let nextEndGameTicksElapsed = chipState.endGameTicksElapsed;
  let nextEndGameResult = chipState.endGameResult;
  let nextEndGameAnimationTileId = chipState.endGameAnimationTileId;
  let nextEndGameAnimationFrame = chipState.endGameAnimationFrame;
  let consumedReplayInput = false;
  let deferredChipInputCode = 0;
  let chipArrivedOnTrapThisTick = false;

  const trapPos = findLynxTrapTarget(level, buttonPos, activeLynxLayerZ(state));
  springLynxTrap(state, level, actors, buttonPos);
  if (
    nextEndGameTicksElapsed === null &&
    trapPos === nextChipPos &&
    isLynxTrapSpecialFloor(topTileIdOr(state.map.cells, nextChipPos, MS_TILE.Empty))
  ) {
    if (isDirectionalInput(replayInputCode) && nextChipMoving <= 0) {
      deferredChipInputCode = resolveLynxChipInputForCurrentState(
        state,
        level,
        actors,
        nextChipPos,
        nextChipDir,
        replayInputCode,
      );
      consumedReplayInput = true;
    }
    const releaseStartPos = nextChipPos;
    const releaseStartMoving = nextChipMoving;
    const released = advanceLynxChipTrapRelease(
      state,
      level,
      actors,
      nextChipPos,
      nextChipDir,
      nextChipMoving,
      nextEndGameTicksElapsed,
      nextEndGameResult,
      nextEndGameAnimationTileId,
      nextEndGameAnimationFrame,
    );
    nextChipPos = released.chipPos;
    nextChipDir = released.chipDir;
    nextChipMoving = released.chipMoving;
    nextEndGameTicksElapsed = released.endGameTicksElapsed;
    nextEndGameResult = released.endGameResult;
    nextEndGameAnimationTileId = released.endGameAnimationTileId;
    nextEndGameAnimationFrame = released.endGameAnimationFrame;
    chipArrivedOnTrapThisTick =
      releaseStartMoving > 0 &&
      nextChipPos === releaseStartPos &&
      nextChipMoving === 0 &&
      isLynxTrapSpecialFloor(topTileIdOr(state.map.cells, nextChipPos, MS_TILE.Empty));
    const releaseStarted = nextChipPos !== releaseStartPos || (releaseStartMoving <= 0 && nextChipMoving > 0);
    if (releaseStarted) {
      deferredChipInputCode = 0;
    }
  }

  return {
    chipPos: nextChipPos,
    chipDir: nextChipDir,
    chipMoving: nextChipMoving,
    endGameTicksElapsed: nextEndGameTicksElapsed,
    endGameResult: nextEndGameResult,
    endGameAnimationTileId: nextEndGameAnimationTileId,
    endGameAnimationFrame: nextEndGameAnimationFrame,
    consumedReplayInput,
    deferredChipInputCode,
    chipArrivedOnTrapThisTick,
  };
}

function springLynxSandbagHeldBrownButtons(
  state: EngineState,
  level: LynxLevel,
  actors: LynxRuntimeActor[],
  chipState: LynxChipTurnState,
  replayInputCode = 0,
): LynxHeldButtonResolution {
  let nextChipPos = chipState.chipPos;
  let nextChipDir = chipState.chipDir;
  let nextChipMoving = chipState.chipMoving;
  let nextEndGameTicksElapsed = chipState.endGameTicksElapsed;
  let nextEndGameResult = chipState.endGameResult;
  let nextEndGameAnimationTileId = chipState.endGameAnimationTileId;
  let nextEndGameAnimationFrame = chipState.endGameAnimationFrame;
  let consumedReplayInput = false;
  let deferredChipInputCode = 0;
  let chipArrivedOnTrapThisTick = false;

  for (const layer of lynxRuntimeLayers(state.map)) {
    withLynxLayer(state, layer.z, () => {
      for (const cell of state.map.cells) {
        if (cell.top.id !== MS_TILE.Sandbag || cell.bottom.id !== MS_TILE.Button_Brown) {
          continue;
        }

        const heldButton = springLynxHeldBrownButton(
          state,
          level,
          actors,
          cell.position.pos,
          {
            chipPos: nextChipPos,
            chipDir: nextChipDir,
            chipMoving: nextChipMoving,
            endGameTicksElapsed: nextEndGameTicksElapsed,
            endGameResult: nextEndGameResult,
            endGameAnimationTileId: nextEndGameAnimationTileId,
            endGameAnimationFrame: nextEndGameAnimationFrame,
          },
          replayInputCode,
        );
        nextChipPos = heldButton.chipPos;
        nextChipDir = heldButton.chipDir;
        nextChipMoving = heldButton.chipMoving;
        nextEndGameTicksElapsed = heldButton.endGameTicksElapsed;
        nextEndGameResult = heldButton.endGameResult;
        nextEndGameAnimationTileId = heldButton.endGameAnimationTileId;
        nextEndGameAnimationFrame = heldButton.endGameAnimationFrame;
        chipArrivedOnTrapThisTick ||= heldButton.chipArrivedOnTrapThisTick;
        if (heldButton.consumedReplayInput) {
          consumedReplayInput = true;
          if (heldButton.deferredChipInputCode !== 0) {
            deferredChipInputCode = heldButton.deferredChipInputCode;
          }
        }
      }
    });
  }

  return {
    chipPos: nextChipPos,
    chipDir: nextChipDir,
    chipMoving: nextChipMoving,
    endGameTicksElapsed: nextEndGameTicksElapsed,
    endGameResult: nextEndGameResult,
    endGameAnimationTileId: nextEndGameAnimationTileId,
    endGameAnimationFrame: nextEndGameAnimationFrame,
    consumedReplayInput,
    deferredChipInputCode,
    chipArrivedOnTrapThisTick,
  };
}

function initializeLynxEngineStateFromStartup(
  request: GameRequest,
  level: LynxLevel,
  replay:
    | (Pick<ReplaySolutionPayload, "randomSeed" | "stepping" | "randomSlideDirection"> & {
        moveCount?: number;
        bestTimeTicks?: number;
      })
    | null = null,
  startup: LynxStartupAnalysis,
): EngineState {
  const layers = levelLayers(level).map((layer) => ({
    z: layer.z,
    cells: stripCreaturesForInitialHash(cloneBoardCells(layer.cells)),
  }));
  const cells = lynxCellsForZ(
    {
      hash: "",
      creaturesHash: "",
      creatureCount: 0,
      cells: layers[0]?.cells ?? stripCreaturesForInitialHash(cloneBoardCells(level.cells)),
      layers,
    },
    startup.chipSeed.z,
  );
  const chipPos = startup.chipSeed.pos;
  const initialStatusFlags =
    (level.statusFlags & ~MS_STATUS_FLAG.ShowHint) |
    (lynxTileHasTag(topTileIdOr(cells, chipPos, MS_TILE.Empty), "hint") ? MS_STATUS_FLAG.ShowHint : 0);
  const randomSeed = normalizeRandomSeed(replay?.randomSeed ?? request.randomSeed);

  const state: EngineState = {
    request: { ...request },
    status: "playing",
    timer: createInitialEngineTimer(level.timeLimitTicks),
    inventory: {
      keys: [0, 0, 0, 0],
      boots: [0, 0, 0, 0],
      tools: [0],
      chipsNeeded: level.chipsNeeded,
    },
    replay: {
      cursor: replay ? 0 : -1,
      stepping: replay?.stepping ?? 0,
      moveCount: replay?.moveCount ?? 0,
      bestTimeTicks: replay?.bestTimeTicks ?? Number.POSITIVE_INFINITY,
      initialRandomSlideDirection: directionName(replay?.randomSlideDirection ?? 1),
      randomState: {
        main: {
          initial: String(randomSeed),
          value: String(randomSeed),
          shared: false,
        },
        lynx: {
          prng1: 0,
          prng2: 0,
        },
      },
    },
    chip: {
      id: -1,
      layer: -1,
      dir: "none",
      position: roundedBoardPosition((chipPos % MS_GRID_WIDTH) * 8, Math.floor(chipPos / MS_GRID_HEIGHT) * 8, MS_GRID_WIDTH, MS_GRID_HEIGHT, 8),
      state: 0,
      source: "view",
    },
    actors: [],
    map: {
      hash: mapHash(cells),
      creaturesHash: "14650fb0739d0383",
      creatureCount: 0,
      cells,
      layers,
    },
    view: {
      x: (chipPos % MS_GRID_WIDTH) * 8,
      y: Math.floor(chipPos / MS_GRID_HEIGHT) * 8,
    },
    soundEffects: 0,
    statusFlags: initialStatusFlags,
    lastMove: { code: 0, name: "none" },
  };

  const runtime = lynxRuntimeState(state);
  runtime.portableTools.portableItems = collectLynxPortableItemsFromLayers(
    lynxRuntimeLayers(state.map),
    startup.petCarrierOccupantsByPosition,
  );
  runtime.portableTools.nextPortableItemSerial = runtime.portableTools.portableItems.length + 1;
  projectLynxPortableToolState(runtime.portableTools, state.inventory);
  setLynxRuntimeChipState(state, chipPos, startup.chipSeed.z);
  return state;
}

export function initializeLynxEngineState(
  request: GameRequest,
  level: LynxLevel,
  replay:
    | (Pick<ReplaySolutionPayload, "randomSeed" | "stepping" | "randomSlideDirection"> & {
        moveCount?: number;
        bestTimeTicks?: number;
      })
    | null = null,
): EngineState {
  return initializeLynxEngineStateFromStartup(request, level, replay, analyzeLynxStartupLevel(level));
}

function createLynxInteractiveToken(
  request: GameRequest,
  level: LynxLevel,
  replay:
    | (Pick<ReplaySolutionPayload, "moves" | "modifierMasks" | "randomSeed" | "randomSlideDirection" | "stepping" | "flags"> & {
        moveCount?: number;
        bestTimeTicks?: number;
      })
    | null = null,
): LynxInteractiveSessionState {
  if ((level.statusFlags & MS_STATUS_FLAG.Invalid) !== 0) {
    throw new Error("Lynx cannot play this level. It requires one player and only actors can cover terrain.");
  }
  const startup = analyzeLynxStartupLevel(level);
  const state = initializeLynxEngineStateFromStartup(request, level, replay, startup);
  const runtime = lynxRuntimeState(state);
  runtime.nextActorSerial = startup.nextActorSerial;
  const actors = startup.actorSeeds.map((seed) => createLynxActorFromSeed(seed));
  for (const actor of actors) {
    seedLynxStatefulActorRuntime(
      runtime.statefulActors as unknown as StatefulActorRuntimeStore<LynxStatefulActorRuntimeEntry>,
      actor.serial,
      actor.id,
    );
  }
  activateMappedLynxBowlingBallsOnForceFloors({
    state,
    actors,
    runtime,
    cellsForZ: (z) => lynxCellsForZ(state.map, z),
    slideDirection: (floor) => getLynxSlideDirection(state, floor, true),
    allocateActorSlot: (actor) => allocateLynxActorSlot(actors, actor),
  });
  seedLynxPortableBackedBowlingBallActors({
    actors,
    runtime,
    runtimeEntry: (actorSerial) => lynxRuntimeActorEntry(state, actorSerial),
  });
  const session: LynxInteractiveSessionState = {
    level,
    state,
    lastInput: createRuntimeCommand(0, -1),
    recordedMoves: replay
      ? replay.moves.map((move, index) => ({
          ...move,
          modifierMask: replay.modifierMasks?.[index] ?? 0,
        }))
      : [],
    replayPlan: replay ? createReplayPlan(replay) : null,
    chipPos: startup.chipSeed.pos,
    chipZ: startup.chipSeed.z,
    chipDir: startup.chipSeed.dir,
    chipMoving: 0,
    chipMoveKind: "planar",
    currentInputCode: 0,
    queuedReplayInputCode: 0,
    queuedChipInputCode: 0,
    chipPushing: false,
    actors,
    endGameTicksElapsed: null,
    endGameResult: null,
    endGameAnimationTileId: null,
    endGameAnimationFrame: null,
  };
  planLynxSmartTeethRoutes({ ...session, chipZ: startup.chipSeed.z, nextTick: 0 }, true);
  return session;
}

function recordLynxReplayMove(
  recordedMoves: ReplayRecordedMove[],
  currentTime: number,
  replayCursor: number,
  moveCode: number,
): ReplayRecordedMove[] {
  return recordManualMove(recordedMoves, currentTime, replayCursor, moveCode);
}

function createLynxAdvanceTickRuntime(
  session: LynxInteractiveSessionState,
  scheduledInputCode: number | null,
  debugRecorder: TurnDebugPhaseRecorder<GameDebugPhaseSnapshot> | null,
): LynxAdvanceTickRuntime {
  const replayMode = session.replayPlan !== null;
  const carryCurrentInputAcrossTicks = replayMode;
  const state = session.state;
  const level = session.level;
  setLynxActiveLayer(state, session.chipZ ?? 1);
  let replayPlan = session.replayPlan;
  let runtimeInput =
    scheduledInputCode === null
      ? createRuntimeCommand(0, state.timer.currentTime + 1)
      : createRuntimeCommand(scheduledInputCode, state.timer.currentTime + 1);
  if (replayPlan) {
    const replayTick = plannedReplayInput(replayPlan, state.timer.currentTime + 1);
    replayPlan = replayTick.plan;
    runtimeInput = replayTick.input;
    scheduledInputCode = runtimeInput.inputCode === 0 ? null : runtimeInput.inputCode;
  }

  const runtime: LynxAdvanceTickRuntime = {
    session,
    debugRecorder,
    replayMode,
    carryCurrentInputAcrossTicks,
    state,
    level,
    replayPlan,
    runtimeInput,
    scheduledInputCode,
    chipPos: session.chipPos,
    chipZ: session.chipZ ?? 1,
    chipDir: session.chipDir,
    chipMoving: session.chipMoving,
    chipMoveKind: session.chipMoveKind ?? "planar",
    currentInputCode: carryCurrentInputAcrossTicks ? session.currentInputCode : 0,
    queuedReplayInputCode: session.queuedReplayInputCode,
    queuedChipInputCode: session.queuedChipInputCode,
    chipPushing: false,
    actors: session.actors,
    endGameTicksElapsed: session.endGameTicksElapsed,
    endGameResult: session.endGameResult,
    endGameAnimationTileId: session.endGameAnimationTileId,
    endGameAnimationFrame: session.endGameAnimationFrame,
    chipArrivedOnHeldTrapThisTick: false,
    justSpawnedActorSerials: new Set(),
    pendingFallingCollisionActorSerials: [],
    pendingChipTargetPos: null,
    pendingChipTargetCollisionActorSerial: null,
    latchedChipMoveSelection: null,
    recordedReplayInputCode: 0,
    nextTick: state.timer.currentTime + 1,
  };

  reconcileLynxPortableToolProjection(lynxPortableToolRuntime(state), state.inventory);
  setLynxRuntimeChipState(state, runtime.chipPos, runtime.chipZ);
  return runtime;
}

function currentLynxTickContext(runtime: LynxAdvanceTickRuntime): LynxTickContext {
  return createLynxTickContext(runtime.level, runtime.state, runtime.actors, runtime.chipPos, runtime.chipZ);
}

function recordLynxTickPhase(
  runtime: LynxAdvanceTickRuntime,
  phase: TurnDebugPhaseName,
  phaseInputCode: number,
): void {
  if (!runtime.debugRecorder) {
    return;
  }
  recordTurnDebugPhase(runtime.debugRecorder, phase, (recordedPhase) =>
    projectLynxDebugPhaseSnapshot(
      runtime.state,
      runtime.actors,
      runtime.chipPos,
      runtime.chipDir,
      runtime.chipMoving,
      phaseInputCode,
      runtime.nextTick,
      recordedPhase,
    ),
  );
}

function currentLynxHeldButtonChipState(runtime: LynxAdvanceTickRuntime): LynxChipTurnState {
  return {
    chipPos: runtime.chipPos,
    chipDir: runtime.chipDir,
    chipMoving: runtime.chipMoving,
    endGameTicksElapsed: runtime.endGameTicksElapsed,
    endGameResult: runtime.endGameResult,
    endGameAnimationTileId: runtime.endGameAnimationTileId,
    endGameAnimationFrame: runtime.endGameAnimationFrame,
  };
}

function applyLynxHeldButtonResolutionToRuntime(
  runtime: LynxAdvanceTickRuntime,
  resolution: LynxHeldButtonResolution,
): void {
  runtime.chipPos = resolution.chipPos;
  runtime.chipDir = resolution.chipDir;
  runtime.chipMoving = resolution.chipMoving;
  runtime.endGameTicksElapsed = resolution.endGameTicksElapsed;
  runtime.endGameResult = resolution.endGameResult;
  runtime.endGameAnimationTileId = resolution.endGameAnimationTileId;
  runtime.endGameAnimationFrame = resolution.endGameAnimationFrame;
  runtime.chipArrivedOnHeldTrapThisTick ||= resolution.chipArrivedOnTrapThisTick;

  const replayUpdate = applyLynxHeldButtonReplayConsumption(
    {
      replayMode: runtime.replayMode,
      currentInputCode: runtime.currentInputCode,
      queuedReplayInputCode: runtime.queuedReplayInputCode,
      queuedChipInputCode: runtime.queuedChipInputCode,
      recordedReplayInputCode: runtime.recordedReplayInputCode,
    },
    resolution,
  );
  runtime.currentInputCode = replayUpdate.currentInputCode;
  runtime.queuedReplayInputCode = replayUpdate.queuedReplayInputCode;
  runtime.queuedChipInputCode = replayUpdate.queuedChipInputCode;
  runtime.recordedReplayInputCode = replayUpdate.recordedReplayInputCode;

  if (replayUpdate.consumedLastMoveCode !== null) {
    runtime.state.lastMove = {
      code: replayUpdate.consumedLastMoveCode,
      name: runtimeCommandName(replayUpdate.consumedLastMoveCode),
    };
  }
}

function buildLynxChipMoveSelection(runtime: LynxAdvanceTickRuntime): LynxChipMoveSelection {
  const floorBeforeMove = topTileIdOr(runtime.state.map.cells, runtime.chipPos, MS_TILE.Empty);
  let queuedPushVisual = false;
  return {
    ...selectLynxChipMoveForTick({
      chipPos: runtime.chipPos,
      chipZ: runtime.chipZ,
      chipDir: runtime.chipDir,
      chipMoving: runtime.chipMoving,
      endGameTicksElapsed: runtime.endGameTicksElapsed,
      floorBeforeMove,
      currentInputCode: runtime.currentInputCode,
      queuedReplayInputCode: runtime.queuedReplayInputCode,
      queuedChipInputCode: runtime.queuedChipInputCode,
      forcedMove:
        runtime.chipMoving === 0 && runtime.endGameTicksElapsed === null
          ? getLynxChipForcedMove(currentLynxTickContext(runtime), floorBeforeMove, runtime.chipDir)
          : { dir: 0, discardInput: false },
      resolveInputDirection: (inputCode) =>
        resolveLynxChipInputForCurrentState(
          runtime.state,
          runtime.level,
          runtime.actors,
          runtime.chipPos,
          runtime.chipDir,
          inputCode,
          () => {
            queuedPushVisual = true;
          },
        ),
    }),
    queuedPushVisual,
  };
}

function shouldSuppressLynxChipMoveSelectionForRuntime(runtime: LynxAdvanceTickRuntime): boolean {
  return shouldSuppressLynxChipMoveSelectionForHeldTrapArrival(
    runtime.chipMoving,
    runtime.chipArrivedOnHeldTrapThisTick,
    isLynxTrapSpecialFloor(topTileIdOr(runtime.state.map.cells, runtime.chipPos, MS_TILE.Empty)),
  );
}

function resolveLynxChipMoveSelectionForRuntime(runtime: LynxAdvanceTickRuntime): LynxChipMoveSelection {
  const selection =
    runtime.latchedChipMoveSelection &&
    runtime.chipPos === runtime.latchedChipMoveSelection.chipPos &&
    runtime.chipZ === runtime.latchedChipMoveSelection.chipZ &&
    runtime.chipDir === runtime.latchedChipMoveSelection.chipDir &&
    runtime.chipMoving === runtime.latchedChipMoveSelection.chipMoving &&
    runtime.endGameTicksElapsed === runtime.latchedChipMoveSelection.endGameTicksElapsed
      ? runtime.latchedChipMoveSelection
      : buildLynxChipMoveSelection(runtime);
  return shouldSuppressLynxChipMoveSelectionForRuntime(runtime)
    ? suppressLynxChipMoveSelectionForHeldTrapArrival(selection)
    : selection;
}

function finishLynxInteractiveTick(runtime: LynxAdvanceTickRuntime): LynxInteractiveSessionState {
  setLynxActiveLayer(runtime.state, runtime.chipZ);
  setLynxRuntimeChipState(runtime.state, runtime.chipPos, runtime.chipZ);
  if (lynxRuntimeState(runtime.state).smartTeethRoutesDirty ||
    runtime.actors.some((actor) => !actor.hidden && !actor.dormant && actor.plannedPath === undefined &&
      lynxActorPlanningPolicy(actor.id)?.strategy === "coordinated-safe-chase")) {
    planLynxSmartTeethRoutes(runtime, true);
    delete lynxRuntimeState(runtime.state).smartTeethRoutesDirty;
  }
  for (const actor of runtime.actors) {
    const path = actor.plannedPath;
    if (actor.hidden || path === undefined || path[0]?.pos === actor.pos) continue;
    const currentIndex = path.findIndex((node) => node.pos === actor.pos);
    if (currentIndex >= 0) {
      actor.plannedPath = Object.freeze(path.slice(currentIndex));
    } else if (actor.moving > 0 &&
      lynxTileForcedFloorKind(lynxCellsForZ(runtime.state.map, actor.z ?? 1)[actor.pos]?.top.id ?? MS_TILE.Empty) === "teleport") {
      // The search edge lands at the remote portal; the in-flight actor is still
      // on the entrance until native teleport resolution finishes the step.
      actor.plannedPath = Object.freeze([Object.freeze({ pos: actor.pos, dir: actor.dir }), ...path.slice(1)]);
    } else {
      actor.plannedPath = Object.freeze([Object.freeze({ pos: actor.pos, dir: actor.dir })]);
      actor.plannedDirect = false;
    }
  }

  return {
    level: runtime.level,
    state: runtime.state,
    lastInput: runtime.runtimeInput,
    recordedMoves: recordLynxReplayMove(
      runtime.session.recordedMoves,
      runtime.state.timer.currentTime,
      runtime.state.replay.cursor,
      runtime.recordedReplayInputCode,
    ),
    replayPlan: runtime.replayPlan,
    chipPos: runtime.chipPos,
    chipZ: runtime.chipZ,
    chipDir: runtime.chipDir,
    chipMoving: runtime.chipMoving,
    chipMoveKind: runtime.chipMoveKind,
    currentInputCode: runtime.carryCurrentInputAcrossTicks ? runtime.currentInputCode : 0,
    queuedReplayInputCode: runtime.queuedReplayInputCode,
    queuedChipInputCode: runtime.queuedChipInputCode,
    chipPushing: runtime.chipPushing,
    actors: runtime.actors,
    endGameTicksElapsed: runtime.endGameTicksElapsed,
    endGameResult: runtime.endGameResult,
    endGameAnimationTileId: runtime.endGameAnimationTileId,
    endGameAnimationFrame: runtime.endGameAnimationFrame,
  };
}

function runLynxInitialHousekeepingPhase(runtime: LynxAdvanceTickRuntime): void {
  if (runtime.scheduledInputCode !== null) {
    runtime.currentInputCode = runtime.scheduledInputCode;
  }
  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postInputLatch, runtime.currentInputCode);
  runtime.state.soundEffects &= ~LYNX_ONE_SHOT_MASK;
  runLynxInitialHousekeeping(runtime.state, runtime.actors);
  if (
    runtime.endGameTicksElapsed === null &&
    runtime.state.timer.timeLimit > 0 &&
    runtime.nextTick >= runtime.state.timer.timeLimit
  ) {
    const timedOut = failLynxChip(
      runtime.state,
      runtime.actors,
      runtime.chipPos,
      runtime.chipDir,
      runtime.chipMoving,
      runtime.endGameTicksElapsed,
      runtime.endGameResult,
      runtime.endGameAnimationTileId,
      runtime.endGameAnimationFrame,
      "outoftime",
    );
    runtime.chipPos = timedOut.chipPos;
    runtime.endGameTicksElapsed = timedOut.endGameTicksElapsed;
    runtime.endGameResult = timedOut.endGameResult;
    runtime.endGameAnimationTileId = timedOut.endGameAnimationTileId;
    runtime.endGameAnimationFrame = timedOut.endGameAnimationFrame;
  }
  // Legacy housekeeping starts a timeout explosion before advancing animations.
  if (runtime.endGameAnimationFrame === 0) {
    removeTopTileFlags(lynxCellsForZ(runtime.state.map, runtime.chipZ), runtime.chipPos, LYNX_CELL_FLAG.Animated);
  }
  runtime.endGameAnimationFrame = advanceLynxEndGameAnimationFrame(
    runtime.endGameResult,
    runtime.endGameAnimationFrame,
  );
  advanceLynxAnimations(runtime.state, runtime.actors);
  if (runtime.replayMode && runtime.scheduledInputCode !== null) {
    runtime.state.replay.cursor += 1;
  }
  if (runtime.endGameTicksElapsed === null) {
    tickLynxPetCarrierCooldowns(lynxPortableToolRuntime(runtime.state));
  }
  const { modifierMask } = decodeRuntimeInputCode(runtime.runtimeInput.inputCode);
  if (
    runtime.endGameTicksElapsed === null &&
    (modifierMask & GAME_INPUT_MODIFIER_MASKS.action1) !== 0 &&
    applyLynxPortableToolAction({
      store: lynxPortableToolRuntime(runtime.state),
      inventory: runtime.state.inventory,
      chipPos: runtime.chipPos,
      chipZ: runtime.chipZ,
      chipDir: runtime.chipDir,
      tryActivateMovingItem: (carried, dir) => {
        const activated = tryActivateLynxPortableBowlingBallThrow({
          state: runtime.state,
          actors: runtime.actors,
          runtime: lynxRuntimeState(runtime.state),
          chipPos: runtime.chipPos,
          chipZ: runtime.chipZ,
          carried,
          dir,
          canStartMovement: (actor, dir, localInventory) =>
            canLynxRuntimeActorStartMovement(
              runtime.state,
              runtime.level,
              runtime.actors,
              actor,
              dir,
              false,
              false,
              projectLynxActorInventoryOwner(MS_TILE.BowlingBall, runtime.state.inventory, { localInventory }),
            ),
          startMovement: (actor, dir) => startLynxRuntimeActorMovement(runtime.state, runtime.level, runtime.actors, actor, dir),
          allocateActorSlot: (actor) => allocateLynxActorSlot(runtime.actors, actor),
        });
        if (activated) {
          runtime.justSpawnedActorSerials.add(lynxRuntimeState(runtime.state).nextActorSerial - 1);
        }
        return activated;
      },
      snatchFacingMob: () =>
        trySnatchLynxPetCarrierFacingTarget(
          runtime.state,
          runtime.actors,
          runtime.chipPos,
          runtime.chipZ,
          runtime.chipDir,
        ),
      releaseFacingMob: (snapshot) => {
        const releasedSerial = tryReleaseLynxPetCarrierFacingMob(
          runtime.state,
          runtime.level,
          runtime.actors,
          runtime.chipPos,
          runtime.chipZ,
          runtime.chipDir,
          snapshot,
        );
        if (releasedSerial !== null) {
          runtime.justSpawnedActorSerials.add(releasedSerial);
          return true;
        }
        return false;
      },
    })
  ) {
    if (runtime.replayMode) {
      runtime.state.lastMove = {
        code: runtime.runtimeInput.inputCode,
        name: runtimeCommandName(runtime.runtimeInput.inputCode),
      };
    } else {
      runtime.recordedReplayInputCode = runtime.runtimeInput.inputCode;
    }
  }
  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postInitialHousekeeping, runtime.currentInputCode);
}

function planLynxSmartTeethRoutes(
  runtime: Pick<LynxAdvanceTickRuntime, "actors" | "state" | "level" | "chipPos" | "chipZ" | "chipMoving" | "nextTick">,
  initialize = false,
): void {
  const planningActors = runtime.actors.filter((actor) =>
    !actor.hidden && !actor.dormant && lynxActorPlanningPolicy(actor.id)?.strategy === "coordinated-safe-chase",
  );
  const hasReadyActor = planningActors.some((actor) => actor.moving === 0 &&
    (((runtime.nextTick + runtime.state.replay.stepping) & 4) === 0 ||
      lynxTileForcedFloorKind(lynxCellsForZ(runtime.state.map, actor.z ?? 1)?.[actor.pos]?.top.id ?? MS_TILE.Empty) !== "none"),
  );
  if (initialize || hasReadyActor) {
    const probeContext = (agent: SmartTeethAgent): LynxSmartTeethProbeContext => ({
      cells: runtime.state.map.cells,
      currentTime: runtime.nextTick,
      rootMoving: (planningActors.find((actor) => actor.serial === agent.serial)?.moving ?? 0) > 0,
      effectiveTileId: (tileId) => effectiveLynxTargetTileId(runtime.state, tileId),
      isReleased: (pos) => isLynxTrapSpecialFloor(runtime.state.map.cells[pos]?.top.id ?? MS_TILE.Empty) && (
        isLynxTrapHeldOpen(runtime.state, runtime.level, runtime.actors,
          lynxPortableToolRuntime(runtime.state).portableItems, pos, agent.z) ||
        (runtime.chipMoving === 0 && runtime.chipZ === agent.z &&
          runtime.state.map.cells[runtime.chipPos]?.top.id === MS_TILE.Button_Brown &&
          collectLevelConnections(runtime.level, "traps").some((connection) => connection.from === runtime.chipPos &&
            connection.to === pos && (connection.fromZ ?? 1) === agent.z && (connection.toZ ?? 1) === agent.z))
      ),
      isBlocked: (pos) => {
        if (pos === agent.pos) return false;
        if (lynxChipActsWallForMobs(runtime.state, pos, agent.z)) return true;
        const target = queryLynxOccupancyOnLayer(runtime.state, runtime.actors, pos, agent.z);
        return target.claimed ||
          (target.kind !== OCCUPANCY_TARGET_KIND.empty && target.kind !== OCCUPANCY_TARGET_KIND.chip);
      },
    });
    const plans = coordinateSmartTeethRoutes(
      planningActors.map((actor) => {
        const floor = lynxCellsForZ(runtime.state.map, actor.z ?? 1)[actor.pos]?.top.id ?? MS_TILE.Empty;
        const agent: SmartTeethAgent = {
          serial: actor.serial, pos: actor.pos, z: actor.z ?? 1, dir: actor.dir,
          // Position updates at movement start; green acts only when arrival finishes.
          ...(actor.moving > 0 && lynxButtonAction(floor) === "toggle-walls" ? { pendingToggle: true } : {}),
        };
        if (actor.moving > 0 && lynxTileForcedFloorKind(floor) === "teleport") {
          return { ...agent, pendingStep: withLynxLayer(runtime.state, agent.z, () =>
            resolveLynxSmartTeethPendingTeleport(probeContext(agent), agent)) };
        }
        return agent;
      }),
      {
        width: MS_GRID_WIDTH,
        height: MS_GRID_HEIGHT,
        player: { pos: runtime.chipPos, z: runtime.chipZ },
        hasToggleButtons: planningActors.some((actor) => lynxCellsForZ(runtime.state.map, actor.z ?? 1)
          .some((cell) => lynxButtonAction(cell.top.id) === "toggle-walls" && lynxActorEntryMask(cell.top.id, actor.id) !== 0)),
        hasNonlocalEdges: planningActors.some((actor) => lynxCellsForZ(runtime.state.map, actor.z ?? 1)
          .some((cell) => lynxTileForcedFloorKind(cell.top.id) === "teleport")),
        canWait: (agent, node) => {
          const currentFloor = effectiveLynxTargetTileId(runtime.state,
            lynxCellsForZ(runtime.state.map, agent.z)[node.pos]?.top.id ?? MS_TILE.Wall);
          const floor = node.toggled ? lynxToggledWallTileId(currentFloor) : currentFloor;
          const released = lynxRequiresReleaseToExit(floor) && withLynxLayer(runtime.state, agent.z, () =>
            probeContext(agent).isReleased?.(node.pos));
          return lynxTileForcedFloorKind(floor) === "none" && !released &&
            lynxActorHazardOutcome(floor, MS_TILE.SmartTeeth) === "none";
        },
        directionMatters: (agent, node) => {
          const floor = lynxCellsForZ(runtime.state.map, agent.z)[node.pos]?.top.id ?? MS_TILE.Empty;
          return lynxTileForcedFloorKind(floor) !== "none" || lynxRequiresReleaseToExit(floor);
        },
        neighbors: (agent, node) => withLynxLayer(runtime.state, agent.z, () =>
          lynxSmartTeethNeighbors(probeContext(agent), agent, node)),
      },
    );
    for (const plan of plans) {
      const actor = planningActors.find((candidate) => candidate.serial === plan.serial)!;
      actor.plannedPath = Object.freeze(plan.path.map((node) => Object.freeze({ ...node })));
      actor.plannedDirect = plan.direct;
    }
  }
}

function runLynxCreatureIntentPhase(runtime: LynxAdvanceTickRuntime): void {
  planLynxSmartTeethRoutes(runtime);
  for (let index = runtime.actors.length - 1; index >= 0; index -= 1) {
    const actor = runtime.actors[index]!;
    // A block waking on a random force floor consumes its direction before Chip.
    if (actor.hidden || actor.moving > 0 || skipsDormantLynxActorAdvance(runtime.state, actor, runtime.nextTick)) {
      continue;
    }
    chooseLynxCreatureMoveForTick(
      runtime.state,
      runtime.level,
      runtime.actors,
      actor,
      runtime.chipPos,
      runtime.nextTick,
      runtime.state.replay.stepping,
    );
  }

  runtime.chipPushing ||= markPendingLynxChipPush(
    runtime.state,
    runtime.level,
    runtime.actors,
    runtime.chipPos,
    runtime.chipDir,
    runtime.chipMoving,
    runtime.endGameTicksElapsed,
    pendingLynxChipPushInputCode(
      runtime.state,
      runtime.chipDir,
      runtime.chipMoving,
      runtime.endGameTicksElapsed,
      runtime.queuedChipInputCode,
      runtime.queuedReplayInputCode,
      runtime.currentInputCode,
    ),
  );

  runtime.latchedChipMoveSelection =
    runtime.chipMoving === 0 &&
    !isLynxTrapSpecialFloor(topTileIdOr(runtime.state.map.cells, runtime.chipPos, MS_TILE.Empty))
      ? buildLynxChipMoveSelection(runtime)
      : null;
  runtime.chipPushing ||= runtime.latchedChipMoveSelection?.queuedPushVisual === true;
  runtime.pendingChipTargetPos =
    runtime.latchedChipMoveSelection && runtime.latchedChipMoveSelection.chosenInputCode !== 0
      ? advanceToCell(
          runtime.state.map.cells,
          runtime.chipPos,
          runtime.latchedChipMoveSelection.chosenInputCode,
          MS_GRID_WIDTH,
          MS_GRID_HEIGHT,
        )?.pos ?? null
      : null;
  runtime.pendingChipTargetCollisionActorSerial = null;

  if (runtime.latchedChipMoveSelection) {
    // Lynx queues voluntary pushes during intent. A forced push must wait
    // for Chip's movement turn so other actors can claim the target first.
    runtime.chipPushing ||= previewLynxChipPushRequest(
      runtime.state,
      runtime.level,
      runtime.actors,
      runtime.chipPos,
      runtime.latchedChipMoveSelection.requestedInputCode,
    );
  }

  if (
    runtime.replayMode &&
    runtime.latchedChipMoveSelection &&
    runtime.latchedChipMoveSelection.requestedInputCode !== 0 &&
    runtime.queuedReplayInputCode === 0
  ) {
    runtime.state.lastMove = {
      code: runtime.latchedChipMoveSelection.rawRequestedInputCode,
      name: runtimeCommandName(runtime.latchedChipMoveSelection.rawRequestedInputCode),
    };
  }

  const chipOnBeartrapBeforeCreatureMovement =
    runtime.chipMoving === 0 &&
    isLynxTrapSpecialFloor(topTileIdOr(runtime.state.map.cells, runtime.chipPos, MS_TILE.Empty));
  const chipHasPreCreatureMoveQueued =
    (runtime.latchedChipMoveSelection !== null && runtime.latchedChipMoveSelection.startInputCode !== 0) ||
    (chipOnBeartrapBeforeCreatureMovement &&
      (runtime.queuedChipInputCode !== 0 ||
        runtime.queuedReplayInputCode !== 0 ||
        runtime.currentInputCode !== 0));
  if (!chipHasPreCreatureMoveQueued) {
    clearLynxCouldntMove(runtime.state);
  }

  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postCreatureIntent, 0);
}

function runLynxCreatureMovementPhase(runtime: LynxAdvanceTickRuntime): void {
  // Sharing a teleport after the previous turn is not a new collision.
  // A different actor starting a move into Chip still collides.
  const teleportOccupants = runtime.state.map.cells[runtime.chipPos]?.top.id === MS_TILE.Teleport
    ? runtime.actors.filter((actor) => !actor.hidden && actor.pos === runtime.chipPos && (actor.z ?? 1) === runtime.chipZ)
    : undefined;
  const advancedBlockPushChainActorSerials = new Set<number>();
  for (let index = runtime.actors.length - 1; index >= 0; index -= 1) {
    const actor = runtime.actors[index]!;
    const skipAdvanceThisTick =
      runtime.justSpawnedActorSerials.has(actor.serial) ||
      advancedBlockPushChainActorSerials.delete(actor.serial);
    const startedOnChipTarget =
      !actor.hidden &&
      runtime.pendingChipTargetPos !== null &&
      actor.pos === runtime.pendingChipTargetPos &&
      (actor.z ?? 1) === runtime.chipZ &&
      !isMsBlockActorId(actor.id);
    if (!skipAdvanceThisTick && !skipsDormantLynxActorAdvance(runtime.state, actor, runtime.nextTick)) {
      advanceLynxCreature(
        runtime.state,
        runtime.level,
        runtime.actors,
        actor,
        runtime.nextTick,
        runtime.chipPos,
        runtime.chipZ,
        runtime.pendingFallingCollisionActorSerials,
        advancedBlockPushChainActorSerials,
      );
      if (
        startedOnChipTarget &&
        runtime.pendingChipTargetCollisionActorSerial === null &&
        actor.moving > 0 &&
        (actor.moveKind ?? "planar") === "planar"
      ) {
        runtime.pendingChipTargetCollisionActorSerial = actor.serial;
      }
    }
    actor.intentDir = 0;
    actor.forcedDir = 0;
    withLynxLayer(runtime.state, actor.z ?? 1, () => {
      if (
        actor.hidden ||
        actor.moving > 0 ||
        lynxButtonAction(topTileIdOr(runtime.state.map.cells, actor.pos, MS_TILE.Empty)) !== "spring-trap"
      ) {
        return;
      }
      applyLynxHeldButtonResolutionToRuntime(
        runtime,
        springLynxHeldBrownButton(
          runtime.state,
          runtime.level,
          runtime.actors,
          actor.pos,
          currentLynxHeldButtonChipState(runtime),
          runtime.replayMode ? runtime.currentInputCode : 0,
        ),
      );
    });
  }

  runtime.justSpawnedActorSerials.clear();

  applyLynxHeldButtonResolutionToRuntime(
    runtime,
    springLynxSandbagHeldBrownButtons(
      runtime.state,
      runtime.level,
      runtime.actors,
      currentLynxHeldButtonChipState(runtime),
      runtime.replayMode ? runtime.currentInputCode : 0,
    ),
  );

  const collision = resolveLynxChipCollision(
    runtime.state,
    runtime.actors,
    runtime.pendingFallingCollisionActorSerials,
    runtime.pendingChipTargetCollisionActorSerial,
    runtime.pendingChipTargetPos,
    runtime.chipPos,
    runtime.chipDir,
    runtime.chipMoving,
    runtime.chipMoveKind,
    runtime.endGameTicksElapsed,
    runtime.endGameResult,
    runtime.endGameAnimationTileId,
    runtime.endGameAnimationFrame,
    teleportOccupants,
  );
  runtime.chipPos = collision.chipPos;
  // removecreature rewinds a just-started step, but preserves a partial
  // offset throughout the explosion, including the teleport phase.
  if (collision.endGameResult === "failed" && runtime.chipMoving === 8) runtime.chipMoving = 0;
  runtime.endGameTicksElapsed = collision.endGameTicksElapsed;
  runtime.endGameResult = collision.endGameResult;
  runtime.endGameAnimationTileId = collision.endGameAnimationTileId;
  runtime.endGameAnimationFrame = collision.endGameAnimationFrame;

  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postCreatureMovement, 0);
}

function runLynxChipMovementPhase(runtime: LynxAdvanceTickRuntime): void {
  const chipMoveSelection = resolveLynxChipMoveSelectionForRuntime(runtime);
  const floorBeforeMove = chipMoveSelection.floorBeforeMove;
  const hadQueuedReplayInput = runtime.queuedReplayInputCode !== 0;
  const hadQueuedChipInput = runtime.queuedChipInputCode !== 0;
  const heldButtonConsumedReplayInput = hadQueuedReplayInput;
  const rawRequestedInputCode = chipMoveSelection.rawRequestedInputCode;
  if (runtime.chipMoving === 0 && !shouldSuppressLynxChipMoveSelectionForRuntime(runtime)) {
    runtime.currentInputCode = 0;
    runtime.queuedReplayInputCode = 0;
  }
  const requestedInputCode = chipMoveSelection.requestedInputCode;
  if (runtime.replayMode && requestedInputCode !== 0 && !heldButtonConsumedReplayInput) {
    runtime.state.lastMove = {
      code: rawRequestedInputCode,
      name: runtimeCommandName(rawRequestedInputCode),
    };
  } else if (!runtime.replayMode && requestedInputCode !== 0 && !heldButtonConsumedReplayInput) {
    runtime.recordedReplayInputCode = rawRequestedInputCode;
  }
  const chosenInputCode = chipMoveSelection.chosenInputCode;
  runtime.queuedChipInputCode = 0;
  const startInputCode = chipMoveSelection.startInputCode;
  const movementRole = (
    (isLynxSlide(floorBeforeMove) && !hasLynxBoots(runtime.state, MS_TILE.Boots_Slide))
    || (isLynxIce(floorBeforeMove) && !hasLynxBoots(runtime.state, MS_TILE.Boots_Ice))
  ) ? "forced" as const : "self" as const;
  const decisionSource = movementRole === "forced"
    ? "forced" as const
    : hadQueuedReplayInput || hadQueuedChipInput
      ? "queued-input" as const
      : "current-input" as const;
  const recordPlanarDecision = (
    kind: "movement-started" | "movement-blocked",
    targetPos: number | null,
    failureReason: string | null,
  ) => {
    recordLynxNativeCausalEvent(runtime.state, {
      kind,
      actorId: MS_TILE.Chip,
      actorSerial: null,
      tileId: floorBeforeMove,
      direction: startInputCode,
      movementRole,
      decisionSource,
      failureReason,
      before: { pos: runtime.chipPos, z: runtime.chipZ },
      after: targetPos === null ? null : { pos: targetPos, z: runtime.chipZ },
      phase: "movement-commit",
    });
  };

  if (
    startInputCode === 0 &&
    !chipMoveSelection.startAirMove &&
    !chipMoveSelection.startElevatorMove &&
    runtime.chipMoving === 0
  ) {
    if (!lynxChipRuntime(runtime.state).trapReleaseCantMoveThisTick) {
      clearLynxCouldntMove(runtime.state);
    }
    resetLynxFloorSounds(runtime.state);
  }

  if (runtime.chipMoving === 0 && chipMoveSelection.startAirMove) {
    settleLynxPrimedToolDrop(
      runtime.state,
      lynxPortableToolRuntime(runtime.state),
      runtime.state.inventory,
      runtime.chipPos,
      runtime.chipZ,
      (layerZ, run) => withLynxLayer(runtime.state, layerZ, run),
    );
    const airborne = startLynxChipAirMovement(
      {
        setActiveLayer: (z) => {
          setLynxActiveLayer(runtime.state, z);
        },
        cellsForZ: (z) => lynxCellsForZ(runtime.state.map, z),
      },
      runtime.chipPos,
      runtime.chipZ,
      (pos, z) => applyLynxExitedMobSourceFloorEffect(runtime.state, pos, z),
    );
    runtime.chipPos = airborne.chipPos;
    runtime.chipZ = airborne.chipZ;
    runtime.chipMoving = airborne.chipMoving;
    runtime.chipMoveKind = airborne.chipMoveKind;
    clearLynxCouldntMove(runtime.state);
    return;
  }

  if (runtime.chipMoving === 0 && chipMoveSelection.startElevatorMove) {
    settleLynxPrimedToolDrop(
      runtime.state,
      lynxPortableToolRuntime(runtime.state),
      runtime.state.inventory,
      runtime.chipPos,
      runtime.chipZ,
      (layerZ, run) => withLynxLayer(runtime.state, layerZ, run),
    );
    let pushedElevatorBlock = false;
    const elevated = startLynxChipElevatorMovement(
      currentLynxTickContext(runtime),
      runtime.chipDir,
      {
        setActiveLayer: (z) => {
          setLynxActiveLayer(runtime.state, z);
        },
      },
      (pushDir, targetZ) =>
        withLynxLayer(runtime.state, targetZ, () => {
          const pushed = tryPushLynxBlock(runtime.state, runtime.level, runtime.actors, runtime.chipPos, pushDir);
          pushedElevatorBlock ||= pushed;
          return pushed;
        }),
      (pos, z) => applyLynxExitedMobSourceFloorEffect(runtime.state, pos, z),
    );
    runtime.chipPos = elevated.chipPos;
    runtime.chipZ = elevated.chipZ;
    runtime.chipMoving = elevated.chipMoving;
    runtime.chipMoveKind = elevated.chipMoveKind;
    runtime.chipPushing ||= pushedElevatorBlock;
    if (elevated.chipMoving > 0) {
      clearLynxCouldntMove(runtime.state);
    }
    return;
  }

  if (runtime.chipMoving !== 0 || startInputCode === 0) {
    return;
  }

  updateLynxChipStartMovementState(runtime.state, floorBeforeMove, chosenInputCode);
  if (!canLynxExitTile(runtime.state, floorBeforeMove, MS_TILE.Chip, startInputCode, false)) {
    recordPlanarDecision(
      "movement-blocked",
      advancePositionIfPossible(
        runtime.chipPos,
        startInputCode,
        MS_GRID_WIDTH,
        MS_GRID_HEIGHT,
      ),
      "cc1:blocked-exit",
    );
    runtime.chipPushing = true;
    runtime.chipDir = turnLynxChipAroundOnBlockedIce(runtime.state, floorBeforeMove, startInputCode);
    addLynxCantMove(runtime.state);
    return;
  }

  if (!canAdvanceLynxPosition(runtime.chipPos, startInputCode, MS_GRID_WIDTH, MS_GRID_HEIGHT)) {
    recordPlanarDecision(
      "movement-blocked",
      null,
      "cc1:out-of-bounds",
    );
    runtime.chipPushing = true;
    runtime.chipDir = turnLynxChipAroundOnBlockedIce(runtime.state, floorBeforeMove, startInputCode);
    addLynxCantMove(runtime.state);
    return;
  }

  const originPos = runtime.chipPos;
  const originZ = runtime.chipZ;
  const targetPos = nextPosition(runtime.chipPos, startInputCode, MS_GRID_WIDTH);
  const target = runtime.state.map.cells[targetPos];
  const targetOccupancy =
    target === undefined ? null : queryLynxOccupancyOnLayer(runtime.state, runtime.actors, targetPos, runtime.chipZ);
  const targetBlock = targetOccupancy ? lynxChipPushTarget(targetOccupancy) : null;
  const targetEntryProbe =
    targetBlock !== null
      ? probeLynxChipTargetCellForState(runtime.state, targetPos, startInputCode, true)
      : probeLynxChipTargetCellForState(runtime.state, targetPos, startInputCode);
  const targetInteraction =
    targetBlock === null && targetOccupancy !== null
      ? lynxActorInteractionOutcome(MS_TILE.Chip, lynxInteractionTargetFromOccupancy(targetOccupancy, startInputCode))
      : null;
  const pushedBlock =
    targetBlock && lynxChipTargetCellAllowsPush(targetEntryProbe)
      ? tryPushLynxBlock(runtime.state, runtime.level, runtime.actors, targetPos, startInputCode)
      : false;
  const pressedPermanentHiddenWallPos =
    targetBlock === null ? findPressedLynxPermanentHiddenWallPos(runtime.state, runtime.chipPos, startInputCode) : null;
  const canEnterTarget =
    !!target &&
    (targetBlock
      ? pushedBlock &&
        canLynxChipEnterAfterPushingBlock(runtime.state, targetPos, startInputCode, targetEntryProbe)
      : revealBlockedLynxChipEnterTile(runtime.state, targetPos)
        ? false
        : lynxChipTargetCellAllowsEntry(targetEntryProbe) && !(targetInteraction?.denyMove ?? false));
  if (targetBlock && (pushedBlock || !canEnterTarget)) {
    runtime.chipPushing = true;
  }
  if (canEnterTarget) {
    recordPlanarDecision("movement-started", targetPos, null);
    clearLynxCouldntMove(runtime.state);
    settleLynxPrimedToolDrop(
      runtime.state,
      lynxPortableToolRuntime(runtime.state),
      runtime.state.inventory,
      runtime.chipPos,
      runtime.chipZ,
      (layerZ, run) => withLynxLayer(runtime.state, layerZ, run),
    );
    applyLynxExitedMobSourceFloorEffect(runtime.state, runtime.chipPos, runtime.chipZ);
    runtime.chipDir = startInputCode;
    runtime.chipPos = targetPos;
    runtime.chipMoving = 8;
    runtime.chipMoveKind = "planar";
    setLynxRuntimeChipState(runtime.state, runtime.chipPos, runtime.chipZ);
    applyLynxPortableToolPostMoveAction({
      moveModifierEnabled: lynxPortableToolMoveModifierEnabled(
        lynxPortableToolRuntime(runtime.state),
        runtime.runtimeInput.inputCode,
      ),
      movementSucceeded: true,
      originPos,
      originZ,
      landedPos: runtime.chipPos,
      landedZ: runtime.chipZ,
      moveDir: startInputCode,
      resolveSourceStep(originPos, dir) {
        const sourceStep = advanceToCell(runtime.state.map.cells, originPos, dir, MS_GRID_WIDTH, MS_GRID_HEIGHT);
        return sourceStep
          ? { pos: sourceStep.pos, supportTileId: topTileIdOr(runtime.state.map.cells, sourceStep.pos, MS_TILE.Empty) }
          : null;
      },
      sourceHasMoveModifierTarget(pos, z) {
        const sourceOccupancy = queryLynxOccupancyOnLayer(runtime.state, runtime.actors, pos, z);
        return (
          sourceOccupancy.claimed &&
          sourceOccupancy.kind === OCCUPANCY_TARGET_KIND.runtimeActor &&
          !!sourceOccupancy.runtimeActor &&
          isMsBlockActorId(sourceOccupancy.runtimeActor.id)
        );
      },
      applyMoveModifier(pos, moveDir) {
        tryPushLynxBlock(runtime.state, runtime.level, runtime.actors, pos, moveDir);
      },
    });
    const collision = resolveLynxChipCollision(
      runtime.state,
      runtime.actors,
      [],
      runtime.pendingChipTargetCollisionActorSerial,
      runtime.pendingChipTargetPos,
      runtime.chipPos,
      runtime.chipDir,
      runtime.chipMoving,
      runtime.chipMoveKind,
      runtime.endGameTicksElapsed,
      runtime.endGameResult,
      runtime.endGameAnimationTileId,
      runtime.endGameAnimationFrame,
    );
    runtime.chipPos = collision.chipPos;
    runtime.chipMoving = collision.endGameTicksElapsed !== null ? 0 : runtime.chipMoving;
    runtime.endGameTicksElapsed = collision.endGameTicksElapsed;
    runtime.endGameResult = collision.endGameResult;
    runtime.endGameAnimationTileId = collision.endGameAnimationTileId;
    runtime.endGameAnimationFrame = collision.endGameAnimationFrame;
    return;
  }

  if (pressedPermanentHiddenWallPos !== null) {
    addLynxTileOverlay(
      runtime.state,
      runtime.chipZ,
      pressedPermanentHiddenWallPos,
      "hidden-wall-reveal",
      HIDDEN_WALL_REVEAL_TTL,
    );
  }
  runtime.chipPushing = true;
  recordPlanarDecision("movement-blocked", targetPos, "cc1:blocked-entry");
  runtime.chipDir = turnLynxChipAroundOnBlockedIce(runtime.state, floorBeforeMove, startInputCode);
  addLynxCantMove(runtime.state);
}

function runLynxPostMoveResolutionPhase(runtime: LynxAdvanceTickRuntime): void {
  const postMove = resolveLynxPostChipMovement(
    runtime.state,
    runtime.level,
    runtime.actors,
    runtime.chipPos,
    runtime.chipDir,
    runtime.chipMoving,
    runtime.chipMoveKind,
    runtime.endGameTicksElapsed,
    runtime.endGameResult,
    runtime.endGameAnimationTileId,
    runtime.endGameAnimationFrame,
  );
  runtime.chipPos = postMove.chipPos;
  runtime.chipDir = postMove.chipDir;
  runtime.chipMoving = postMove.chipMoving;
  runtime.chipMoveKind = postMove.chipMoveKind;
  runtime.endGameTicksElapsed = postMove.endGameTicksElapsed;
  runtime.endGameResult = postMove.endGameResult;
  runtime.endGameAnimationTileId = postMove.endGameAnimationTileId;
  runtime.endGameAnimationFrame = postMove.endGameAnimationFrame;
  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postTeleportResolution, 0);
}

function runLynxFinalizePhase(runtime: LynxAdvanceTickRuntime): void {
  const finalizedEndGame = finalizeLynxTickBookkeeping(
    runtime.state,
    runtime.chipPos,
    runtime.chipDir,
    runtime.chipMoving,
    runtime.chipMoveKind,
    runtime.endGameTicksElapsed,
    runtime.endGameResult,
  );
  runtime.endGameTicksElapsed = finalizedEndGame.endGameTicksElapsed;
  runtime.endGameResult = finalizedEndGame.endGameResult;
  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.postPutwallResolution, 0);
  recordLynxTickPhase(runtime, TURN_DEBUG_PHASE.final, 0);
}

function advanceLynxInteractiveTick(
  session: LynxInteractiveSessionState,
  scheduledInputCode: number | null,
  debugRecorder: TurnDebugPhaseRecorder<GameDebugPhaseSnapshot> | null = null,
  causalEventOptions?: LynxCausalEventOptions,
): LynxInteractiveSessionState {
  const stopped = stopAtClockLimit(session.state, MS_TICKS_PER_SECOND);
  if (stopped) return { ...session, state: stopped };
  // Legacy doturn tests the displayed clock before input, only on turns
  // that start with the replay exhausted. Exit animation can offset it.
  const { replay, timer } = session.state;
  const nextTick = timer.currentTime + 1;
  if (
    replay.cursor >= 0 &&
    replay.cursor >= replay.moveCount &&
    nextTick + timer.timeOffset - 1 > replay.bestTimeTicks
  ) {
    return {
      ...session,
      replayDeadlineFailed: true,
      state: {
        ...session.state,
        status: "failed",
        timer: advanceTimer(timer, 1, MS_TICKS_PER_SECOND),
      },
    };
  }
  const runtime = createLynxAdvanceTickRuntime(session, scheduledInputCode, debugRecorder);
  const detachCausalWriter = attachLynxNativeCausalWriter(
    runtime.state,
    runtime.nextTick,
    causalEventOptions,
  );
  try {

  runTurnPhaseHandlers<void>([
    {
      name: TURN_PHASE.initialHousekeeping,
      run: () => {
        runLynxInitialHousekeepingPhase(runtime);
        return null;
      },
    },
    {
      name: TURN_PHASE.creatureIntent,
      run: () => {
        runLynxCreatureIntentPhase(runtime);
        return null;
      },
    },
    {
      name: TURN_PHASE.creatureMovement,
      run: () => {
        runLynxCreatureMovementPhase(runtime);
        return null;
      },
    },
    {
      name: TURN_PHASE.chipMovement,
      run: () => {
        runLynxChipMovementPhase(runtime);
        return null;
      },
    },
    {
      name: TURN_PHASE.postMoveResolution,
      run: () => {
        runLynxPostMoveResolutionPhase(runtime);
        return null;
      },
    },
    {
      name: TURN_PHASE.finalize,
      run: () => {
        runLynxFinalizePhase(runtime);
        return null;
      },
    },
  ]);

  return finishLynxInteractiveTick(runtime);
  } finally {
    detachCausalWriter();
  }
}

export function createLynxInteractiveSession(request: GameRequest, level: LynxLevel): LynxInteractiveSessionState {
  return createLynxInteractiveToken(request, level, null);
}

export function createLynxReplaySession(
  request: GameRequest,
  level: LynxLevel,
  replay: ReplaySolutionPayload,
): LynxInteractiveSessionState {
  return createLynxInteractiveToken(request, level, {
    ...replay,
    moveCount: replay.moves.length,
    bestTimeTicks: replayBestTimeTicks(replay),
  });
}

function replayBestTimeTicks(replay: ReplaySolutionPayload): number | undefined {
  const replayWithBestTime = replay as ReplaySolutionPayload & {
    bestTimeTicks?: number;
  };
  return typeof replayWithBestTime.bestTimeTicks === "number" ? replayWithBestTime.bestTimeTicks : undefined;
}

export function advanceLynxInteractiveSession(
  session: LynxInteractiveSessionState,
  inputCode: number,
  causalEventOptions?: LynxCausalEventOptions,
): LynxInteractiveSessionState {
  return advanceLynxInteractiveTick(
    session,
    inputCode === 0 ? null : inputCode,
    null,
    causalEventOptions,
  );
}

export type { LynxNativeCausalEvent };

function runLynxTrace(
  request: GameRequest,
  level: LynxLevel,
  commands: GameCommand[],
  maxTicks: number,
  replay: (ReplaySolutionPayload & { bestTimeTicks: number }) | null = null,
): GameTrace {
  let token = createLynxInteractiveToken(request, level, replay);
  token.state.map.hash = mapHash(token.state.map.cells);
  const initialState = engineStateToSnapshot(token.state, "initial", createRuntimeCommand(0, -1));
  if (maxTicks === 0) {
    return createGameTrace({
      request,
      scheduledInputs: replay ? [] : commands,
      initialState,
      steps: [],
      result: {
        status: token.state.status,
        finalTick: token.state.timer.tick,
      },
    });
  }

  const steps: GameTrace["steps"] = [];

  for (let tick = 0; tick < maxTicks; tick += 1) {
    const scheduled = scheduledInputForTick(commands, tick);
    token = advanceLynxInteractiveTick(token, scheduled ? scheduled.inputCode : null);

    steps.push(
      engineStateToSnapshot(
        token.state,
        "tick",
        createRuntimeCommand(scheduled?.inputCode ?? 0, scheduled ? scheduled.tick : -1),
      ),
    );
    if (token.state.status !== "playing") {
      break;
    }
  }

  return createGameTrace({
    request,
    scheduledInputs: replay ? [] : commands,
    initialState,
    steps,
    result: {
      status: token.state.status,
      finalTick: token.state.timer.tick,
    },
  });
}

export function runLynxInputTrace(
  request: GameRequest,
  level: LynxLevel,
  commands: GameCommand[],
  maxTicks: number,
): GameTrace {
  return runLynxTrace(request, level, commands, maxTicks, null);
}

export function runLynxReplayTrace(
  request: GameRequest,
  level: LynxLevel,
  replay: ReplaySolutionPayload & { bestTimeTicks: number },
  maxTicks: number,
): GameTrace {
  const commands: GameCommand[] = replay.moves.map((move) => ({
    // Native replay actions store `when` in a 23-bit bitfield.
    tick: move.when & LYNX_REPLAY_MOVE_TICK_MASK,
    inputCode: move.dir,
    inputName: getGameInputNameFromCode(move.dir) ?? "none",
  }));
  return runLynxTrace(request, level, commands, maxTicks, replay);
}

export function runLynxInputTraceDebug(
  request: GameRequest,
  level: LynxLevel,
  commands: GameCommand[],
  maxTicks: number,
): GameDebugTrace {
  return runLynxReplayTraceDebugInternal(request, level, commands, maxTicks, null, 0, maxTicks);
}

export function runLynxReplayTraceDebug(
  request: GameRequest,
  level: LynxLevel,
  replay: ReplaySolutionPayload & { bestTimeTicks: number },
  maxTicks: number,
): GameDebugTrace {
  return runLynxReplayTraceDebugWindow(request, level, replay, maxTicks, 0, maxTicks);
}

export function runLynxReplayTraceDebugWindow(
  request: GameRequest,
  level: LynxLevel,
  replay: ReplaySolutionPayload & { bestTimeTicks: number },
  maxTicks: number,
  windowStart: number,
  windowEndExclusive: number,
): GameDebugTrace {
  const commands: GameCommand[] = replay.moves.map((move) => ({
    tick: move.when & LYNX_REPLAY_MOVE_TICK_MASK,
    inputCode: move.dir,
    inputName: getGameInputNameFromCode(move.dir) ?? "none",
  }));
  return runLynxReplayTraceDebugInternal(request, level, commands, maxTicks, replay, windowStart, windowEndExclusive);
}

function runLynxReplayTraceDebugInternal(
  request: GameRequest,
  level: LynxLevel,
  commands: GameCommand[],
  maxTicks: number,
  replay: (ReplaySolutionPayload & { bestTimeTicks: number }) | null,
  windowStart: number,
  windowEndExclusive: number,
): GameDebugTrace {
  let token = createLynxInteractiveToken(request, level, replay);
  token.state.map.hash = mapHash(token.state.map.cells);
  const initialState = engineStateToSnapshot(token.state, "initial", createRuntimeCommand(0, -1));
  const initialDebugState = projectLynxDebugPhaseSnapshot(
    token.state,
    token.actors,
    token.chipPos,
    token.chipDir,
    token.chipMoving,
    0,
    0,
    TURN_DEBUG_PHASE.initial,
  );
  const includeStep = (tick: number) => tick >= windowStart && tick < windowEndExclusive;

  if (maxTicks === 0) {
    return createGameDebugTrace({
      request,
      debugSchemaVersion: LYNX_DEBUG_SCHEMA_VERSION,
      scheduledInputs: replay ? [] : commands,
      initialState,
      initialDebugState,
      steps: [],
      result: {
        status: token.state.status,
        finalTick: token.state.timer.tick,
      },
    });
  }

  const steps: GameDebugTrace["steps"] = [];
  let stepCount = 0;

  for (let tick = 0; tick < maxTicks; tick += 1) {
    const scheduled = scheduledInputForTick(commands, tick);
    const phases: GameDebugPhaseSnapshot[] = [];
    const capture = includeStep(tick);
    stepCount += 1;
    token = advanceLynxInteractiveTick(
      token,
      scheduled ? scheduled.inputCode : null,
      capture ? createArrayTurnDebugPhaseRecorder(phases) : null,
    );

    if (capture) {
      steps.push({
        ...engineStateToSnapshot(
          token.state,
          "tick",
          createRuntimeCommand(scheduled?.inputCode ?? 0, scheduled ? scheduled.tick : -1),
        ),
        phases,
      });
    }
    if (token.state.status !== "playing") {
      break;
    }
  }

  return createGameDebugTrace({
    request,
    debugSchemaVersion: LYNX_DEBUG_SCHEMA_VERSION,
    scheduledInputs: replay ? [] : commands,
    initialState,
    initialDebugState,
    steps,
    result: {
      stepCount,
      status: token.state.status,
      finalTick: token.state.timer.tick,
    },
  });
}
