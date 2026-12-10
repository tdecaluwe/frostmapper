# Node reprojection check

Install the test-only dependencies once:

```
npm install --prefix tests/node-deps --no-audit --no-fund
```

From the repository root, run:

```
node tests/reproject-colors-node.mjs
```

Set `FROST_TEST_OUTPUT` to a directory to save the four rendered tiles as PNG images. The reprojection test uses OpenLayers' real `ReprojTile` canvas renderer and compares the pixels with each tile's planned bands, including its zoom limits. `tests/band-mask-node.mjs` separately checks the band masks against the distortion spline and the distortion field. Canvas is a test-only dependency and is not loaded by the static app.
