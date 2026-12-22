#!/usr/bin/env node
/**
 * Move the shared media cache into the owning favourite's folder.
 *
 *   node plugin/scripts/migrate-media.mjs            # dry run, prints the plan
 *   node plugin/scripts/migrate-media.mjs --apply    # move the files
 *
 * A video that sits in several favourites moves once, into the first favourite
 * that lists it (file name order, which follows the follower id), so the
 * "one physical cache per video" rule still holds. Videos nobody lists stay in
 * media/ and remain readable through findMediaDir().
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  collectionDirFor,
  mediaDirFor,
  resolvePaths,
} from '../src/paths.js'

const apply = process.argv.includes('--apply')
// BILI_NOTES_ROOT overrides the source root directly (useful in tests and for
// a one-off run against a copy). Otherwise resolvePaths() picks the layout:
// v3 keeps the cache under <库根>/B站笔记/, v2 flat roots keep it at the root.
const explicitRoot = typeof process.env.BILI_NOTES_ROOT === 'string' && process.env.BILI_NOTES_ROOT.trim()
  ? process.env.BILI_NOTES_ROOT.trim()
  : ''
const paths = explicitRoot ? null : resolvePaths({})
const dataRoot = explicitRoot || paths.sourceRoot
const collectionsDir = explicitRoot ? path.join(dataRoot, 'collections') : paths.collectionsDir
const mediaRoot = explicitRoot ? path.join(dataRoot, 'media') : paths.mediaDir

if (!fs.existsSync(collectionsDir) || !fs.existsSync(mediaRoot)) {
  console.error(`不认识的目录：${dataRoot}（需要 collections/ 与 media/）`)
  process.exit(1)
}

const owner = new Map()
for (const file of fs.readdirSync(collectionsDir).filter((name) => name.endsWith('.json')).sort()) {
  const row = JSON.parse(fs.readFileSync(path.join(collectionsDir, file), 'utf8'))
  const collection = { id: row.id, title: row.title }
  for (const entry of Array.isArray(row.entries) ? row.entries : []) {
    if (typeof entry?.bvid === 'string' && !owner.has(entry.bvid)) owner.set(entry.bvid, collection)
  }
}

let moved = 0
let kept = 0
for (const bvid of fs.readdirSync(mediaRoot)) {
  const source = path.join(mediaRoot, bvid)
  if (!fs.statSync(source).isDirectory()) continue
  const collection = owner.get(bvid)
  if (!collection) {
    kept += 1
    continue
  }
  const target = mediaDirFor({ dataRoot, mediaDir: mediaRoot, collectionsDir }, bvid, collection)
  const label = `${bvid}\t${collection.title}`
  if (fs.existsSync(target)) {
    console.log(`skip\t${label}\t目标已存在`)
    continue
  }
  console.log(`${apply ? 'move' : 'plan'}\t${label}`)
  if (apply) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.renameSync(source, target)
  }
  moved += 1
}

console.log(`\n${apply ? '已移动' : '待移动'} ${moved} 个视频，${kept} 个没有归属，留在 media/`)
if (!apply) console.log('确认无误后加 --apply 执行。')