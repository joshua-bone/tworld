export { lookupLynxActorDefinition as lookupLynxActorDefinitionRegistration } from "@ruleset-lynx/impl/catalogActors";

// Both classic rulesets read the same DAT inventory slots and tile sprites.
export {
  lookupMsTerrainPickupFamilyRegistration as lookupLynxTerrainPickupFamilyRegistration,
  lookupMsTerrainPickupTileRegistration as lookupLynxTerrainPickupTileRegistration,
  lookupMsPortableItemFamilyRegistrationByTileId as lookupLynxPortableItemFamilyRegistrationByTileId,
  projectMsRegisteredActorRenderSprite as projectLynxRegisteredActorRenderSprite,
  projectMsRegisteredPortableItemRender as projectLynxRegisteredPortableItemRender,
} from "@ruleset-ms/impl/atlasElements";
