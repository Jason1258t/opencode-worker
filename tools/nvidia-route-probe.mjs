// Protected, synthetic one-shot route evidence. No card/repo content, no
// direct provider fallback and no retry of the model POST. Root provisioner
// journals the triggering exact queue generation before starting this unit.
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { providerFetch, bypassProxy } from '../model.mjs';
import { validateGatewayRegistry, configuredModelRoute } from '../src/providers/index.mjs';
const deny = () => {
  throw Error('NVIDIA route evidence held');
};
const digest = (v) => createHash('sha256').update(v).digest('hex');
async function probe() {
  const file = '/etc/ocw/gateway-registry.json',
    dir = process.env.CREDENTIALS_DIRECTORY;
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 964 ||
    dir !== '/run/credentials/ocw-nvidia-route-probe.service'
  )
    deny();
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o444 || realpathSync(file) !== file)
    deny();
  const bytes = readFileSync(file),
    registry = validateGatewayRegistry(JSON.parse(bytes));
  const route = configuredModelRoute(registry, 'main', 'nvidia-nemotron-super', Date.now());
  const target = new URL(route.chat),
    proxy = process.env.HTTPS_PROXY;
  if (
    route.gatewayId !== 'nvidia-api' ||
    route.providerId !== 'nvidia' ||
    route.upstreamModel !== 'nvidia/nemotron-3.5-super-vl-120b-a12b' ||
    route.networkProfile !== 'nvidia-tunnel' ||
    route.freeUntil !== 1798711200000 ||
    Date.now() >= route.freeUntil ||
    route.chat !== 'https://integrate.api.nvidia.com/v1/chat/completions' ||
    !proxy ||
    new URL(proxy).protocol !== 'http:' ||
    bypassProxy(target.hostname, process.env.NO_PROXY)
  )
    deny();
  const credential = readFileSync(join(dir, 'upstream'), 'utf8').trim();
  if (!/^[!-~]{16,512}$/.test(credential)) deny();
  const response = await providerFetch(route.chat, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: route.upstreamModel,
      messages: [{ role: 'user', content: 'Call local_probe with {"ready":true}.' }],
      max_tokens: 256,
      stream: false,
      tools: [
        {
          type: 'function',
          function: {
            name: 'local_probe',
            description: 'Synthetic capability check',
            parameters: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'] },
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'local_probe' } },
    }),
    timeoutMs: 30000,
  });
  if (response.status !== 200 || Buffer.byteLength(response.body) > 2 * 1024 * 1024) deny();
  const result = JSON.parse(response.body),
    calls = result.choices?.[0]?.message?.tool_calls;
  if (
    !Array.isArray(calls) ||
    calls.length !== 1 ||
    calls[0].function?.name !== 'local_probe' ||
    JSON.parse(calls[0].function.arguments).ready !== true
  )
    deny();
  console.log(
    JSON.stringify({
      registrySha256: digest(bytes),
      gatewayId: route.gatewayId,
      providerId: route.providerId,
      modelId: route.modelId,
      networkProfile: route.networkProfile,
      verifiedAt: Date.now(),
      freeUntil: route.freeUntil,
      tools: true,
      freeOnly: true,
    }),
  );
}
try {
  await probe();
} catch {
  console.error('NVIDIA route evidence held');
  process.exitCode = 78;
}
