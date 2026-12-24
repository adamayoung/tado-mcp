import { z } from 'zod';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import type { ToolModule } from './types.js';

/** Home discovery: the entry point every other tool's `homeId` comes from. */
export const homeTools: ToolModule = {
  name: 'homes',
  register(server, context) {
    server.registerTool(
      'list_homes',
      {
        title: 'List homes',
        description:
          'List the tado X homes on the account, each with a homeId for the other tools, its ' +
          'name and time zone. Costs no tado API calls. Call this first.',
        inputSchema: z.object({}),
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'list_homes', () => {
          const homes = context.session.homes.map((home) => ({
            homeId: home.id,
            name: home.name,
            timeZone: home.timeZone,
          }));
          return Promise.resolve(jsonResult({ homes }, { homes: homes.length, tadoCalls: 0 }));
        }),
    );
  },
};
