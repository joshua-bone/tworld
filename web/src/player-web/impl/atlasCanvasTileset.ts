import lynxTilesUrl from "@res/atiles.bmp?url";
import msTilesUrl from "@res/tiles.bmp?url";
import { createCanvas, drawLegacySpriteImage, loadLegacyImage } from "@player-web/impl/legacyCanvasShared";
import { buildLegacyTileset, type LegacyTileset } from "@player-web/impl/legacyTileset";
import { MS_TILE } from "@ruleset-ms/api/tiles";

export { getOrCreateHeldTrapSprite, getOrCreateThinWallOverlaySprite } from "@player-web/impl/classicOverlays";

const urls = { MS: msTilesUrl, Lynx: lynxTilesUrl };
type Ruleset = keyof typeof urls;
const sheets = new Map<Ruleset, Promise<LegacyTileset>>();

export function loadLegacyTileset(ruleset: Ruleset, loadImage = loadLegacyImage): Promise<LegacyTileset> {
  const cached = sheets.get(ruleset);
  if (cached) return cached;
  const pending = loadImage(urls[ruleset]).then((image) => {
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unable to create legacy tileset canvas");
    context.drawImage(image, 0, 0);
    return buildLegacyTileset(canvas, ruleset);
  });
  sheets.set(ruleset, pending);
  void pending.catch(() => sheets.delete(ruleset));
  return pending;
}

export function drawLegacyTile(
  context: CanvasRenderingContext2D,
  tileset: LegacyTileset,
  tileId: number,
  x: number,
  y: number,
): void {
  if (tileId === MS_TILE.Nothing) return;
  const sprite = tileset.get(tileId);
  if (sprite) drawLegacySpriteImage(context, sprite, x, y);
}

// Required by the shared map renderer. No classic file code produces this actor.
export function getOrCreateOccupiedPetCarrierSprite(): never {
  throw new Error("Non-classic sprite in Level Atlas");
}
