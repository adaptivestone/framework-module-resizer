import { enableCompileCache } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Preloaded by every script that runs tests (`--import` in package.json). A real SDK client looks
// in ~/.aws for every setting it was not given, whatever credentials it holds, and without any it
// may ask the instance metadata service. No test may reach either. Set in the test runner, this
// also reaches each test file's process, which runs it again.
const NO_FILE = '/nonexistent/aws';

process.env.AWS_CONFIG_FILE = NO_FILE;
process.env.AWS_SHARED_CREDENTIALS_FILE = NO_FILE;
process.env.AWS_EC2_METADATA_DISABLED = 'true';

// Every test file, and every SVG render, is a process that compiles the same modules again, which
// took a quarter of a run's CPU time. So compiled code is kept between runs: the call is for this
// process, which got its environment before this file ran, and the variable for the ones it starts.
// Not while coverage is collected, as in CI: V8 counts fewer branches in code from the cache.
if (!process.env.NODE_V8_COVERAGE) {
  process.env.NODE_COMPILE_CACHE ??= join(
    tmpdir(),
    'framework-module-resize-tests',
  );
  enableCompileCache(process.env.NODE_COMPILE_CACHE);
}
