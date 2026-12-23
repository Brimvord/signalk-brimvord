'use strict';

// Compiles the JSON Schema contract to one self-contained validator module, so
// the published plugin needs neither ajv nor the schema files at runtime.

const fs = require('node:fs');
const path = require('node:path');
const Ajv2020 = require('ajv/dist/2020');
const standaloneCode = require('ajv/dist/standalone').default;
const addFormats = require('ajv-formats');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const CONTRACT_DIR = path.join(ROOT, 'contracts', 'v1');
const ID_PREFIX = 'https://brimvord.com/contracts/v1/';

const EXPORTS = {
  pairRequest: 'pair.request.schema.json',
  pairResponse: 'pair.response.schema.json',
  ingestRequest: 'ingest.request.schema.json',
  measurement: 'ingest.request.schema.json#/$defs/measurement',
  position: 'ingest.request.schema.json#/$defs/position',
  ingestResponse: 'ingest.response.schema.json',
  catalogRequest: 'catalog.request.schema.json',
  catalogSignal: 'catalog.request.schema.json#/$defs/signal',
  catalogResponse: 'catalog.response.schema.json',
  configResponse: 'config.response.schema.json',
  error: 'error.schema.json',
};

const ajv = new Ajv2020({
  strict: true,
  allowUnionTypes: true,
  strictRequired: false,
  code: { source: true },
});
addFormats(ajv);
for (const file of fs.readdirSync(CONTRACT_DIR).filter((f) => f.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, file), 'utf8')));
}

const refs = Object.fromEntries(
  Object.entries(EXPORTS).map(([name, ref]) => [name, ID_PREFIX + ref]),
);

esbuild.buildSync({
  stdin: { contents: standaloneCode(ajv, refs), resolveDir: ROOT, loader: 'js' },
  bundle: true,
  minifySyntax: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(ROOT, 'dist', 'validators.js'),
});
