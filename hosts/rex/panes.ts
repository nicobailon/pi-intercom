import { basename } from "node:path";
import type { ProjectPlacement } from "../../config.ts";
import { record, records, runRex, type RunRex } from "./client.ts";

function firstBlock(value: unknown): string | undefined {
  const ids = record(value)?.block_ids;
  return Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : undefined;
}

/**
 * Open a shell for the project and type the command into it, so a shell stays
 * when Pi exits; a block started as `rex split -- pi` closes when Pi exits.
 * "pane" splits the caller's block to the right, "tab" opens a window in the
 * caller's session, and "space" a new Rex session named after the folder,
 * which no client shows until one selects it. Returns the new block's ID.
 */
export async function openRexPane(input: {
  blockId: string;
  projectRoot: string;
  command: string;
  focus?: boolean;
  placement?: ProjectPlacement;
  run?: RunRex;
  signal?: AbortSignal;
}): Promise<string> {
  const rex = input.run ?? runRex;
  const call = (args: string[], json: boolean) => rex(args, { timeoutMs: 15_000, signal: input.signal, json });
  const fail = (message: string) => new Error(`Rex project pane error: ${message}`);
  // Rex reads a label that starts with "-" as an option.
  const label = basename(input.projectRoot).replace(/^-+/, "");
  const labelArg = label ? [label] : [];
  const focus = `--focus=${input.focus !== false}`;

  // -s and -b take the caller's block: without them Rex uses whichever session or block has focus.
  const created = input.placement === "space"
    ? await call(["new", ...labelArg, "-c", input.projectRoot, "--json"], true)
    : input.placement === "tab"
      ? await call(["window", "new", ...labelArg, "-s", input.blockId, "-c", input.projectRoot, focus, "--json"], true)
      : await call(["split", "-s", input.blockId, "-b", input.blockId, "--split", "right", "-c", input.projectRoot, focus, "--json"], true);
  if (created.ok === false) throw fail(created.message);
  const blockId = input.placement === "space"
    ? firstBlock(records(record(created.data)?.initial_windows)?.[0])
    : firstBlock(created.data);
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
