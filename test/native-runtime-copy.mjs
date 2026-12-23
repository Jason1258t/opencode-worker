import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

// Native fixtures copy a deliberately small root-module subset into a fresh
// root-owned /opt prefix. Shared runtime imports must be staged the same way
// as the installed Worker, never resolved back into the checkout.
const source = fileURLToPath(new URL('../', import.meta.url));
export function copyRuntimeDomains(destination) {
  execFileSync('/bin/bash', [join(source, 'copy-runtime-domains.sh'), source, destination]);
}
