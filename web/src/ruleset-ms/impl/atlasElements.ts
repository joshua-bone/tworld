import type { InteractiveGameRenderSprite } from "@game-core/api/interactive";
import { MS_DIRECTION, MS_TILE } from "@ruleset-ms/api/tiles";
import type { MsTerrainPickupFamilyRegistration, MsTerrainPickupTileRegistration } from "@ruleset-ms/impl/terrainPickupRegistration";

export { lookupMsActorDefinition as lookupMsActorDefinitionRegistration } from "@ruleset-ms/impl/catalogActors";

export const msTerrainPickupFamilyRegistrations = [
  {
    familyId: "keys",
    tiles: [
      { tileId: MS_TILE.Key_Red, inventorySlot: "keys", inventoryIndex: 0 },
      { tileId: MS_TILE.Key_Blue, inventorySlot: "keys", inventoryIndex: 1 },
      { tileId: MS_TILE.Key_Yellow, inventorySlot: "keys", inventoryIndex: 2 },
      { tileId: MS_TILE.Key_Green, inventorySlot: "keys", inventoryIndex: 3 },
    ],
  },
  {
    familyId: "boots",
    tiles: [
      { tileId: MS_TILE.Boots_Ice, inventorySlot: "boots", inventoryIndex: 0 },
      { tileId: MS_TILE.Boots_Slide, inventorySlot: "boots", inventoryIndex: 1 },
      { tileId: MS_TILE.Boots_Fire, inventorySlot: "boots", inventoryIndex: 2 },
      { tileId: MS_TILE.Boots_Water, inventorySlot: "boots", inventoryIndex: 3 },
    ],
  },
  {
    familyId: "doors",
    tiles: [
      { tileId: MS_TILE.Door_Red, doorKeyIndex: 0 },
      { tileId: MS_TILE.Door_Blue, doorKeyIndex: 1 },
      { tileId: MS_TILE.Door_Yellow, doorKeyIndex: 2 },
      { tileId: MS_TILE.Door_Green, doorKeyIndex: 3 },
    ],
  },
  {
    familyId: "buttons",
    tiles: [
      { tileId: MS_TILE.Button_Blue },
      { tileId: MS_TILE.Button_Green },
      { tileId: MS_TILE.Button_Red },
      { tileId: MS_TILE.Button_Brown },
    ],
  },
] as const satisfies readonly MsTerrainPickupFamilyRegistration[];

const msTerrainPickupFamilyByTileId = new Map<number, MsTerrainPickupFamilyRegistration>();
const msTerrainPickupTileRegistrationByTileId = new Map<number, MsTerrainPickupTileRegistration>();

for (const familyRegistration of msTerrainPickupFamilyRegistrations) {
  for (const tileRegistration of familyRegistration.tiles) {
    msTerrainPickupFamilyByTileId.set(tileRegistration.tileId, familyRegistration);
    msTerrainPickupTileRegistrationByTileId.set(tileRegistration.tileId, tileRegistration);
  }
}

export function lookupMsTerrainPickupFamilyRegistration(
  tileId: number,
): MsTerrainPickupFamilyRegistration | undefined {
  return msTerrainPickupFamilyByTileId.get(tileId);
}

export function lookupMsTerrainPickupTileRegistration(
  tileId: number,
): MsTerrainPickupTileRegistration | undefined {
  return msTerrainPickupTileRegistrationByTileId.get(tileId);
}

// The classic inventory only has keys and boots.
export const lookupMsPortableItemFamilyRegistrationByTileId = () => undefined;
export const projectMsRegisteredPortableItemRender = () => null;

export function projectMsRegisteredActorRenderSprite(
  actor: { id: number; dir: number; moving: number; frame: number },
): InteractiveGameRenderSprite {
  return {
    kind: "creature",
    tileId: actor.id,
    dir: actor.dir ?? MS_DIRECTION.none,
    moving: actor.moving,
    frame: actor.frame,
  };
}
