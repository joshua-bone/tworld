# Level Atlas

This branch supplies the classic engine for Level Atlas. Tile World Online
continues to ship from master. Bring shared fixes forward by merging master
into level-atlas. Keep the adapter and both consumers pinned together.

The Atlas build imports web/level-atlas.mjs for its player and verifier.
The application reads one DAT record, uses atlasDatRegistration on both
planes and passes the result through the selected ruleset's preparation
and startup validation. The 112 original file codes are shared with the
standard reader. Higher codes have the original bad-tile / wall behavior.
The classic adapters provide keys, boots, doors, buttons and the original
bitmap sheets. There is no grouped map, custom inventory, art pack or
action-key selection in this profile. Shared simulator internals are
retained to keep fixes portable between the two products.

Before updating the Atlas pin, run the profile tests in web and rebuild
the browser player and verifier together. Check the shipped module graphs,
keyboard polling, and replay outcomes against legacy C. Keep all personal
recordings and reports outside this repository.
