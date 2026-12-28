import {decodeTerrarium} from '../terrain/elevation.js?v=route-window-cover-v1'

export const protocol = 1

export async function run({z, x, y}, ctx) {
 const {png, key: resolved} = await ctx.request('elevation-tile', {z, x, y, owner: 'routing'})
 const pixels = await decodeTerrarium(png, {wait: ctx.wait})
 return {result: {pixels, resolved}, transfer: [pixels.heights.buffer]}
}
