# Fitting planner routes to the ski trek tracks

> Historical: the app no longer loads these routes, and the “Ski touring”
> preset is now fixed in `src/map/planner/cost.js` (the weights this fit
> found), so it is not refitted. The tool also predates the Mapterhorn
> elevation tiles and no longer runs as is.

`fit-ski-trek.mjs` turns the Tafjord ski trek tracks
(`data/ski-trek/exposure-routes.geojson`, Kartverket 1 m terrain) into
ordinary planner routes: waypoints and cost weights for which the app's own
route planner draws approximately the same tracks. The result,
`data/ski-trek/planner-routes.json`, holds the routes and their computed paths
and heights, so the app shows them without computing them first.

```sh
node tools/route-fit/fit-ski-trek.mjs [tile-cache-directory] [--weights-only]
```

It runs the planner's solver (`planRoute` in `src/map/planner/route-job.js`)
in Node on the same Terrarium elevation tiles, kept in the cache directory
(default `/tmp/frostmapper-terrarium`; `terrain-node.mjs` downloads and
decodes them). A full run takes about an hour and a few hundred MB of tiles.

## Method

Deviation between a planned route and a track is measured both ways on 20 m
samples: the mean of the mean distance from track to route and from route to
track ("mean"), and the largest of all those distances ("max").

1. **Weights.** One set of cost weights for every track: waypoints every
   4 km along seven representative tracks (days 1a, 2–5, Jervebua–Mebua,
   Veltdalshytta–Pyttbua), coordinate descent over elevation-change weight,
   track-steepness doubling grade and terrain-steepness doubling angle. The
   best set is the planner's “Ski touring” preset (`src/map/planner/cost.js`).
2. **Waypoints.** Per track, starting from its two hut endpoints, the track
   sample farthest from the planned route becomes a waypoint until the route
   stays within 60 m of the track (or a limit of about one waypoint per
   700 m); then every waypoint that can be dropped without exceeding that
   deviation is removed.

Day 6 (Tjønnebu → Vakkerstøylen) is day 5 reversed, as in the original
analysis; the planner solves each leg in a fixed direction, so the reversed
route has the same path.

The trek's own objective (`1 + 10·g + 6^(5g−1) − 1/6` per horizontal metre,
`g` the terrain gradient, plus a fall-line heading rule) has no exact
counterpart among the planner's costs, and Terrarium elevation is much
coarser than the 1 m Kartverket model, so the fitted routes approximate the
tracks rather than reproduce them. The original tracks and their analysis
remain in `data/ski-trek`.

## Result

Weights (“Ski touring”): elevation change 24 m per vertical metre, no track
steepness term, terrain steepness doubling the cost at 15°. With waypoints
every 4 km this cut the mean deviation from 129 m (elevation 4, track 25 %,
terrain 20°) to 91 m; the waypoints do the rest:

| Route | Waypoints | Mean | 95th percentile | Max |
| --- | ---: | ---: | ---: | ---: |
| Day 1a · Danskehytta → Veltdalshytta | 23 | 17 m | 47 m | 58 m |
| Day 1b · Danskehytta → Veltdalshytta | 27 | 16 m | 44 m | 58 m |
| Day 2 · Veltdalshytta → Torsbu | 11 | 16 m | 40 m | 52 m |
| Day 3 · Torsbu → Pyttbua | 16 | 16 m | 42 m | 59 m |
| Day 3 alt. · Torsbu → Pyttbua | 14 | 20 m | 47 m | 57 m |
| Day 4 · Pyttbua → Vakkerstøylen | 17 | 17 m | 46 m | 58 m |
| Day 4 alt. · Pyttbua → Vakkerstøylen | 13 | 13 m | 35 m | 55 m |
| Day 5 · Vakkerstøylen → Tjønnebu | 14 | 17 m | 40 m | 56 m |
| Day 6 · Tjønnebu → Vakkerstøylen | 14 | 17 m | 40 m | 56 m |
| Jervebua → Mebua | 19 | 16 m | 41 m | 58 m |
| Jervebua → Mebua (alt.) | 15 | 15 m | 42 m | 56 m |
| Vakkerstøylen → Jervebua | 6 | 17 m | 43 m | 53 m |
| Veltdalshytta → Pyttbua | 17 | 16 m | 46 m | 57 m |
| Veltdalshytta → Pyttbua (alt.) | 18 | 20 m | 51 m | 79 m |
