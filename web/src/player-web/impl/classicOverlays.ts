import { createCanvas, drawLegacySpriteImage } from "@player-web/impl/legacyCanvasShared";
import { LEGACY_TILE_SIZE } from "@player-web/impl/legacySprites";
import type { LegacyTileSprite, LegacyTileset } from "@player-web/impl/legacyTileset";
import { MS_TILE } from "@ruleset-ms/api/tiles";

const HELD_TRAP_ALPHA = 0.5;

interface LegacyDerivedSpriteCache {
  heldTrap?: LegacyTileSprite | null;
  thinWallOverlays?: Map<number, LegacyTileSprite | null>;
}

const legacyDerivedSpriteCache = new WeakMap<LegacyTileset, LegacyDerivedSpriteCache>();

function legacyDerivedSpritesFor(tileset: LegacyTileset): LegacyDerivedSpriteCache {
  const cached = legacyDerivedSpriteCache.get(tileset);
  if (cached) {
    return cached;
  }

  const next: LegacyDerivedSpriteCache = {};
  legacyDerivedSpriteCache.set(tileset, next);
  return next;
}

function createHeldTrapSprite(tileset: LegacyTileset): LegacyTileSprite | null {
  const floorSprite = tileset.get(MS_TILE.Empty);
  const trapSprite = tileset.get(MS_TILE.Beartrap);
  if (!floorSprite || !trapSprite) {
    return null;
  }

  const canvas = createCanvas(LEGACY_TILE_SIZE, LEGACY_TILE_SIZE);
  const context = canvas.getContext("2d");
  if (!context) {
    return null;
  }

  drawLegacySpriteImage(context, floorSprite, 0, 0);
  context.save();
  context.globalAlpha = HELD_TRAP_ALPHA;
  drawLegacySpriteImage(context, trapSprite, 0, 0);
  context.restore();

  return {
    image: canvas,
    offsetX: 0,
    offsetY: 0,
    transparent: false,
  };
}

function renderSpriteToCanvas(sprite: LegacyTileSprite): HTMLCanvasElement {
  const canvas = createCanvas(LEGACY_TILE_SIZE, LEGACY_TILE_SIZE);
  const context = canvas.getContext("2d");
  if (!context) {
    return canvas;
  }

  drawLegacySpriteImage(context, sprite, 0, 0);
  return canvas;
}

function createThinWallOverlaySprite(tileset: LegacyTileset, tileId: number): LegacyTileSprite | null {
  const floorSprite = tileset.get(MS_TILE.Empty);
  const wallSprite = tileset.get(tileId);
  if (!floorSprite || !wallSprite) {
    return null;
  }

  const floorCanvas = renderSpriteToCanvas(floorSprite);
  const wallCanvas = renderSpriteToCanvas(wallSprite);
  const floorContext = floorCanvas.getContext("2d");
  const wallContext = wallCanvas.getContext("2d");
  if (!floorContext || !wallContext) {
    return null;
  }

  const floorData = floorContext.getImageData(0, 0, LEGACY_TILE_SIZE, LEGACY_TILE_SIZE);
  const wallData = wallContext.getImageData(0, 0, LEGACY_TILE_SIZE, LEGACY_TILE_SIZE);
  for (let index = 0; index < wallData.data.length; index += 4) {
    if (
      wallData.data[index] === floorData.data[index] &&
      wallData.data[index + 1] === floorData.data[index + 1] &&
      wallData.data[index + 2] === floorData.data[index + 2] &&
      wallData.data[index + 3] === floorData.data[index + 3]
    ) {
      wallData.data[index + 3] = 0;
    }
  }

  wallContext.clearRect(0, 0, LEGACY_TILE_SIZE, LEGACY_TILE_SIZE);
  wallContext.putImageData(wallData, 0, 0);
  return {
    image: wallCanvas,
    offsetX: 0,
    offsetY: 0,
    transparent: true,
  };
}

export function getOrCreateHeldTrapSprite(tileset: LegacyTileset): LegacyTileSprite | null {
  const cache = legacyDerivedSpritesFor(tileset);
  if (cache.heldTrap === undefined) {
    cache.heldTrap = createHeldTrapSprite(tileset);
  }
  return cache.heldTrap;
}

export function getOrCreateThinWallOverlaySprite(tileset: LegacyTileset, tileId: number): LegacyTileSprite | null {
  const cache = legacyDerivedSpritesFor(tileset);
  if (!cache.thinWallOverlays) {
    cache.thinWallOverlays = new Map();
  }
  if (!cache.thinWallOverlays.has(tileId)) {
    cache.thinWallOverlays.set(tileId, createThinWallOverlaySprite(tileset, tileId));
  }
  return cache.thinWallOverlays.get(tileId) ?? null;
}
