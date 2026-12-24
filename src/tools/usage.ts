import { z } from 'zod';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import type { ToolModule } from './types.js';

/** tado's daily API quota, as last reported. Never calls tado itself. */
export const usageTools: ToolModule = {
  name: 'usage',
  register(server, context) {
    server.registerTool(
      'get_api_usage',
      {
        title: 'Get tado API usage',
        description:
          "How much of the account's daily tado API quota is left: the daily limit, calls " +
          'remaining and when it refills, as of the last tado call. Costs no tado API calls. ' +
          'tado allows 100 calls a day, or 20,000 with a tado subscription, shared by every app ' +
          'on the account.',
        inputSchema: z.object({}),
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_api_usage', () => {
          const snapshot = context.quota.get(context.session.accountKey);
          if (snapshot === undefined) {
            return Promise.resolve(
              jsonResult(
                {
                  known: false,
                  note:
                    'No tado calls have been made for this account since the server started, so ' +
                    'the quota is not known yet. It is reported after the next call.',
                },
                { known: false },
              ),
            );
          }
          const blockedSeconds = context.quota.blockedForSeconds(context.session.accountKey);
          const refillsAt =
            snapshot.refillSeconds === undefined
              ? undefined
              : new Date(snapshot.observedAt + snapshot.refillSeconds * 1000).toISOString();
          const plan =
            snapshot.limit === undefined
              ? 'unknown'
              : snapshot.limit >= 20_000
                ? 'tado subscription (Auto-Assist)'
                : 'standard';
          return Promise.resolve(
            jsonResult(
              {
                known: true,
                asOf: new Date(snapshot.observedAt).toISOString(),
                dailyLimit: snapshot.limit ?? null,
                remaining: snapshot.remaining ?? null,
                ...(snapshot.windowSeconds === undefined
                  ? {}
                  : { windowHours: snapshot.windowSeconds / 3600 }),
                ...(refillsAt === undefined ? {} : { refillsAt }),
                plan,
                blocked: blockedSeconds > 0,
                callsByThisServerSinceRestart: snapshot.callsSinceStart,
              },
              { known: true, blocked: blockedSeconds > 0 },
            ),
          );
        }),
    );
  },
};
