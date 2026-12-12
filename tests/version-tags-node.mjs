// Cache-busting tags: a module imported with ?v=<tag> (src/**, index.html,
// worker URLs built with new URL('…?v=…', import.meta.url)) whose content
// differs from the base ref must be imported with a tag that no importer used
// for it at the base ref: the service worker serves versioned files cache
// first, so a changed file under an old tag reaches nobody (or, mixed with new
// files, breaks the page).
// Usage: node tests/version-tags-node.mjs   (BASE=<git ref>, default origin/main)
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync, readdirSync} from 'node:fs'
import {join, dirname, posix} from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname, BASE = process.env.BASE || 'origin/main'
const git = (...args) => execFileSync('git', args, {cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28})
const IMPORT = /['"`]((?:\.{1,2}\/|\/)?[\w@./-]+?\.(?:js|mjs|css))\?v=([\w.-]+)['"`]/g

// [{importer, target, tag}] of a file's versioned imports (target: repository path).
function imports(importer, text) {
  const out = []
  for (const [, spec, tag] of text.matchAll(IMPORT)) {
    if (/^\w+:/.test(spec)) continue
    const target = spec.startsWith('/') ? spec.slice(1) : posix.normalize(posix.join(posix.dirname(importer), spec))
    out.push({importer, target, tag})
  }
  return out
}
const sources = paths => paths.filter(path => path === 'index.html' || /^src\/.*\.(js|mjs|html)$/.test(path))

// The working tree's files and the base ref's.
const walk = dir => readdirSync(join(ROOT, dir), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`])
const now = sources(['index.html', ...walk('src')]).flatMap(path => imports(path, readFileSync(join(ROOT, path), 'utf8')))
const baseTags = new Map()
for (const path of sources(git('ls-tree', '-r', '--name-only', BASE).split('\n'))) {
  for (const {target, tag} of imports(path, git('show', `${BASE}:${path}`))) { if (!baseTags.has(target)) baseTags.set(target, new Set()); baseTags.get(target).add(tag) }
}
// Files whose content differs from the base ref (new files have no old tag).
const changed = new Set(git('diff', '--name-only', BASE, '--').split('\n').filter(Boolean))

const stale = now.filter(({target, tag}) => changed.has(target) && baseTags.get(target)?.has(tag))
assert.deepEqual(stale.map(({importer, target, tag}) => `${importer} imports changed ${target} with ${BASE}'s tag ?v=${tag}`), [])
// One tag per module: two tags load it twice (two copies of its state), and the older one may be a stale cached copy.
const tagsOf = new Map(); for (const {target, tag} of now) { if (!tagsOf.has(target)) tagsOf.set(target, new Set()); tagsOf.get(target).add(tag) }
assert.deepEqual([...tagsOf].filter(([, tags]) => tags.size > 1).map(([target, tags]) => `${target} imported as ?v=${[...tags].join(', ?v=')}`), [])
console.log(`version tags: ${now.length} versioned imports, ${now.filter(({target}) => changed.has(target)).length} of files changed since ${BASE}, none with an old tag`)
