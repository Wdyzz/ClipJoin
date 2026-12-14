import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { load } from 'js-yaml'
import pkg from '../package.json' with { type: 'json' }

const read = (path) => readFileSync(path, 'utf8')
const lock = JSON.parse(read('package-lock.json'))
const { version } = pkg
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
assert.equal(lock.version, version, 'package-lock version mismatch')
assert.equal(lock.packages[''].version, version, 'package-lock root version mismatch')
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version, 'Tag must match package.json')
}
if (process.argv.includes('--version-only')) process.exit(0)

const config = load(read('release/win-unpacked/resources/app-update.yml'))
assert.equal(config.provider, 'github')
assert.equal(config.owner + '/' + config.repo, 'Wdyzz/ClipJoin')
const manifest = load(read('release/latest.yml'))
const name = 'ClipJoin-Setup-' + version + '-x64.exe'
assert.equal(manifest.version, version)
assert.equal(manifest.path, name)
assert.equal(manifest.files.length, 1)
const [file] = manifest.files
assert.equal(file.url, name)
const installer = readFileSync('release/' + name)
assert.equal(file.size, installer.length)
const hash = createHash('sha512').update(installer).digest('base64')
assert.equal(file.sha512, hash)
assert.equal(manifest.sha512, hash)
const map = JSON.parse(gunzipSync(readFileSync('release/' + name + '.blockmap')))
assert.equal(map.files.length, 1)
const [entry] = map.files
assert.equal(entry.checksums.length, entry.sizes.length)
assert.equal(entry.sizes.reduce((n, size) => n + size, 0), installer.length)
console.log('Verified update feed, installer SHA-512 and block map coverage for', version)
