#!/usr/bin/env bash
set -euo pipefail

package_spec=$1
expected_version=$2
smoke_root=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/dsh-smoke.XXXXXX")
trap 'rm -rf "$smoke_root"' EXIT

npm install --prefix "$smoke_root/tooling" --no-audit --no-fund @deepseek-ai/dsh@0.3.0-rc.4 pnpm@11.13.1
export PATH="$smoke_root/tooling/node_modules/.bin:$PATH"
export DSH_HOME="$smoke_root/dsh-home"
dsh --version
dsh --profile publish-smoke --from-default-profile web --dump-config > /dev/null
if [[ "$package_spec" == dsh-opendirector@next ]]; then
  # pnpm 11 otherwise resolves a fresh dist-tag to an older release for 24 hours.
  printf "\nminimumReleaseAgeExclude:\n  - 'dsh-opendirector@%s'\n" "$expected_version" >> "$DSH_HOME/profiles/publish-smoke/pnpm-workspace.yaml"
fi
dsh plugin --profile publish-smoke add "$package_spec" --registry=https://registry.npmjs.org/
dsh --profile publish-smoke --dump-config | grep -F 'name: dsh-opendirector'

cd "$DSH_HOME/profiles/publish-smoke"
node --input-type=module - "$expected_version" <<'JS'
import assert from 'node:assert/strict'
import manifest from 'dsh-opendirector/package.json' with { type: 'json' }
import { apply } from 'dsh-opendirector'

assert.equal(manifest.version, process.argv[2])
const tools = []
apply({
  inject(services, register) {
    if (services.includes('tools')) register({ tools: { register: tool => tools.push(tool) } })
  },
})
assert.deepEqual(tools.map(tool => tool.name), ['opendirector_connection'])
const response = await tools[0].execute({ projectQuery: 'smoke' }, {})
assert.equal(JSON.parse(response).status, 'not_connected')

let client
globalThis.window = { __ModuleLoader__: { load(module) { client = module } } }
await import('dsh-opendirector/client')
assert.equal(client.id, manifest.name)
assert.equal(manifest.dsh.client.platform, 'web')
console.log('Verified', manifest.name, manifest.version, tools[0].name, client.id)
JS
