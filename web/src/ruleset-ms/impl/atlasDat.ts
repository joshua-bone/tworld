import type { MsLevelDecodeRegistration } from "@ruleset-ms/api/levelRegistration";
import { CLASSIC_DAT_CODES } from "@ruleset-ms/impl/classicDatCodes";

// Unknown file codes follow the decoder's original bad-tile / wall path.
export const atlasDatRegistration: MsLevelDecodeRegistration = {
  resolveTileId(fileCode, { z, hasHigherLayers }) {
    if (z !== 1 || hasHigherLayers) throw new Error("Level Atlas requires a single DAT layer.");
    return CLASSIC_DAT_CODES[fileCode];
  },
};
