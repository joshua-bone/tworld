import { prepareMsLevel, type DecodedMsLevelData, type MsLevel } from "@ruleset-ms/api/level";
import { MS_STATUS_FLAG, MS_TILE, MS_DIRECTION, isMsCreature, msCreatureId, msCreatureTile } from "@ruleset-ms/api/tiles";

// DAT level decoding is shared; Lynx diverges in runtime behavior, not the raw
// level container layout.
export type LynxLevel = MsLevel & { lynxProfile?: "classic" | "extended" };
export type DecodedLynxLevelData = DecodedMsLevelData;

function isLynxSpecialTile(id: number): boolean {
  return id >= MS_TILE.Drowned_Chip && id <= MS_TILE.Overlay_Buffer && id !== MS_TILE.Exited_Chip;
}

// Validate both planes before lifting actors, including registered custom actors.
// The classic DAT loader treats unrecognized codes as walls. An extension
// elsewhere on the board cannot make an invalid stack playable.
function invalidClassicPlacement(level: LynxLevel): boolean {
  if ((level.layers?.length ?? 1) !== 1) return false;
  const actor = (id: number) => id === MS_TILE.Block_Static || isMsCreature(id);
  let players = 0;
  for (const { top, bottom } of level.cells) {
    if (isMsCreature(top.id) && msCreatureId(top.id) === MS_TILE.Chip) players++;
    if (bottom.id !== MS_TILE.Empty && (actor(bottom.id) || !actor(top.id))) return true;
  }
  return players !== 1;
}

export function prepareLynxLevel(
  decoded: DecodedLynxLevelData,
  profile: "classic" | "extended" = "classic",
): LynxLevel {
  const level = prepareMsLevel(decoded);
  const classic = profile === "classic" && (level.layers?.length ?? 1) === 1;
  function initialTile(id: number): number {
    // Legacy lxlogic.c initgame faces Chip south before the first input.
    // This controls the first diagonal choice and forced movement on ice.
    if (classic && isMsCreature(id) && msCreatureId(id) === MS_TILE.Chip) {
      return msCreatureTile(MS_TILE.Chip, MS_DIRECTION.south);
    }
    return isLynxSpecialTile(id) ? MS_TILE.Wall : id;
  }

  return {
    ...level,
    ...(profile === "extended" ? { lynxProfile: profile } : {}),
    statusFlags: invalidClassicPlacement(level)
      ? level.statusFlags | MS_STATUS_FLAG.Invalid
      : level.statusFlags,
    cells: level.cells.map((cell) => ({
      ...cell,
      top: {
        ...cell.top,
        id: initialTile(cell.top.id),
      },
      bottom: {
        ...cell.bottom,
        id: isLynxSpecialTile(cell.bottom.id) ? MS_TILE.Wall : cell.bottom.id,
      },
    })),
    layers: level.layers?.map((layer) => ({
      ...layer,
      cells: layer.cells.map((cell) => ({
        ...cell,
        top: {
          ...cell.top,
          id: initialTile(cell.top.id),
        },
        bottom: {
          ...cell.bottom,
          id: isLynxSpecialTile(cell.bottom.id) ? MS_TILE.Wall : cell.bottom.id,
        },
      })),
    })),
  };
}
