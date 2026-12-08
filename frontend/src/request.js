'use strict';

// Arguments of the commands, without `vscode`. A command invocation carries
// nothing (ask for a module), a module name, or `{ module, parameters }`; the
// modules built from these are what the previews and the tests use.

// -> { module, parameters } | null
function bounds(input) {
  if (input === undefined || input === null) return null;
  if (typeof input === 'string') {
    const module = input.trim();
    return module ? { module, parameters: {} } : null;
  }
  if (typeof input !== 'object' || typeof input.module !== 'string') return null;
  const module = input.module.trim();
  if (!module) return null;
  return { module, parameters: parametersOf(input.parameters) };
}

function parametersOf(parameters) {
  const result = {};
  for (const [key, value] of Object.entries(parameters ?? {})) {
    if (typeof value !== 'string') throw new Error(`parameter ${key} must be a string, got ${typeof value}`);
    if (!key || /[&=#?\s]/.test(key)) throw new Error(`not a parameter name: ${JSON.stringify(key)}`);
    result[key] = value;
  }
  return result;
}

// The title of a preview and the label a user reads: `leaf (W=4)`.
function variantLabel({ module, parameters }) {
  const entries = Object.entries(parameters);
  return entries.length ? `${module} (${entries.map(([key, value]) => `${key}=${value}`).join(', ')})` : module;
}

module.exports = { bounds, parametersOf, variantLabel };
