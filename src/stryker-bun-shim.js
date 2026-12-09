import net from 'node:net';
import { createRequire } from 'node:module';

// The preload with which Exhibit starts Stryker on Bun (src/mutation.js, spec 9.5). Stryker 9.6
// is written for Node, and two of its steps fail on Bun without this file.
//
// Stryker's log server listens with no address. Bun then listens on "::" and fails where the
// machine has no IPv6, so a listen with no port and no address gets 127.0.0.1 and a free port.
//
// Stryker's instrumenter reads `.default` of the default import of @babel/generator. Node gives
// the module's exports there, and Bun gives the function itself, so the function gets a
// `.default` that is itself.

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (args.length === 0 || typeof args[0] === 'function') return listen.call(this, 0, '127.0.0.1', ...args);
  return listen.apply(this, args);
};

const require = createRequire(createRequire(import.meta.url).resolve('@stryker-mutator/instrumenter/package.json'));
const generator = require('@babel/generator');
const generate = typeof generator === 'function' ? generator : generator.default;
if (typeof generate === 'function' && generate.default === undefined) generate.default = generate;
