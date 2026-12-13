import { demo } from './demo';

// Machine interface: a single fixed operation and a caller-supplied correlation ID.
export async function run(args: string[]) {
  const [op, request] = args;
  if (args.length !== 2 || op !== 'demo-v1' || !/^[0-9a-f]{32}$/.test(request)) {
    throw Error('Expected demo-v1 and 32 lowercase hexadecimal characters');
  }
  return {version: 1, request, ...await demo()};
}

if (import.meta.main) console.log(JSON.stringify(await run(Bun.argv.slice(2))));
