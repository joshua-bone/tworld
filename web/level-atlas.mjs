// Consumed only by the Level Atlas player and its headless replay verifier.
// Deliberately separate from the default Vite / Pages composition root.
import { fileURLToPath } from "node:url";

function source(path) {
  return fileURLToPath(new URL("./src/" + path + ".ts", import.meta.url));
}

export const classicAliases = {
  "@ruleset-ms/impl/elementRegistration": source("ruleset-ms/impl/atlasElements"),
  "@ruleset-lynx/impl/elementRegistration": source("ruleset-lynx/impl/atlasElements"),
  "@player-web/impl/legacyCanvasTileset": source("player-web/impl/atlasCanvasTileset"),
};

export const classicSheets = ["tiles.bmp", "atiles.bmp"];
