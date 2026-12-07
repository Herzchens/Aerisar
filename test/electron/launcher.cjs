// Redirects every user directory into the fixture before Aerisar's entry runs.
'use strict';
const path = require('node:path');
const { app } = require('electron');

const root = process.env.AERISAR_FIXTURE_ROOT;
if (!root) {
  throw new Error('AERISAR_FIXTURE_ROOT is required');
}
app.setPath('appData', path.join(root, 'appdata'));
app.setPath('userData', path.join(root, 'userdata'));
require(path.join(root, 'app-1.0.9271', 'resources', 'app.asar', 'index.js'));
