import { prepareMsLevel, type DecodedMsLevelData, type MsLevel } from "@ruleset-ms/api/level";
import { MS_STATUS_FLAG, MS_TILE, isMsCreature, msCreatureId } from "@ruleset-ms/api/tiles";

// DAT level decoding is shared; Lynx diverges in runtime behavior, not the raw
// level container layout.
export type LynxLevel = MsLevel;
export type DecodedLynxLevelData = DecodedMsLevelData;

function isLynxSpecialTile(id: number): boolean {
  return id >= MS_TILE.Drowned_Chip && id <= MS_TILE.Overlay_Buffer && id !== MS_TILE.Exited_Chip;
}

// Validate the original planes before lifting actors or absorbing occupants.
// The classic DAT loader treats unrecognized codes as walls. An extension
// elsewhere on the board cannot make an invalid stack playable.
function invalidClassicPlacement(decoded: DecodedLynxLevelData): boolean {
  if ((decoded.layers?.length ?? 1) !== 1) return false;
  const actor = (id: number) => id === MS_TILE.Block_Static || (id < MS_TILE.Pushing_Chip && isMsCreature(id));
  let players = 0;
  for (const { top, bottom } of decoded.layers?.[0]?.cells ?? decoded.cells) {
    if (isMsCreature(top.id) && msCreatureId(top.id) === MS_TILE.Chip) players++;
    if (bottom.id !== MS_TILE.Empty && (actor(bottom.id) || !actor(top.id))) return true;
  }
  return players !== 1;
}

export function prepareLynxLevel(decoded: DecodedLynxLevelData): LynxLevel {
  const level = prepareMsLevel(decoded);

  return {
    ...level,
    statusFlags: invalidClassicPlacement(decoded)
      ? level.statusFlags | MS_STATUS_FLAG.Invalid
      : level.statusFlags,
    cells: level.cells.map((cell) => ({
      ...cell,
      top: {
        ...cell.top,
        id: isLynxSpecialTile(cell.top.id) ? MS_TILE.Wall : cell.top.id,
      },
      bottom: {
        ...cell.bottom,
        id: isLynxSpecialTile(cell.bottom.id) ? MS_TILE.Wall : cell.bottom.id,
      },
    })),
    layers: (level.layers ?? []).map((layer) => ({
      ...layer,
      cells: layer.cells.map((cell) => ({
        ...cell,
        top: {
          ...cell.top,
          id: isLynxSpecialTile(cell.top.id) ? MS_TILE.Wall : cell.top.id,
        },
        bottom: {
          ...cell.bottom,
          id: isLynxSpecialTile(cell.bottom.id) ? MS_TILE.Wall : cell.bottom.id,
        },
      })),
    })),
  };
}
