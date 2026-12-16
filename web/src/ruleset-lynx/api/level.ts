import { prepareMsLevel, type DecodedMsLevelData, type MsLevel } from "@ruleset-ms/api/level";
import { MS_STATUS_FLAG, MS_TILE, isMsCreature, msCreatureId } from "@ruleset-ms/api/tiles";

// DAT level decoding is shared; Lynx diverges in runtime behavior, not the raw
// level container layout.
export type LynxLevel = MsLevel;
export type DecodedLynxLevelData = DecodedMsLevelData;

function isLynxSpecialTile(id: number): boolean {
  return id >= MS_TILE.Drowned_Chip && id <= MS_TILE.Overlay_Buffer && id !== MS_TILE.Exited_Chip;
}

// legacy_c/lxlogic.c validates the original two planes before lifting
// actors off the map. Multi-layer maps and TWO-only elements have their
// own placement rules and cannot be evaluated by that loader.
function invalidClassicPlacement(level: LynxLevel): boolean {
  if ((level.layers?.length ?? 1) !== 1) return false;
  const extended = (id: number) => id >= MS_TILE.Pushing_Chip || id === MS_TILE.Air || id === MS_TILE.Elevator;
  const actor = (id: number) => id === MS_TILE.Block_Static || isMsCreature(id);
  let players = 0;
  let buried = false;
  for (const { top, bottom } of level.cells) {
    if (extended(top.id) || extended(bottom.id)) return false;
    if (isMsCreature(top.id) && msCreatureId(top.id) === MS_TILE.Chip) players++;
    if (bottom.id !== MS_TILE.Empty && (actor(bottom.id) || !actor(top.id))) buried = true;
  }
  return buried || players !== 1;
}

export function prepareLynxLevel(
  decoded: DecodedLynxLevelData,
  options: { allowInvalid?: boolean } = {},
): LynxLevel {
  const level = prepareMsLevel(decoded);

  return {
    ...level,
    statusFlags: !options.allowInvalid && invalidClassicPlacement(level)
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
