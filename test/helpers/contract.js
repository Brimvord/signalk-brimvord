'use strict';

// Loads the JSON Schemas of contracts/v1 with ajv, independently of the
// validators that are compiled into the plugin.

const fs = require('node:fs');
const path = require('node:path');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const DIR = path.join(__dirname, '..', '..', 'contracts', 'v1');

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, strictRequired: false });
addFormats(ajv);
for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')));
}

/** Returns null when `data` follows the schema, else a description of the errors. */
function check(name, data) {
  const validate = ajv.getSchema(`https://brimvord.com/contracts/v1/${name}.schema.json`);
  return validate(data) ? null : ajv.errorsText(validate.errors);
}

module.exports = { check };
