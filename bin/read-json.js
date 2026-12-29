'use strict';

const fs = require('node:fs');

// For files we read, change and write back (settings.json, config.json). Only a
// missing or empty file counts as "nothing there yet". One that exists but does
// not parse is the user's own data: treating it as {} would replace all of it
// with ours, so stop before anything is written.
function readJsonForUpdate(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw unreadable(filePath, error.message);
  }

  // Some Windows editors save UTF-8 with a BOM, which JSON.parse rejects.
  const text = raw.replace(/^\uFEFF/, '');
  if (text.trim() === '') return {};

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // JSON.parse quotes the file in its message, and settings.json can hold keys.
    throw unreadable(filePath, 'it is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw unreadable(filePath, 'it is not a JSON object');
  }
  return value;
}

function unreadable(filePath, reason) {
  const error = new Error(`Cannot read ${filePath}: ${reason}. The file was not changed. Fix it and run this again.`);
  error.code = 'GUARDIAN_UNREADABLE_JSON';
  return error;
}

// Command-line entry: that error is for the user to act on, so no stack trace.
function runCli(fn) {
  try {
    fn();
  } catch (error) {
    if (error.code !== 'GUARDIAN_UNREADABLE_JSON') throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { readJsonForUpdate, runCli };
