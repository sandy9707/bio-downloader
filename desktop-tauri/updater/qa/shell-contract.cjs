'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const src = name => fs.readFileSync(path.join(__dirname, '../../src-tauri/src', name), 'utf8');
const main = src('main.rs'), update = src('update.rs');
const opener = main.split('"open-downloads-folder"=>')[1].split('\n')[0];
assert.match(opener, /shell_path::folder_for_location/);
assert.match(opener, /open::that\(&folder\)/);
assert.doesNotMatch(opener, /Command|powershell|cmd\.exe|sh -c/);
// Structural guard only: this does not pretend to execute Tauri or its async lock.
assert.match(main, /Some\(update::TRANSFERS\.try_read\(\)/);
assert.match(main, /_=>bridge\.call\(channel,payload\)\.await/);
assert.match(update, /let _exclusive = TRANSFERS\.try_write\(\)/);
assert.ok(update.indexOf('TRANSFERS.try_write()') < update.indexOf('let selection = newest'));
assert.match(update, /暂停任务后正常退出并重新打开，再更新/);
assert.match(update, /已暂停的任务也可能仍占用安全锁/);
console.log('PASS shell helper wiring, no shell command interpolation, transfer read/write lease retained, Rust restart guidance (source contracts only)');
