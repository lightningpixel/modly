/**
 * Recalcule les infos de mise à jour d'un installeur Windows après sa signature.
 *
 * La signature Authenticode modifie l'installeur : son sha512 et sa taille ne
 * correspondent plus à ceux que electron-builder a écrits dans latest.yml, et
 * electron-updater refuserait alors la mise à jour. Le .blockmap, qui sert aux
 * téléchargements différentiels, doit lui aussi être reconstruit sur le
 * fichier signé.
 *
 * Usage : node scripts/refresh-update-info.js [dossier]   (par défaut : dist)
 */
'use strict'

const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')

// API interne de electron-builder : c'est la fonction qu'il utilise lui-même
// pour produire le .blockmap et calculer le sha512 de latest.yml.
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap')

async function main() {
  const distDir = path.resolve(process.argv[2] || 'dist')
  const latestPath = path.join(distDir, 'latest.yml')
  if (!fs.existsSync(latestPath)) throw new Error(`latest.yml introuvable dans ${distDir}`)

  const info = yaml.load(fs.readFileSync(latestPath, 'utf8'))
  if (!info || !Array.isArray(info.files) || info.files.length === 0) {
    throw new Error('latest.yml ne contient aucune entrée "files"')
  }

  for (const entry of info.files) {
    const file = path.join(distDir, entry.url)
    if (!fs.existsSync(file)) throw new Error(`Fichier listé dans latest.yml introuvable : ${entry.url}`)

    const { sha512, size } = await buildBlockMap(file, 'gzip', `${file}.blockmap`)
    console.log(`${entry.url}`)
    console.log(`  sha512 : ${entry.sha512} -> ${sha512}`)
    console.log(`  size   : ${entry.size} -> ${size}`)
    entry.sha512 = sha512
    entry.size = size

    if (info.path === entry.url) info.sha512 = sha512
  }

  // Mêmes options de sérialisation que electron-builder (lineWidth: 8000).
  fs.writeFileSync(latestPath, yaml.dump(info, { lineWidth: 8000 }))
  console.log(`latest.yml mis à jour : ${latestPath}`)
}

main().catch((err) => {
  console.error(err.message || err)
  process.exit(1)
})
