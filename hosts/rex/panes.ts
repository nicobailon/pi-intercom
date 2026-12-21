import { record, runRex, type RunRex } from "./client.ts";

/**
 * Split the caller's block to the right, then type the command into the new
 * shell, so a shell stays when Pi exits; a block started as `rex split -- pi`
 * closes when Pi exits. Returns the new block's ID.
 */
export async function openRexPane(input: {
  blockId: string;
  projectRoot: string;
  command: string;
  focus?: boolean;
  run?: RunRex;
  signal?: AbortSignal;
}): Promise<string> {
  const rex = input.run ?? runRex;
  const call = (args: string[], json: boolean) => rex(args, { timeoutMs: 15_000, signal: input.signal, json });
  const fail = (message: string) => new Error(`Rex project pane error: ${message}`);

  // -s and -b take the caller's block: without them Rex uses whichever session or block has focus.
  const split = await call(["split", "-s", input.blockId, "-b", input.blockId, "--split", "right", "-c", input.projectRoot, `--focus=${input.focus !== false}`, "--json"], true);
  if (split.ok === false) throw fail(split.message);
  const ids = record(split.data)?.block_ids;
  const blockId = Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : undefined;
  if (!blockId) throw fail("Rex returned no block id.");

  // One shell word, so a Pi path with spaces runs as one program.
  const typed = await call(["send", "-s", blockId, "-b", blockId, "--", `'${input.command.replaceAll("'", "'\\''")}'`], false);
  const started = typed.ok ? await call(["send-key", "-s", blockId, "-b", blockId, "enter"], false) : typed;
  if (started.ok === false) {
    await rex(["block", "close", "-s", blockId, blockId], { timeoutMs: 5_000, json: false });
    throw fail(started.message);
  }
  return blockId;
}
