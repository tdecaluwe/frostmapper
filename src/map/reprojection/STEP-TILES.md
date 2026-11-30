# Logical reprojection steps

`StepTileGrid` assigns `steps` logical levels to each physical target tile
resolution (four by default). Levels 0–3 have the same geometry; 4–7 use half
the map units per pixel. Its level selector advances on the continuous view
resolution, independently of panning. Provider grids retain ordinary zooms.

The phase within a group adds 0, 1/4, 1/2 or 3/4 to the supervisor's source
zoom reference. Each band rounds the combined reference minus its distortion
correction, so intermediate steps can change source imagery without changing
target extent or canvas size.

Each logical level builds its own band tile: the band plan is shared (same
extent and size), but the source zooms it maps bands to differ by phase.
Tiles of steps that resolve to the same zooms are not shared yet.

The grid adapter touches OL 10.6.1's private resolution array, zoom factor and
range calculation because the stock constructor rejects equal resolutions.
tests/step-tiles-node.mjs covers repeated extents, range lookup, logical
selection and the quarter-step zoom choice. Recheck this adapter when
upgrading OpenLayers.
