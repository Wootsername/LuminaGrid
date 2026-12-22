'use strict';
const path = require('node:path');
const fixture = require(process.env.PHASE12_TLS_FIXTURE);
const legacy = require.resolve(path.join(__dirname, '../../ingestion-phase10/validation/tls-fixture.json'));
require.cache[legacy] = { id: legacy, filename: legacy, loaded: true, exports: fixture };
