# Arctic clip mask

`mask.geojson` covers the area north of 80° N after subtracting the land and territorial waters of Greenland (Denmark), Canada, Russia, and Norway, including Svalbard. It uses the same maritime boundary dataset as the national layer masks in Frostmapper. The source polygons represent land and territorial waters. They do not encode EEZs or continental-shelf claims.

Boundary source is [geo-maps countries-maritime-10m v0.6.0](https://www.npmjs.com/package/@geo-maps/countries-maritime-10m/v/0.6.0), derived from [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under ODbL 1.0. See `tools/borders/build-arctic-mask.py` to regenerate the mask.

Frostmapper uses this mask for the Esri Arctic Imagery overlay above World Imagery in Aerial mode with the Grieger Triptychial projection.
