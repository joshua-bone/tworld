import {
  createMsLevelLoadRegistration,
  type MsLevelLoadRegistration,
} from "@ruleset-ms/api/levelLoader";
import {
  createMsLevelDecodeRegistration,
  type MsLevelDecodeContext,
  type MsLevelDecodeRegistration,
  type MsLevelDecodeRegistrationEntry,
} from "@ruleset-ms/api/levelRegistration";
import { MS_TILE, msCreatureTile } from "@ruleset-ms/api/tiles";
import { CLASSIC_DAT_CODES } from "@ruleset-ms/impl/classicDatCodes";

const MS_BUILTIN_LEVEL_DECODE_ENTRIES = [
  ...CLASSIC_DAT_CODES,
  MS_TILE.Sandbag,
  MS_TILE.BowlingBall_Still,
  MS_TILE.Cloud,
  MS_TILE.Hook,
  MS_TILE.IceBlock_Static,
  MS_TILE.PetCarrier,
  MS_TILE.Boots_Hint,
  msCreatureTile(MS_TILE.RedTank, 1),
  msCreatureTile(MS_TILE.RedTank, 2),
  msCreatureTile(MS_TILE.RedTank, 4),
  msCreatureTile(MS_TILE.RedTank, 8),
  MS_TILE.Button_RedTankCW,
  MS_TILE.Button_RedTankCCW,
  msCreatureTile(MS_TILE.SmartTeeth, 1),
  msCreatureTile(MS_TILE.SmartTeeth, 2),
  msCreatureTile(MS_TILE.SmartTeeth, 4),
  msCreatureTile(MS_TILE.SmartTeeth, 8),
] as const;

function remapBuiltinMsTile(tileId: number, context: MsLevelDecodeContext): number {
  if (context.z > 1 && tileId === MS_TILE.Overlay_Buffer) {
    return MS_TILE.Air;
  }

  if (tileId === MS_TILE.Cloud && context.z <= 1) {
    return MS_TILE.Empty;
  }

  if (context.hasHigherLayers && tileId === MS_TILE.Exited_Chip) {
    return MS_TILE.Elevator;
  }

  return tileId;
}

export const msRegisteredLevelDecodeEntries = MS_BUILTIN_LEVEL_DECODE_ENTRIES.map((tileId, fileCode) => ({
  fileCode,
  tileId,
  resolveTileId: remapBuiltinMsTile,
})) as readonly MsLevelDecodeRegistrationEntry[];

export const msRegisteredLevelDecodeRegistration: MsLevelDecodeRegistration =
  createMsLevelDecodeRegistration(msRegisteredLevelDecodeEntries);
// Standard single-layer DAT stops at 0x6f in legacy_c/encoding.c.
// Returning undefined records a bad tile and decodes it as a wall on either plane.
// Multilayer files and explicit custom tooling use the expanded registry.
export const classicDatDecodeRegistration: MsLevelDecodeRegistration = {
  resolveTileId(fileCode, context) {
    if (!context.hasHigherLayers && fileCode > 0x6f) return undefined;
    return msRegisteredLevelDecodeRegistration.resolveTileId(fileCode, context);
  },
};
export const msRegisteredLevelLoadRegistration: MsLevelLoadRegistration =
  createMsLevelLoadRegistration(classicDatDecodeRegistration);
export const msExtendedLevelLoadRegistration: MsLevelLoadRegistration =
  createMsLevelLoadRegistration(msRegisteredLevelDecodeRegistration);
