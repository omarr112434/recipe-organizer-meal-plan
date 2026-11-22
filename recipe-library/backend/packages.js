// The Recipe Library runs inside the Meal Plan API (team decision), so it uses the API's installed
// packages (backend/package.json: express, pg, @aws-sdk/...) instead of a second copy of them.
// Usage: const need = require('./packages'); const express = need('express');
const path = require('node:path');
const { createRequire } = require('node:module');

module.exports = createRequire(path.join(__dirname, '..', '..', 'backend', 'package.json'));
