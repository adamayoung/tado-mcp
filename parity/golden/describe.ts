import { connect } from '../../test/tools/harness.js';
import type { GoldenServer } from '../support/golden.js';

/** What the TypeScript server says about itself, asked of its source directly. */
export async function describeServer(): Promise<GoldenServer> {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const described = {
    name: client.getServerVersion()?.name ?? '',
    instructions: client.getInstructions() ?? '',
    capabilities: client.getServerCapabilities() ?? {},
    tools,
  };
  await client.close();
  return JSON.parse(JSON.stringify(described)) as GoldenServer;
}
