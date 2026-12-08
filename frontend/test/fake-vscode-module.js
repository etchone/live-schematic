'use strict';

// `require('vscode')` resolves here while test/fake-vscode.js loads the
// extension: see loadExtension for the resolver that points at this file.
module.exports = globalThis.__fakeVscode;
