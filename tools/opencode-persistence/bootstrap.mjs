// Кандидат приватного Worker stdio: public SDK, mapping CLI 2.1.4, persistence включена.
import { start } from '@opencode/server/process';
import { Global } from '@opencode/util/global';
import { AppProcess } from '@opencode/util/process';
import { LayerNode } from '@opencode/util/effect/layer-node';
import { NodeServices } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { PersistentPty } from '@opencode/schema/persistent-pty';
import path from 'node:path';
const truthy = (value) => value === '1' || value?.toLowerCase() === 'true';
// Закреплённый stable binary использует opencode.db; parity подтверждается CLI session list.
export const persistentStdio = (password) =>
  Effect.scoped(
    Effect.gen(function* () {
      const global = yield* Global.Service;
      const inherited = process.env.OPENCODE_PTY_HANDOFF;
      delete process.env.OPENCODE_PTY_HANDOFF;
      let handoff;
      if (inherited !== undefined) {
        try {
          handoff = Schema.decodeUnknownSync(Schema.fromJsonString(PersistentPty.Handoff))(inherited);
        } catch {
          console.error('Ignoring invalid PTY restart handoff');
        }
      }
      const filename = process.env.OPENCODE_DB ?? 'opencode.db';
      const database = filename === ':memory:' ? filename : path.resolve(global.data, filename);
      const server = yield* start({
        hostname: '127.0.0.1',
        port: 0,
        password,
        app: { name: process.env.OPENCODE_CLIENT ?? 'cli', version: '2.1.4', channel: 'latest' },
        pty: { handoff },
        simulation: truthy(process.env.OPENCODE_SIMULATE),
        events: { persist: true },
        database: { path: database },
        models: {
          url: process.env.OPENCODE_MODELS_URL,
          file: process.env.OPENCODE_MODELS_PATH,
          fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
        },
        config: {
          directory: process.env.OPENCODE_CONFIG_DIR,
          project: !truthy(process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG),
          claude: !(
            truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) || truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
          ),
          file: process.env.OPENCODE_CONFIG,
          content: process.env.OPENCODE_CONFIG_CONTENT,
        },
        windows: { gitbash: process.env.OPENCODE_GIT_BASH_PATH },
        fs: {
          filewatcher: !truthy(process.env.OPENCODE_FILEWATCHER_DISABLE ?? process.env.OPENCODE_DISABLE_FILEWATCHER),
          fff:
            process.env.OPENCODE_DISABLE_FFF === undefined
              ? process.platform !== 'win32'
              : !truthy(process.env.OPENCODE_DISABLE_FFF),
        },
      });
      console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address.port}` }));
      yield* Effect.callback((resume) => {
        const close = () => resume(Effect.void);
        process.stdin.once('end', close);
        process.stdin.once('close', close);
        process.stdin.resume();
        if (process.stdin.readableEnded || process.stdin.destroyed) close();
        return Effect.sync(() => {
          process.stdin.off('end', close);
          process.stdin.off('close', close);
          process.stdin.pause();
        });
      });
    }),
  ).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(process.env.OPENCODE_CONFIG_DIR ? { config: process.env.OPENCODE_CONFIG_DIR } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  );

export async function runPersistentStdio(password, signal) {
  await Effect.runPromise(persistentStdio(password), { signal })
    .catch((error) => {
      if (!signal.aborted) throw error;
    })
    .finally(() => process.stdin.destroy());
}
