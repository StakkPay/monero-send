/** Mines the chain every network test starts from. Takes a minute the first time, and nothing after that. */
import { TestNetwork } from "./network.ts";

void TestNetwork.start().then((network) => network.stop());
