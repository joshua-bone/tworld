import { describe, expect, it } from "vitest";
import { msRegisteredLevelLoadRegistration } from "@ruleset-ms/impl/builtinLevelRegistration";
import { lynxRegisteredLevelLoadRegistration } from "@ruleset-lynx/impl/builtinLevelRegistration";
import { MS_TILE, MS_STATUS_FLAG } from "@ruleset-ms/api/tiles";

describe.each([msRegisteredLevelLoadRegistration, lynxRegisteredLevelLoadRegistration])(
  "classic single-layer DAT file codes",
  (loader) => {
    it("treats every code past 0x6f as a wall on both planes and flags bad tiles", () => {
      const data = Uint8Array.from([
        1, 0, 0, 0, 0, 0, 1, 0, 19, 0, 0x6f, 0x70, 0x7d, 0x80, 0xff, 2, 0x77,
        255, 255, 0, 255, 255, 0, 255, 255, 0, 255, 253, 0,
        16, 0, 0x75, 255, 255, 0, 255, 255, 0, 255, 255, 0, 255, 255, 0, 255, 3, 0,
        0, 0,
      ]);
      const prepared = loader.prepareLoadedLevel({ layerData: [data], levelData: data });
      expect(prepared.statusFlags).toBe(MS_STATUS_FLAG.BadTiles);
      expect(prepared.cells[0]?.bottom.id).toBe(MS_TILE.Wall);
      expect(prepared.cells.slice(1, 6).map((c) => c.top.id)).toEqual(Array(5).fill(MS_TILE.Wall));
    });
  },
);
