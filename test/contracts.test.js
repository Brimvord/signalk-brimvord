'use strict';

// Validates every example in contracts/<version>/examples against its schema:
// files under valid/ must pass, files under invalid/ must fail.
// Layout: contracts/<version>/examples/<schema name>/{valid,invalid}/*.json,
// where <schema name>.schema.json is the schema in contracts/<version>/.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const CONTRACTS_DIR = path.join(__dirname, '..', 'contracts');
const SCHEMA_SUFFIX = '.schema.json';
// Schemas that only hold shared definitions and are never validated directly.
const DEFINITION_ONLY = new Set(['common']);

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const listJson = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort()
    : [];

for (const version of fs.readdirSync(CONTRACTS_DIR).filter((d) => /^v\d+$/.test(d))) {
  const versionDir = path.join(CONTRACTS_DIR, version);
  const examplesDir = path.join(versionDir, 'examples');

  // Strict mode catches typos in schemas. Union types and `required` inside
  // `then` are standard JSON Schema, so those two checks are relaxed.
  const ajv = new Ajv2020({
    strict: true,
    allowUnionTypes: true,
    strictRequired: false,
    allErrors: true,
  });
  addFormats(ajv);

  const schemas = new Map();
  for (const file of fs.readdirSync(versionDir).filter((f) => f.endsWith(SCHEMA_SUFFIX))) {
    const schema = readJson(path.join(versionDir, file));
    ajv.addSchema(schema);
    schemas.set(file.slice(0, -SCHEMA_SUFFIX.length), schema.$id);
  }

  test(`${version}: every schema compiles in strict mode`, () => {
    for (const id of schemas.values()) assert.ok(ajv.getSchema(id), id);
  });

  test(`${version}: every schema has valid and invalid examples`, () => {
    for (const name of schemas.keys()) {
      if (DEFINITION_ONLY.has(name)) continue;
      for (const kind of ['valid', 'invalid']) {
        const files = listJson(path.join(examplesDir, name, kind));
        assert.ok(files.length > 0, `missing ${kind} examples for ${name}`);
      }
    }
  });

  for (const name of fs.readdirSync(examplesDir).sort()) {
    test(`${version}/${name}: examples`, async (t) => {
      assert.ok(schemas.has(name), `examples/${name} has no matching ${name}${SCHEMA_SUFFIX}`);
      const validate = ajv.getSchema(schemas.get(name));

      for (const kind of ['valid', 'invalid']) {
        for (const file of listJson(path.join(examplesDir, name, kind))) {
          await t.test(`${kind}/${file}`, () => {
            const ok = validate(readJson(path.join(examplesDir, name, kind, file)));
            if (kind === 'valid') {
              assert.ok(ok, ajv.errorsText(validate.errors));
            } else {
              assert.equal(ok, false, 'expected the example to be rejected');
            }
          });
        }
      }
    });
  }
}
