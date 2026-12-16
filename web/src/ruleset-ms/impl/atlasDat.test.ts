import { expect, it } from "vitest";
import { MS_TILE } from "@ruleset-ms/api/tiles";
import { msRegisteredLevelDecodeRegistration } from "@ruleset-ms/impl/builtinLevelRegistration";
import { atlasDatRegistration } from "@ruleset-ms/impl/atlasDat";

it("exposes exactly the original DAT file codes and rejects grouped maps", () => {
  const context = { z: 1, hasHigherLayers: false };
  for (let code = 0; code <= 255; ++code) {
    const expected = code > 0x6f ? undefined : msRegisteredLevelDecodeRegistration.resolveTileId(code, context);
    expect(atlasDatRegistration.resolveTileId(code, context)).toBe(expected);
  }
  expect(atlasDatRegistration.resolveTileId(0x38, context)).toBe(MS_TILE.HiddenWall_Perm);
  expect(atlasDatRegistration.resolveTileId(0x39, context)).toBe(MS_TILE.Exited_Chip);
  for (const z of [1, 2]) {
    expect(() => atlasDatRegistration.resolveTileId(0x39, { z, hasHigherLayers: true })).toThrow(/single/i);
  }
});

it("keeps the classic inventory and wiring identical in both rulesets", async () => {
  const ms = await import("@ruleset-ms/impl/atlasElements");
  const lynx = await import("@ruleset-lynx/impl/atlasElements");
  const full = await import("@ruleset-ms/impl/terrainPickupRegistration");
  for (let code = 0; code <= 0x6f; ++code) {
    const tile = atlasDatRegistration.resolveTileId(code, { z: 1, hasHigherLayers: false })!;
    const expected = full.lookupMsTerrainPickupTileRegistration(tile);
    expect(ms.lookupMsTerrainPickupTileRegistration(tile)).toEqual(expected);
    expect(lynx.lookupLynxTerrainPickupTileRegistration(tile)).toEqual(expected);
  }
  for (const tile of [MS_TILE.Boots_Hint, MS_TILE.PetCarrier, MS_TILE.Button_RedTankCW, MS_TILE.Hook]) {
    expect(ms.lookupMsTerrainPickupTileRegistration(tile)).toBeUndefined();
    expect(lynx.lookupLynxTerrainPickupTileRegistration(tile)).toBeUndefined();
  }
});
