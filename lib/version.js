'use strict';

const fs = require('fs');
const path = require('path');

function readVersion() {
  const versionFile = path.join(__dirname, '..', 'VERSION.txt');
  try {
    const raw = fs.readFileSync(versionFile, 'utf8').trim();
    if (/^\d+\.\d+\.\d+/.test(raw)) return raw;
  } catch (_) {}
  try {
    const pkg = require('../package.json');
    if (pkg && pkg.version) return String(pkg.version).trim();
  } catch (_) {}
  return '2.0.0';
}

const VERSION = readVersion();

module.exports = { VERSION, readVersion };
