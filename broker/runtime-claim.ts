import { readFileSync } from "node:fs";
import { getBrokerConnectTarget, type BrokerConnectTarget } from "./paths.ts";
import { probeBrokerEndpoint } from "./spawn.ts";

export async function assertNoLiveBroker(
  pidPath: string,
  resolveTarget: () => BrokerConnectTarget = getBrokerConnectTarget,
): Promise<void> {
  let pid: number | undefined;
  try {
    const recorded = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
    if (Number.isSafeInteger(recorded) && recorded > 0) pid = recorded;
  } catch {
    // A missing pid file does not show that no broker runs: a broker that exited may have removed the live one's file.
  }

  let target: BrokerConnectTarget;
  try {
    target = resolveTarget();
  } catch {
    // No readable endpoint record: there is no broker to reach.
    return;
  }
  // Only the endpoint decides: a recorded PID may be reused or in another pid namespace. One that
  // holds the endpoint without answering is treated as a wedged broker and left alone.
  if (await probeBrokerEndpoint(target) === "absent") return;
  throw new Error(`Refusing to replace live intercom broker process ${pid ?? "(unrecorded)"}`);
}
